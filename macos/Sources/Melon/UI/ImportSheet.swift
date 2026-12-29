import AppKit
import SwiftUI

/// Bringing a person's things over from another browser: File ▸ Import From Browser…, Settings ▸ Import, and the
/// first-run guide all use `ImportPanel`. It finds the browsers installed, shows what each profile holds, then
/// imports open tabs (pinned ones pinned) and bookmarks (as a pinned folder of tabs) into the chosen Space, history
/// (merged by URL into Melon's store), passwords (into that Space's profile), Web Store extensions and, from Arc, its
/// Spaces with their Favorites, pinned tabs, folders and Today tabs.
@MainActor
final class ImportSheetController {
    static let shared = ImportSheetController()

    private(set) weak var history: HistoryStore?
    private(set) weak var model: AppModel?
    private(set) weak var browser: BrowserModel?
    private let dialog = FloatingDialog()

    /// Called by the main window controller so imports can reach the live stores.
    func attach(history: HistoryStore, model: AppModel, browser: BrowserModel) {
        self.history = history; self.model = model; self.browser = browser
    }

    func present(over parent: NSWindow? = nil) {
        guard let window = parent ?? MainWindowController.frontmost?.window ?? NSApp.mainWindow else { return }
        let vm = ImportViewModel(context: "settings")
        dialog.present(ImportDialogView(vm: vm, close: { [weak self] in self?.dialog.close() }),
                       size: NSSize(width: 600, height: 640), over: window, outside: .nudge, onClose: {})
        Telemetry.shared.track("import_open", ["from": "dialog"])
    }

    /// Dev: `--melon-test-import <source>` opens the dialog on that browser and brings over its bookmarks, history
    /// and Spaces from every profile (no passwords or extensions), to check an import end to end in a test copy.
    func runTestImport(_ source: ImportSource, over window: NSWindow) {
        let vm = ImportViewModel(context: "test")
        dialog.present(ImportDialogView(vm: vm, close: { [weak self] in self?.dialog.close() }),
                       size: NSSize(width: 600, height: 640), over: window, outside: .nudge, onClose: {})
        Task { @MainActor in
            while vm.phase == .loading { try? await Task.sleep(nanoseconds: 100_000_000) }
            vm.source = source
            // `--melon-test-import-profile "Profile 1"` reads that one profile instead of all of them.
            if let only = MainWindowController.argValue("--melon-test-import-profile"), let p = vm.profiles.first(where: { $0.id == only }) {
                vm.allProfiles = false; vm.profile = p
            }
            @MainActor func importOnce() async {
                while vm.preview == nil { try? await Task.sleep(nanoseconds: 100_000_000) }
                // Passwords and sign-ins only from a fake home (MELON_IMPORT_HOME), never the person's own Keychain.
                var allowed: Set<ImportKind> = [.tabs, .bookmarks, .history, .spaces]
                if ProcessInfo.processInfo.environment["MELON_IMPORT_HOME"]?.isEmpty == false { allowed.formUnion([.passwords, .cookies, .extensions]) }
                // `--melon-test-import-kinds spaces,cookies` narrows it further.
                if let i = CommandLine.arguments.firstIndex(of: "--melon-test-import-kinds"), i + 1 < CommandLine.arguments.count {
                    allowed.formIntersection(CommandLine.arguments[i + 1].split(separator: ",").compactMap { ImportKind(rawValue: String($0)) })
                }
                vm.kinds = vm.kinds.intersection(allowed)
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                NSLog("%@", "[Melon] test import from \(source.rawValue): \(vm.chosenProfiles.count) profiles, \(vm.kinds.map(\.rawValue).sorted())")
                vm.run()
                while vm.phase != .done { try? await Task.sleep(nanoseconds: 100_000_000) }
                NSLog("%@", "[Melon] test import done: \(vm.imported.map { "\($0.key.rawValue)=\($0.value)" }.sorted()) steps=\(vm.steps.map { "\($0.key.rawValue): \($0.value)" }.sorted())")
                // The Core's answers to the new Spaces arrive a moment later.
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                await self.model?.refresh()
                logPlacement("after import")
            }
            // Where each Space's tabs landed: Favorites, the Pinned section (loose or in folders) and Today.
            @MainActor func logPlacement(_ when: String) {
                guard let b = self.browser else { return }
                for sp in self.model?.spaces ?? [] {
                    NSLog("%@", "[Melon] test import \(when) look \(sp.id): icon=\(sp.icon ?? "-") accent=\(sp.accent ?? "-") accent2=\(sp.accent2 ?? "-") "
                          + "background=\(sp.background ?? "-") profile=\(sp.profileId)")
                }
                for sid in Set(b.tabs.compactMap(\.spaceId)).sorted() {
                    let ts = b.tabs.filter { $0.spaceId == sid }
                    let fav = ts.filter(\.pinned), pin = ts.filter { !$0.pinned && ($0.listPinned || $0.folderId != nil) }
                    let today = ts.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }
                    // As an argument, not the format: a URL's "%" would be read as a format directive.
                    NSLog("%@", "[Melon] test import \(when) space \(sid): favorites=\(fav.count) pinned=\(pin.count) today=\(today.count) "
                          + "favoriteURLs=\(fav.map(\.url)) pinnedURLs=\(pin.map(\.url))")
                }
            }
            await importOnce()
            // `--melon-test-import-legacy`: then put the Pinned tabs in Favorites, as Melon's first Arc import did, and
            // import again, which should move them back.
            if CommandLine.arguments.contains("--melon-test-import-legacy"), let b = self.browser {
                for t in b.tabs where t.listPinned || t.folderId != nil { b.setPinned(t.id, true) }
                logPlacement("legacy state")
                vm.startOver()
                await importOnce()
            }
        }
    }
}

extension MainWindowController {
    @objc func importFromBrowserCommand(_ sender: Any?) { ImportSheetController.shared.present(over: window) }
}

/// A browser found on this computer, with what Melon can read from it.
struct DetectedBrowser: Identifiable, Equatable {
    var source: ImportSource
    var profiles: [ImportProfile]
    var isDefault: Bool
    /// Its data is there but macOS kept Melon out (Safari always; others under app-data protection).
    var needsAccess: Bool
    var id: String { source.id }

    static func icon(for source: ImportSource) -> NSImage? {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: source.bundleId) else { return nil }
        return NSWorkspace.shared.icon(forFile: url.path)
    }
}

@MainActor
final class ImportViewModel: ObservableObject {
    enum Phase: Equatable { case loading, choosing, running, done }
    enum Step: Equatable { case waiting, working, done(String), failed(String) }

    @Published var phase: Phase = .loading
    @Published var browsers: [DetectedBrowser] = []
    @Published var source: ImportSource? { didSet { if source != oldValue { profile = profiles.first; loadPreview() } } }
    @Published var profile: ImportProfile? { didSet { if profile != oldValue { loadPreview() } } }
    /// Every profile of the browser at once (the default when it has several), instead of the one in `profile`.
    @Published var allProfiles = true { didSet { if allProfiles != oldValue { loadPreview() } } }
    @Published var preview: ImportPreview?
    @Published var kinds: Set<ImportKind> = []
    @Published var spaceId: String?
    @Published var steps: [ImportKind: Step] = [:]
    @Published var status = ""
    @Published var needsFullDiskAccess = false
    /// What the last import brought in, by kind.
    @Published var imported: [ImportKind: Int] = [:]

    /// The bookmarks file being imported (its name), in place of a browser.
    @Published var fileName: String?

    /// Where the panel is shown ("onboarding", "settings"), for statistics.
    let context: String
    private var previewToken = 0

    init(context: String) {
        self.context = context
        detect()
    }

    var model: AppModel? { ImportSheetController.shared.model }
    var current: DetectedBrowser? { browsers.first { $0.source == source } }
    var profiles: [ImportProfile] { current?.profiles ?? [] }
    var orderedKinds: [ImportKind] { ImportKind.allCases.filter { source?.supports($0) == true } }
    /// The profiles the import reads.
    var chosenProfiles: [ImportProfile] {
        if allProfiles && profiles.count > 1 { return profiles }
        return profile.map { [$0] } ?? []
    }
    var canImport: Bool { phase == .choosing && !chosenProfiles.isEmpty && !kinds.isEmpty }

    func detect() {
        phase = .loading
        Task.detached(priority: .userInitiated) {
            let defaultId = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!)
                .flatMap { Bundle(url: $0)?.bundleIdentifier }
            var found: [DetectedBrowser] = []
            for s in ImportSource.allCases where s.isInstalled() {
                let profiles = ProfileImport.profiles(for: s)
                let appPresent = NSWorkspace.shared.urlForApplication(withBundleIdentifier: s.bundleId) != nil
                if s == .safari {
                    found.append(DetectedBrowser(source: s, profiles: profiles, isDefault: defaultId == s.bundleId, needsAccess: true))
                } else if !profiles.isEmpty {
                    found.append(DetectedBrowser(source: s, profiles: profiles, isDefault: defaultId == s.bundleId, needsAccess: false))
                } else if appPresent, let dir = s.dataDir(), !FileManager.default.isReadableFile(atPath: dir.path) || s == .firefox {
                    // Present but unreadable: macOS protects other apps' data until the person allows it.
                    found.append(DetectedBrowser(source: s, profiles: [], isDefault: defaultId == s.bundleId, needsAccess: true))
                }
            }
            // The default browser first, then readable ones, Safari last (it needs Full Disk Access).
            found.sort { a, b in
                if a.isDefault != b.isDefault { return a.isDefault }
                if a.needsAccess != b.needsAccess { return !a.needsAccess }
                return ImportSource.allCases.firstIndex(of: a.source)! < ImportSource.allCases.firstIndex(of: b.source)!
            }
            let list = found
            await MainActor.run {
                self.browsers = list
                self.phase = .choosing
                // The default browser is listed first and chosen, even when macOS still has to let Melon in.
                self.source = list.first(where: \.isDefault)?.source ?? list.first(where: { !$0.needsAccess })?.source ?? list.first?.source
                if self.profile == nil { self.profile = self.profiles.first }
                self.spaceId = self.model?.activeSpaceId ?? self.model?.spaces.first?.id
            }
        }
    }

    private func loadPreview() {
        previewToken += 1
        let token = previewToken
        preview = nil
        let chosen = chosenProfiles
        guard let source, !chosen.isEmpty else { kinds = []; return }
        if source == .safari {
            preview = ImportPreview()
            kinds = [.bookmarks, .history]
            return
        }
        Task.detached(priority: .userInitiated) {
            let p = ProfileImport.preview(source: source, profiles: chosen)
            await MainActor.run {
                guard token == self.previewToken else { return }
                self.preview = p
                // Everything that has something in it starts selected.
                self.kinds = Set(ImportKind.allCases.filter { k in source.supports(k) && (p.counts[k] ?? 1) > 0 })
            }
        }
    }

    /// Arc's Spaces are coming over, so each Arc profile's passwords, sign-ins and extensions go to its Spaces' profile.
    var arcSpacesChosen: Bool { source == .arc && kinds.contains(.spaces) }
    /// The kinds that go into the Space picked under the list.
    var targetKinds: Set<ImportKind> { arcSpacesChosen ? [.bookmarks] : [.tabs, .bookmarks, .passwords, .cookies] }
    /// Each source profile directory's Melon profile ("Profile 1" → a Melon profile id), once decided.
    private var profileMap: [String: String] = [:]
    /// From the first-run guide, Arc's Spaces and profiles replace Melon's starter ones (see `replaceStarter`).
    private var replacesStarter: Bool { context == "onboarding" }
    /// What Melon had before this import: its Spaces and named profiles.
    private var starterSpaces: [String] = []
    private var starterProfiles: [ProfileInfo] = []
    /// The Arc Spaces this import made or found.
    private var importedSpaces: [String] = []
    /// The imported Spaces this import created (the others were there from an earlier one).
    private var createdSpaces: Set<String> = []

    /// The Melon profile of the Space things go into by default (the chosen one, else the current, else the first);
    /// with no Space yet, the profile new Spaces join.
    private func targetProfileId() async -> String? {
        if let model, let sid = targetSpace, let sp = model.spaces.first(where: { $0.id == sid }) { return SpaceProfiles.map[sid] ?? sp.profileId }
        return await model?.client.tryCall("profiles.list", params: [:], as: [ProfileInfo].self)?.first?.id
    }

    /// Which Melon profile each source profile goes into.
    /// - From the first-run guide, each gets a new profile of its own name (Melon's starter one is dropped after).
    /// - One profile merges into the profile the target Space already uses.
    /// - Several are matched by name to Melon's profiles (case-insensitively; a browser's "Default" profile directory
    ///   matches Melon's "Default"); one with no match gets a new profile of its name when `create`, else the target
    ///   Space's profile.
    private func melonProfiles(for dirs: [String], chosen: [ImportProfile], create: Bool) async -> [String: String] {
        guard let model, !dirs.isEmpty else { return [:] }
        let target = await targetProfileId()
        func name(_ dir: String) -> String { profiles.first { $0.id == dir }?.name ?? dir }
        var out: [String: String] = [:]
        if replacesStarter && create {
            for d in dirs.sorted() { if let made = await model.createProfile(name(d)) { out[d] = made.id } }
            return out
        }
        if chosen.count <= 1 {
            if let target { for d in dirs { out[d] = target } }
            return out
        }
        var named = await model.client.tryCall("profiles.list", params: [:], as: [ProfileInfo].self) ?? []
        // The first profile is the one new Spaces join by default, so Melon's Default is made before any other.
        if named.isEmpty, create, let d = await model.createProfile("Default") { named = [d] }
        for d in dirs.sorted() {
            let n = name(d)
            if let same = named.first(where: { $0.name.caseInsensitiveCompare(n) == .orderedSame })
                ?? (d == "Default" ? named.first(where: { $0.name.caseInsensitiveCompare("Default") == .orderedSame }) : nil) {
                out[d] = same.id
            } else if create, let made = await model.createProfile(n) {
                out[d] = made.id; named.append(made)
            } else if let target {
                out[d] = target
            }
        }
        return out
    }

    /// "Import a bookmarks file…": the file is the one the person picks in the system's open panel, never a path from
    /// anywhere else (no page or tool can reach this, or name a file).
    func chooseBookmarksFile() {
        guard phase == .choosing else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.message = L10n.t("Choose a bookmarks file: an HTML export from any browser, or Chrome's “Bookmarks” file.")
        panel.prompt = L10n.t("Import")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        importBookmarksFile(url)
    }

    private func importBookmarksFile(_ url: URL) {
        phase = .running
        needsFullDiskAccess = false
        fileName = url.lastPathComponent
        imported = [:]
        steps = [.bookmarks: .working]
        status = L10n.t("Reading {lastPathComponent}…", ["lastPathComponent": url.lastPathComponent])
        Task.detached(priority: .userInitiated) {
            let read = Result { try BookmarksFile.read(url) }
            await self.apply(bookmarksFile: read)
        }
    }

    private func apply(bookmarksFile read: Result<BookmarksFile.Result, Error>) async {
        status = ""
        switch read {
        case .failure(let e):
            steps[.bookmarks] = .failed(e.localizedDescription)
        case .success(let file):
            if let model {
                await model.refresh()
                // A new install has no Space yet: make the first one, as a browser import does.
                if model.spaces.isEmpty {
                    let id = UUID().uuidString.lowercased()
                    model.createSpace(id: id, name: "Melon", folder: nil, icon: "🍉")
                    if await waitForSpaces([id]) { spaceId = id }
                }
            }
            let list = file.bookmarks.map { ImportedBookmark(url: $0.url, title: $0.title, path: $0.path, dateAdded: nil) }
            // No page titles are fetched for these (unlike a browser's untitled ones): a file never makes Melon go online.
            if let sid = targetSpace, let r = importBookmarks(list, name: "Imported Bookmarks", key: "file|\(sid)", space: sid, barAt: nil) {
                imported[.bookmarks] = r.added
                var text = r.added == 0 ? L10n.t("Already here") : L10n.t("{formatted} in “Imported Bookmarks”", ["formatted": r.added.formatted()])
                if file.truncated { text += L10n.t(". Only the first {formatted} were read", ["formatted": BookmarksFile.maxItems.formatted()]) }
                if file.skipped > 0 { text += L10n.tn(file.skipped, ". Left out {count} that isn't a web page", ". Left out {count} that aren't web pages") }
                steps[.bookmarks] = .done(text)
            } else {
                steps[.bookmarks] = .failed(L10n.t("Melon isn't ready yet."))
            }
        }
        phase = .done
        Telemetry.shared.track("import_complete", ["source": "file", "context": context, "bookmarks": imported[.bookmarks] ?? 0,
                                                   "failed": imported[.bookmarks] == nil ? 1 : 0])
    }

    func toggle(_ k: ImportKind) { if kinds.contains(k) { kinds.remove(k) } else { kinds.insert(k) } }

    /// "96 bookmarks", "44,347 pages", … for a kind, from the preview.
    func countText(_ k: ImportKind) -> String? {
        guard let n = preview?.counts[k] else { return nil }
        let f = n.formatted()
        switch k {
        case .tabs: return L10n.tn(n, "{count} tab", "{count} tabs", ["count": f])
        case .bookmarks: return L10n.tn(n, "{count} bookmark", "{count} bookmarks", ["count": f])
        case .history: return L10n.tn(n, "{count} page", "{count} pages", ["count": f])
        case .passwords: return L10n.tn(n, "{count} password", "{count} passwords", ["count": f])
        case .cookies: return L10n.tn(n, "{count} cookie", "{count} cookies", ["count": f])
        case .extensions: return L10n.tn(n, "{count} extension", "{count} extensions", ["count": f])
        case .spaces: return L10n.tn(n, "{count} Space", "{count} Spaces", ["count": f])
        }
    }

    func detail(_ k: ImportKind) -> String {
        let name = source?.title ?? L10n.t("the browser")
        switch k {
        case .tabs: return L10n.t("Pinned tabs stay pinned and the rest open as tabs, in the same order.")
        case .bookmarks: return L10n.t("Into a pinned “{name} Bookmarks” folder, with all of their folders.", ["name": name])
        case .history: return L10n.t("So the address bar suggests the sites you visit.")
        case .passwords:
            return L10n.t("macOS asks once to unlock {name}'s passwords. Only you can approve it.", ["name": name])
                + (arcSpacesChosen ? L10n.t(" Each profile's go to the Spaces that use it.") : "")
        case .cookies:
            return L10n.t("Stay signed in to your sites. Uses the same approval as passwords.")
                + (arcSpacesChosen ? L10n.t(" Each profile's go to the Spaces that use it.") : "")
        case .extensions:
            let names = preview?.extensionNames ?? []
            if names.isEmpty { return L10n.t("Installed again from the Chrome Web Store.") }
            let shown = names.prefix(3).joined(separator: ", ")
            return names.count > 3 ? L10n.t("{shown} and {count} more, from the Chrome Web Store.", ["shown": shown, "count": names.count - 3]) : L10n.t("{shown}, from the Chrome Web Store.", ["shown": shown])
        case .spaces:
            return L10n.t("Each Arc Space with its icon, colors and background: its Favorites, pinned tabs and folders as they are, and Today's tabs. Spaces of the same Arc profile share a Melon profile.")
        }
    }

    func run() {
        guard let source, canImport else { return }
        let kinds = kinds
        let chosen = chosenProfiles
        phase = .running
        needsFullDiskAccess = false
        fileName = nil
        imported = [:]
        steps = Dictionary(uniqueKeysWithValues: orderedKinds.filter(kinds.contains).map { ($0, Step.waiting) })
        status = L10n.t("Reading {title}…", ["title": source.title])
        Task.detached(priority: .userInitiated) {
            let payload = ProfileImport.collect(source: source, profiles: chosen, kinds: kinds) { msg in
                Task { @MainActor in self.status = msg }
            }
            await self.apply(payload, source: source, chosen: chosen)
        }
    }

    /// Brings each kind in on the main thread, one at a time, pausing between them so the steps visibly progress.
    private func apply(_ p: ImportPayload, source: ImportSource, chosen: [ImportProfile]) async {
        let c = ImportSheetController.shared
        status = ""
        profileMap = [:]
        importedSpaces = []
        createdSpaces = []
        if let model {
            await model.refresh()
            starterSpaces = model.spaces.map(\.id)
            starterProfiles = await model.client.tryCall("profiles.list", params: [:], as: [ProfileInfo].self) ?? []
            // A new install has no Space yet (the sidebar only shows "Melon" in its place). What goes into a Space comes
            // into a first one, made now, unless Arc's own Spaces are coming.
            let needsSpace: Set<ImportKind> = [.tabs, .bookmarks, .passwords, .cookies, .extensions]
            if model.spaces.isEmpty, !p.requested.isDisjoint(with: needsSpace), !(source == .arc && p.requested.contains(.spaces)) {
                let id = UUID().uuidString.lowercased()
                model.createSpace(id: id, name: "Melon", folder: nil, icon: "🍉")
                if await waitForSpaces([id]) { spaceId = id }
            }
        }
        for k in orderedKinds where p.requested.contains(k) {
            steps[k] = .working
            try? await Task.sleep(nanoseconds: 140_000_000)
            if let err = p.errors[k] {
                steps[k] = .failed(err.errorDescription ?? L10n.t("Couldn't be read."))
                if err.isPermissionDenied { needsFullDiskAccess = true }
                continue
            }
            if [.history, .passwords, .cookies, .extensions].contains(k), profileMap.isEmpty, chosen.count > 1 {
                profileMap = await melonProfiles(for: Array(p.perProfile.keys), chosen: chosen, create: false)
            }
            switch k {
            case .tabs:
                guard let r = importTabs(p.tabs, source: source) else { steps[k] = .failed(L10n.t("Melon isn't ready yet.")); continue }
                imported[k] = r.pinned + r.open
                steps[k] = .done(r.pinned + r.open == 0 ? L10n.t("None open") : r.pinned > 0
                                 ? L10n.t("{formatted} pinned, {formatted2} open", ["formatted": r.pinned.formatted(), "formatted2": r.open.formatted()]) : "\(r.open.formatted()) open")
            case .bookmarks:
                guard let sid = targetSpace,
                      let r = importBookmarks(p.bookmarks, name: "\(source.title) Bookmarks", key: "\(source.rawValue)|\(sid)",
                                              space: sid, barAt: chosenProfiles.count > 1 ? 1 : 0) else { steps[k] = .failed(L10n.t("Melon isn't ready yet.")); continue }
                imported[k] = r.added
                if !r.untitled.isEmpty, let browser = c.browser {
                    Task { @MainActor in
                        for (url, title) in await PageTitles.fetch(r.untitled.map(\.url)) {
                            for u in r.untitled where u.url == url { browser.setTitle(title, forUntitled: u.id) }
                        }
                    }
                }
                steps[k] = .done(r.added == 0 ? L10n.t("Already here") : L10n.t("{formatted} in “{folder}”", ["formatted": r.added.formatted(), "folder": r.folder]))
            case .history:
                guard let store = c.history else { steps[k] = .failed(L10n.t("Melon isn't ready yet.")); continue }
                // Each source profile's pages go into its Melon profile's history (no Space to tell: every profile's).
                let dests: [(String?, [ImportedHistory])] = destinations(p)?.map { ($0.profileId, $0.data.history) } ?? []
                let parts = dests.contains { !$0.1.isEmpty } ? dests : [(dests.first?.0, p.history)]
                let r = store.merge(parts.flatMap { profile, pages in
                    pages.map { LinkEntry(url: $0.url, title: $0.title, faviconURL: nil, date: $0.lastVisit, visitCount: $0.visitCount, profile: profile) }
                })
                imported[k] = r.added + r.updated
                // Melon keeps a capped history, so a long one comes over as its most recent pages.
                steps[k] = .done(r.trimmed > 0 ? L10n.t("Your {formatted} most recent pages", ["formatted": store.items.count.formatted()]) : "\((r.added + r.updated).formatted()) pages")
            case .passwords:
                steps[k] = importPasswords(p)
            case .cookies:
                steps[k] = await importCookies(p)
            case .extensions:
                steps[k] = importExtensions(p)
            case .spaces:
                guard let arc = p.arc else { steps[k] = .failed(L10n.t("Arc's sidebar wasn't found.")); continue }
                let r = await importArc(arc, profiles: chosen)
                // Bookmarks and the rest go into these Spaces next: wait for the Core to have them.
                _ = await waitForSpaces(importedSpaces)
                // In Arc's order: the Core lists Spaces it hasn't been given an order for by creation time, which ties
                // (or races) when many are created at once.
                if let model, let line = ArcSpaceImport.spaceOrder(current: model.spaces.map(\.id), arcOrder: importedSpaces,
                                                                    created: createdSpaces) {
                    model.reorderSpaces(line)
                }
                imported[k] = r.spaces
                steps[k] = .done(L10n.tn(r.spaces, "{count} Space", "{count} Spaces") + (r.updated > 0 ? L10n.t(", {updated} refreshed", ["updated": r.updated]) : "")
                                 + L10n.t(", {formatted} tabs", ["formatted": r.tabs.formatted()]) + (r.moved > 0 ? L10n.t(", {formatted} moved out of Favorites", ["formatted": r.moved.formatted()]) : ""))
            }
        }
        if replacesStarter { await dropStarter(spacesOK: steps[.spaces].map { if case .done = $0 { return true }; return false } ?? false) }
        status = ""
        phase = .done
        var params: [String: Any] = ["source": source.rawValue, "context": context, "profiles": chosenProfiles.count]
        for (k, n) in imported { params[k.rawValue] = n }
        params["failed"] = steps.values.filter { if case .failed = $0 { return true }; return false }.count
        Telemetry.shared.track("import_complete", params)
    }

    /// Where passwords, sign-ins and extensions go, one entry per Melon profile. From Arc, with its Spaces, each Arc
    /// profile's data goes to the Melon profile its Spaces got; anything else goes to the chosen Space's profile.
    private func destinations(_ p: ImportPayload) -> [(profileId: String, data: ImportPayload.ProfileData)]? {
        guard let model, let space = model.spaces.first(where: { $0.id == spaceId }) ?? model.spaces.first else { return nil }
        let fallback = SpaceProfiles.map[space.id] ?? space.profileId
        guard !profileMap.isEmpty else {
            return [(fallback, ImportPayload.ProfileData(logins: p.logins, cookies: p.cookies, extensions: p.extensions, history: p.history))]
        }
        var out: [(profileId: String, data: ImportPayload.ProfileData)] = []
        for dir in p.perProfile.keys.sorted() {
            guard let d = p.perProfile[dir] else { continue }
            let pid = profileMap[dir] ?? profileMap["Default"] ?? fallback
            if let i = out.firstIndex(where: { $0.profileId == pid }) {
                out[i].data.history += d.history; out[i].data.logins += d.logins; out[i].data.cookies += d.cookies; out[i].data.extensions += d.extensions
            } else {
                out.append((pid, d))
            }
        }
        return out
    }

    /// " in Work", or " in 2 profiles", when there's more than one place it could have gone.
    private func whereText(_ dests: [(profileId: String, data: ImportPayload.ProfileData)]) -> String {
        guard let model, model.spaces.count > 1 else { return "" }
        if dests.count > 1 { return L10n.t(" in {count} profiles", ["count": dests.count]) }
        guard let pid = dests.first?.profileId else { return "" }
        let users = model.spaces.filter { (SpaceProfiles.map[$0.id] ?? $0.profileId) == pid }
        return users.count == 1 ? L10n.t(" in {name}", ["name": users[0].name]) : ""
    }

    private func importPasswords(_ p: ImportPayload) -> Step {
        guard let engine = EngineBridge.shared.engine, engine.importPasswords != nil else {
            return .failed(L10n.t("Passwords need the Chromium engine."))
        }
        guard let dests = destinations(p) else { return .failed(L10n.t("Melon is still starting. Try again in a moment.")) }
        var n = 0
        for d in dests where !d.data.logins.isEmpty {
            n += engine.importPasswords?(d.data.logins.map(\.engineEntry), intoProfileId: d.profileId) ?? 0
        }
        imported[.passwords] = n
        return .done("\(n.formatted()) saved" + whereText(dests))
    }

    /// Each profile's cookies into its Melon profile's cookie store, waiting for the store to take them.
    private func importCookies(_ p: ImportPayload) async -> Step {
        guard let engine = EngineBridge.shared.engine, engine.importCookies != nil else {
            return .failed(L10n.t("Sign-ins need a newer Melon engine."))
        }
        guard let dests = destinations(p) else { return .failed(L10n.t("Melon is still starting. Try again in a moment.")) }
        var n = 0
        for d in dests where !d.data.cookies.isEmpty {
            n += await withCheckedContinuation { (done: CheckedContinuation<Int, Never>) in
                engine.importCookies?(d.data.cookies.map(\.engineEntry), intoProfileId: d.profileId) { done.resume(returning: $0) }
            }
        }
        imported[.cookies] = n
        let total = dests.reduce(0) { $0 + $1.data.cookies.count }
        if total == 0 { return .done(L10n.t("None to bring over")) }
        return .done(L10n.tn(n, "{count} cookie", "{count} cookies", ["count": n.formatted()]) + whereText(dests))
    }

    /// Web Store extensions, installed again into each destination profile (the engine installs into the profile it
    /// points at, so it's pointed at each in turn, then back at the current Space's).
    private func importExtensions(_ p: ImportPayload) -> Step {
        guard let engine = EngineBridge.shared.engine else { return .failed(L10n.t("Extensions need the Chromium engine.")) }
        guard let dests = destinations(p) else { return .failed(L10n.t("Melon is still starting. Try again in a moment.")) }
        // Approved in the other browser already: install without prompting again.
        ExtensionPrompts.shared.preApprove(dests.flatMap { $0.data.extensions.map(\.id) })
        let active = model?.activeSpaceId
        let restore = active.flatMap { SpaceProfiles.map[$0] } ?? active ?? "default"
        var n = 0
        for d in dests where !d.data.extensions.isEmpty {
            if dests.count > 1 || d.profileId != restore { engine.setActiveExtensionProfileId?(d.profileId) }
            for e in d.data.extensions { engine.installExtension(fromWebStoreId: e.id) }
            n += d.data.extensions.count
        }
        engine.setActiveExtensionProfileId?(restore)
        imported[.extensions] = n
        return .done(n == 0 ? L10n.t("None to install") : "\(n) installing" + whereText(dests))
    }

    /// The Space that open tabs and bookmarks go into: the one chosen, else the current one.
    private var targetSpace: String? {
        guard let model else { return nil }
        return (model.spaces.first { $0.id == spaceId } ?? model.spaces.first { $0.id == model.activeSpaceId } ?? model.spaces.first)?.id
    }

    /// The browser's open tabs, in its order: pinned ones into the Space's Pinned section, the others as tabs, all asleep
    /// until opened. Importing again skips what's already here.
    private func importTabs(_ list: [ImportedTab], source: ImportSource) -> (pinned: Int, open: Int)? {
        guard let browser = ImportSheetController.shared.browser, let sid = targetSpace else { return nil }
        var pinned = 0, open = 0
        browser.performBatch {
            for t in list {
                let id = ProfileImport.stableUUID("tab", "\(source.rawValue)|\(sid)|\(t.pinned)|\(t.url)")
                guard browser.info(id) == nil else { continue }
                browser.insertSyncedTab(id: id, url: t.url, title: t.title, spaceId: sid, pinned: false, folderId: nil, listPinned: t.pinned)
                if t.pinned { pinned += 1 } else { open += 1 }
            }
        }
        return (pinned, open)
    }

    /// Bookmarks become a pinned folder of tabs ("Chrome Bookmarks") in the Space, keeping every folder inside it: the
    /// bookmarks bar's contents at its top, the other roots ("Other Bookmarks", "Mobile Bookmarks") as folders. Folders
    /// start closed; the tabs sleep until opened. Ids come from the bookmark's place, so importing again adds only
    /// what's new. `barAt` is where in a path the bar's own name sits (nil when the list has it left out already).
    private func importBookmarks(_ list: [ImportedBookmark], name: String, key: String, space sid: String,
                                 barAt: Int?) -> (added: Int, folder: String, untitled: [(id: UUID, url: String)])? {
        guard let browser = ImportSheetController.shared.browser else { return nil }
        var added = 0
        var untitled: [(id: UUID, url: String)] = []
        let root = ProfileImport.stableUUID("bm-folder", key)
        browser.performBatch {
            if !browser.folders.contains(where: { $0.id == root }) {
                browser.upsertSyncedFolder(id: root, name: name, spaceId: sid, collapsed: true)
            }
            var made: [[String]: UUID] = [[]: root]
            @MainActor func folder(_ path: [String]) -> UUID {
                if let f = made[path] { return f }
                let parent = folder(Array(path.dropLast()))
                let id = ProfileImport.stableUUID("bm-folder", key + "|" + path.joined(separator: "\u{1F}"))
                if !browser.folders.contains(where: { $0.id == id }) {
                    browser.upsertSyncedFolder(id: id, name: path.last ?? L10n.t("Folder"), spaceId: sid, collapsed: true, parentId: parent)
                }
                made[path] = id
                return id
            }
            var tabs: [(id: UUID, url: String, title: String, folderId: UUID)] = []
            var queued = Set<UUID>()
            for b in list {
                // The bookmarks bar is what people think of as their bookmarks: its contents sit at the folder's top.
                var path = b.path
                if let barAt, path.count > barAt, path[barAt] == "Bookmarks Bar" { path.remove(at: barAt) }
                let fid = folder(path)
                let id = ProfileImport.stableUUID("bm", key + "|" + path.joined(separator: "\u{1F}") + "|" + b.url)
                guard browser.info(id) == nil, queued.insert(id).inserted else { continue }
                let titled = !(b.title.isEmpty || b.title == b.url)
                tabs.append((id, b.url, titled ? b.title : b.url, fid))
                if !titled { untitled.append((id, b.url)) }
            }
            added = browser.insertImportedTabs(tabs, spaceId: sid)
        }
        return (added, name, untitled)
    }

    /// Arc's Spaces become Melon Spaces (same name, icon, colors and background), organized as in Arc: each profile's
    /// Favorites in the Favorites grid of its first Space, the pinned tabs and folders (nested, in order, with their
    /// custom names) in the Pinned section, and Today's tabs as tabs, all asleep until opened. Every Space comes over,
    /// empty ones too. As in Arc, the Spaces of one Arc profile share a Melon profile (cookies, passwords, extensions):
    /// Arc's Default profile is Melon's Default, any other gets a Melon profile of its name. Ids come from Arc's, so
    /// importing again adds only what's new, and refreshes the look of Spaces an older import brought in.
    private func importArc(_ arc: ArcSidebar, profiles chosen: [ImportProfile]) async -> (spaces: Int, updated: Int, tabs: Int, moved: Int) {
        guard let model, let browser = ImportSheetController.shared.browser else { return (0, 0, 0, 0) }
        let list = ProfileImport.arcSpaces(arc, chosen: chosen, all: profiles)
        let known = Set(profiles.map(\.id))
        func dir(_ s: ArcSidebar.Space) -> String { known.contains(s.profileDir) ? s.profileDir : "Default" }
        func arcSpaceId(_ s: ArcSidebar.Space) -> String { ProfileImport.stableUUID("arc-space", s.id).uuidString.lowercased() }

        // The Melon profile for each Arc profile: the one its Spaces already have from an earlier import, else as
        // `melonProfiles` decides.
        var map: [String: String] = [:]
        for s in list {
            if map[dir(s)] == nil, let had = model.spaces.first(where: { $0.id == arcSpaceId(s) }) { map[dir(s)] = SpaceProfiles.map[had.id] ?? had.profileId }
        }
        let rest = Set(list.map(dir)).subtracting(map.keys)
        map.merge(await melonProfiles(for: Array(rest), chosen: chosen, create: true)) { a, _ in a }
        profileMap.merge(map) { a, _ in a }

        var spaces = 0, updated = 0, tabs = 0, moved = 0
        var favoritesPlaced = Set<String>()
        browser.performBatch {
            for s in list {
                let favorites = favoritesPlaced.contains(s.profile) ? [] : arc.favorites(for: s)
                let sid = arcSpaceId(s)
                importedSpaces.append(sid)
                let look = s.theme
                let accent = look?.accent ?? s.colorHex
                let icon = s.emoji ?? s.iconName.flatMap(ArcSpaceIcons.emoji(for:))
                if let had = model.spaces.first(where: { $0.id == sid }) {
                    // An earlier import set only the color, and a globe for an Arc icon: bring the look over now, unless
                    // the person has picked a background since.
                    var patch: [String: Any] = [:]
                    if had.background == nil, let look {
                        patch["accent"] = accent ?? NSNull(); patch["accent2"] = look.accent2 ?? NSNull(); patch["background"] = look.background.raw
                    }
                    if had.icon == nil || had.icon == "🌐", let icon { patch["icon"] = icon }
                    if !patch.isEmpty { model.updateSpace(sid, patch); updated += 1 }
                } else {
                    let pid = map[dir(s)]
                    model.createSpace(id: sid, name: s.title, folder: nil, icon: icon, accent: accent, accent2: look?.accent2,
                                      background: look?.background.raw, profileId: pid)
                    // Its tabs use the profile from the start, before the Core's answer refreshes the map.
                    if let pid { SpaceProfiles.map[sid] = pid }
                    createdSpaces.insert(sid)
                    spaces += 1
                }
                favoritesPlaced.insert(s.profile)
                let r = ArcSpaceImport.place(s, favorites: favorites, into: browser, space: sid)
                tabs += r.tabs; moved += r.moved
            }
        }
        return (spaces, updated, tabs, moved)
    }

    /// From the first-run guide, once Arc's Spaces are in: Melon's starter Spaces and the profiles nothing uses any more
    /// go, so only what was brought over is left. Nothing goes when no Space came over (the import failed, or the
    /// browser has none), and a profile still in use stays.
    /// Waits (up to 5 s) for Spaces asked of the Core to be in the model; whether they all are.
    private func waitForSpaces(_ ids: [String]) async -> Bool {
        guard let model else { return false }
        for _ in 0..<50 where !Set(ids).isSubset(of: Set(model.spaces.map(\.id))) {
            try? await Task.sleep(nanoseconds: 100_000_000)
            await model.refresh()
        }
        return Set(ids).isSubset(of: Set(model.spaces.map(\.id)))
    }

    private func dropStarter(spacesOK: Bool) async {
        guard let model, spacesOK, !importedSpaces.isEmpty, await waitForSpaces(importedSpaces) else { return }
        let imported = Set(importedSpaces)
        if let first = importedSpaces.first, !imported.contains(model.activeSpaceId ?? "") { model.activeSpaceId = first }
        for id in starterSpaces where !imported.contains(id) {
            _ = await model.client.tryCall("spaces.delete", params: ["id": id], as: Space?.self)
        }
        await model.refresh()
        let used = Set(model.spaces.map { SpaceProfiles.map[$0.id] ?? $0.profileId })
        for p in starterProfiles where !used.contains(p.id) {
            _ = await model.client.tryCall("profiles.delete", params: ["id": p.id], as: Bool.self)
        }
        model.loadProfiles()
        NSLog("%@", "[Melon] import replaced the starter: \(starterSpaces.filter { !imported.contains($0) }.count) Spaces, "
              + "\(starterProfiles.filter { !used.contains($0.id) }.count) profiles")
    }

    func startOver() {
        steps = [:]; imported = [:]; fileName = nil
        phase = .choosing
        loadPreview()
    }
}


/// One Arc Space's tabs and folders into its Melon Space, organized as in Arc: the profile's Favorites in the Favorites
/// grid, the pinned tabs and folders (nested, with their custom names) in the Pinned section in exactly Arc's order
/// (folders and tabs mixed, as Arc lists them), and Today's tabs in Arc's order, all asleep until opened.
@MainActor
enum ArcSpaceImport {
    static func tabId(_ t: ArcSidebar.Tab) -> UUID { ProfileImport.stableUUID("arc-tab", t.id) }
    static func folderId(_ f: ArcSidebar.Folder) -> UUID { ProfileImport.stableUUID("arc-folder", f.id) }

    /// Ids come from Arc's, so importing again adds only what's new. How many tabs were added, and how many were moved
    /// back out of the Favorites.
    static func place(_ s: ArcSidebar.Space, favorites: [ArcSidebar.Tab], into browser: BrowserModel, space sid: String) -> (tabs: Int, moved: Int) {
        var tabs = 0, moved = 0
        var restored = Set<UUID>()
        func add(_ t: ArcSidebar.Tab, favorite: Bool = false, pinned: Bool = false, folder: UUID? = nil) {
            let id = tabId(t)
            if let had = browser.info(id) {
                // Melon before 2026-11-11 brought Arc's pinned tabs in as Favorites. Importing again puts a
                // tab that is a Favorite here but not in Arc back where Arc has it; anything else the person
                // moved since stays where they put it.
                if had.pinned && !favorite && had.spaceId == sid {
                    if let folder { browser.setFolder(id, folder) } else { browser.setListPinned(id, pinned) }
                    moved += 1
                } else if had.spaceId == sid, !had.pinned, !had.listPinned, had.folderId == nil, folder != nil || pinned {
                    // Sync used to drop pinned tabs out of their folder into Today (a device that hadn't received the
                    // folder yet pushed them out of it): importing again puts them back where Arc has them.
                    if let folder { browser.setFolder(id, folder) } else { browser.setListPinned(id, true) }
                    restored.insert(id)
                    moved += 1
                }
                return
            }
            browser.insertSyncedTab(id: id, url: t.url, title: t.title, spaceId: sid, pinned: favorite, folderId: folder,
                                    listPinned: pinned, customTitle: t.customTitle)
            tabs += 1
        }
        /// A container of the Pinned section: its folders and tabs, then their order among each other as Arc has it
        /// (folders and tabs sit in separate lists, so without it the folders would all come first).
        func addPinned(_ items: [ArcSidebar.Item], in parent: UUID?) {
            var line: [UUID] = []
            for item in items {
                switch item {
                case .tab(let t):
                    add(t, pinned: parent == nil, folder: parent)
                    line.append(tabId(t))
                case .folder(let f):
                    let fid = folderId(f)
                    browser.upsertSyncedFolder(id: fid, name: f.name, spaceId: sid, collapsed: true, parentId: parent)
                    line.append(fid)
                    addPinned(f.items, in: fid)
                }
            }
            browser.adoptPinnedOrder(line, in: parent, space: sid, moving: restored)
        }
        favorites.forEach { add($0, favorite: true) }
        addPinned(s.pinned, in: nil)
        s.open.forEach { add($0) }
        return (tabs, moved)
    }

    /// The Spaces' order once an import's Spaces are in: the ones it created (`created`) go where Arc has them among the
    /// imported ones (`arcOrder`); every other Space keeps its place. nil when nothing changes.
    static func spaceOrder(current: [String], arcOrder: [String], created: Set<String>) -> [String]? {
        guard !created.isEmpty else { return nil }
        return PinnedOrder.adopting(arcOrder, fresh: created, in: current)
    }
}

/// Names for imported bookmarks that came without one (and that the browser's history didn't know): the page's own
/// title, fetched without cookies. A page that sends the visitor to another site, like a sign-in, is left alone, since
/// its title isn't the bookmark's.
enum PageTitles {
    static func fetch(_ urls: [String], limit: Int = 200) async -> [String: String] {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 8
        c.httpShouldSetCookies = false
        c.httpAdditionalHeaders = ["Accept": "text/html"]
        let session = URLSession(configuration: c)
        defer { session.finishTasksAndInvalidate() }
        var out: [String: String] = [:]
        let list = Array(Set(urls).prefix(limit))
        // A few at a time.
        for chunk in stride(from: 0, to: list.count, by: 6).map({ Array(list[$0..<min($0 + 6, list.count)]) }) {
            await withTaskGroup(of: (String, String?).self) { group in
                for u in chunk { group.addTask { (u, await title(of: u, session: session)) } }
                for await (u, t) in group { if let t { out[u] = t } }
            }
        }
        return out
    }

    private static func title(of url: String, session: URLSession) async -> String? {
        guard let u = URL(string: url), u.scheme == "https" || u.scheme == "http",
              let (data, resp) = try? await session.data(from: u), (resp as? HTTPURLResponse)?.statusCode == 200,
              let final = resp.url, final.host?.lowercased() == u.host?.lowercased() else { return nil }
        let head = data.prefix(512 * 1024)
        guard let html = String(data: head, encoding: .utf8) ?? String(data: head, encoding: .isoLatin1),
              let rx = try? NSRegularExpression(pattern: "<title[^>]*>([^<]{1,300})</title>", options: .caseInsensitive),
              let m = rx.firstMatch(in: html, range: NSRange(html.startIndex..., in: html)),
              let r = Range(m.range(at: 1), in: html) else { return nil }
        let t = decodeEntities(String(html[r])).components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        return t.isEmpty ? nil : t
    }

    static func decodeEntities(_ s: String) -> String {
        var out = s
        for (e, c) in [("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&#x27;", "'"), ("&apos;", "'"), ("&nbsp;", " "), ("&middot;", "·"), ("&mdash;", "—"), ("&ndash;", "–")] {
            out = out.replacingOccurrences(of: e, with: c)
        }
        return out
    }
}

// MARK: - Views

/// Browser tiles, then what to bring over; while importing, each kind's progress; then what came in.
struct ImportPanel: View {
    @Environment(\.dialogPalette) private var theme
    @ObservedObject var vm: ImportViewModel
    /// Cards on a glass backdrop (first run) are a little lighter than on the dialog's dark card.
    var onGlass = false

    var body: some View {
        Group {
            switch vm.phase {
            case .loading:
                VStack(spacing: 10) { ProgressView().controlSize(.small); Text(L10n.t("Looking for browsers…")).font(.system(size: 12)).foregroundStyle(theme.secondary) }
                    .frame(maxWidth: .infinity, minHeight: 200)
            case .choosing:
                if vm.browsers.isEmpty {
                    VStack(spacing: 14) {
                        Image(systemName: "safari").font(.system(size: 30, weight: .light)).foregroundStyle(theme.label)
                        Text(L10n.t("No other browsers were found.")).font(.system(size: 13)).foregroundStyle(theme.secondary)
                        fileRow
                    }
                    .frame(maxWidth: .infinity, minHeight: 200)
                } else {
                    chooser.transition(.opacity)
                }
            case .running, .done:
                progress.transition(.opacity.combined(with: .scale(scale: 0.98)))
            }
        }
        .animation(Motion.anim(.easeInOut(duration: 0.25)), value: vm.phase)
    }

    private var cardFill: Color { onGlass ? theme.glassCard : Color.white.opacity(0.045) }

    // MARK: Choosing

    private var chooser: some View {
        VStack(alignment: .leading, spacing: 16) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 108, maximum: 140), spacing: 10)], alignment: .leading, spacing: 10) {
                ForEach(vm.browsers) { b in
                    BrowserTile(browser: b, selected: vm.source == b.source, fill: cardFill) {
                        Motion.with(.spring(response: 0.3, dampingFraction: 0.8)) { vm.source = b.source }
                    }
                }
            }
            if let b = vm.current {
                if b.needsAccess && b.profiles.isEmpty || b.source == .safari {
                    accessNote(b)
                }
                if b.profiles.count > 1 {
                    HStack(spacing: 8) {
                        Text(L10n.t("Profile")).font(.system(size: 12)).foregroundStyle(theme.secondary)
                        DialogMenu(title: vm.allProfiles ? L10n.t("All {count} Profiles", ["count": b.profiles.count]) : vm.profile?.name ?? L10n.t("Choose"),
                                   icon: vm.allProfiles ? "person.2.crop.square.stack" : "person.crop.circle") {
                            Button(L10n.t("All {count} Profiles", ["count": b.profiles.count])) { vm.allProfiles = true }
                            Divider()
                            ForEach(b.profiles) { p in Button(p.name) { vm.allProfiles = false; vm.profile = p } }
                        }
                        if vm.allProfiles {
                            Text(b.profiles.map(\.name).joined(separator: ", ")).font(.system(size: 11)).foregroundStyle(theme.label)
                                .lineLimit(1).truncationMode(.tail)
                        }
                    }
                }
                if !b.profiles.isEmpty { kindList }
            }
            fileRow
        }
    }

    /// A bookmarks file instead of a browser's own data.
    private var fileRow: some View {
        HStack(spacing: 11) {
            Image(systemName: "doc.text").font(.system(size: 12, weight: .semibold)).foregroundStyle(theme.secondary)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(theme.chip))
            VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("Bookmarks file")).font(.system(size: 13, weight: .medium)).foregroundStyle(theme.text)
                Text(L10n.t("An HTML export from any browser, or Chrome's Bookmarks file."))
                    .font(.system(size: 11)).foregroundStyle(theme.label).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            // With a browser chosen, its list above has the Space menu.
            if vm.browsers.isEmpty || vm.kinds.isDisjoint(with: vm.targetKinds), let spaces = vm.model?.spaces, spaces.count > 1 {
                DialogMenu(title: spaces.first { $0.id == vm.spaceId }?.name ?? L10n.t("Space")) {
                    ForEach(spaces) { s in Button(s.name) { vm.spaceId = s.id } }
                }
            }
            Button(L10n.t("Choose File…")) { vm.chooseBookmarksFile() }.buttonStyle(SoftButton(prominent: false))
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(cardFill))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(theme.stroke))
    }

    private func accessNote(_ b: DetectedBrowser) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "lock.shield").font(.system(size: 15)).foregroundStyle(theme.accent)
            VStack(alignment: .leading, spacing: 6) {
                Text(b.source == .safari
                     ? L10n.t("macOS protects Safari's data. Give Melon Full Disk Access to bring over its bookmarks and history; Safari passwords can be exported from the Passwords app.")
                     : L10n.t("macOS kept Melon out of {title}'s data. Allow Melon in Privacy & Security, then come back.", ["title": b.source.title]))
                    .font(.system(size: 11.5)).foregroundStyle(theme.secondary).fixedSize(horizontal: false, vertical: true)
                Button(L10n.t("Open Privacy & Security")) {
                    if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") { NSWorkspace.shared.open(u) }
                }
                .buttonStyle(.link).font(.system(size: 11.5, weight: .medium))
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(cardFill))
    }

    private var kindList: some View {
        VStack(spacing: 0) {
            ForEach(vm.orderedKinds) { k in
                let count = vm.countText(k)
                let empty = vm.preview?.counts[k] == 0
                Button { vm.toggle(k) } label: {
                    HStack(alignment: .top, spacing: 11) {
                        Image(systemName: k.icon).font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(vm.kinds.contains(k) ? Color.black.opacity(0.8) : theme.secondary)
                            .frame(width: 26, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(vm.kinds.contains(k) ? theme.accent : theme.chip))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(k.title).font(.system(size: 13, weight: .medium)).foregroundStyle(theme.text)
                                if let count {
                                    Text(count).font(.system(size: 11, weight: .medium)).foregroundStyle(theme.label)
                                } else if vm.preview == nil {
                                    ProgressView().controlSize(.mini)
                                }
                            }
                            Text(empty ? L10n.t("Nothing to bring over.") : vm.detail(k)).font(.system(size: 11)).foregroundStyle(theme.label)
                                .fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: vm.kinds.contains(k) ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 17)).foregroundStyle(vm.kinds.contains(k) ? theme.accent : theme.label)
                            .padding(.top, 3)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(empty)
                .opacity(empty ? 0.45 : 1)
                .accessibilityAddTraits(vm.kinds.contains(k) ? .isSelected : [])
                if k != vm.orderedKinds.last { Rectangle().fill(theme.stroke).frame(height: 1).padding(.leading, 49) }
            }
            if !vm.kinds.isDisjoint(with: vm.targetKinds), let spaces = vm.model?.spaces, spaces.count > 1 {
                Rectangle().fill(theme.stroke).frame(height: 1)
                HStack {
                    Text(vm.arcSpacesChosen ? L10n.t("Bookmarks go into")
                         : vm.kinds.isDisjoint(with: [.tabs, .bookmarks]) ? L10n.t("Save passwords and sign-ins in") : L10n.t("Bring them into"))
                        .font(.system(size: 12)).foregroundStyle(theme.secondary)
                    Spacer()
                    DialogMenu(title: spaces.first { $0.id == vm.spaceId }?.name ?? L10n.t("Space")) {
                        ForEach(spaces) { s in Button(s.name) { vm.spaceId = s.id } }
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
            }
        }
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(cardFill))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(theme.stroke))
        .animation(Motion.anim(.easeOut(duration: 0.15)), value: vm.kinds)
    }

    // MARK: Running / done

    private var progress: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                if vm.fileName != nil {
                    Image(systemName: "doc.text").font(.system(size: 24, weight: .light)).foregroundStyle(theme.secondary)
                        .frame(width: 34, height: 34)
                } else if let s = vm.source, let icon = DetectedBrowser.icon(for: s) {
                    Image(nsImage: icon).resizable().frame(width: 34, height: 34)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(vm.phase == .done ? L10n.t("Brought over from {fileName}", ["fileName": vm.fileName ?? vm.source?.title ?? ""]) : L10n.t("Importing from {fileName}…", ["fileName": vm.fileName ?? vm.source?.title ?? ""]))
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.text)
                    Text(vm.phase == .done ? (vm.steps.values.contains { if case .failed = $0 { return true }; return false }
                                                ? L10n.t("Some of it didn't come over.") : L10n.t("Everything below is in Melon now."))
                         : (vm.status.isEmpty ? L10n.t("Working…") : vm.status))
                        .font(.system(size: 11.5)).foregroundStyle(theme.label).lineLimit(1)
                }
            }
            VStack(spacing: 0) {
                ForEach(ImportKind.allCases.filter { vm.steps[$0] != nil }) { k in
                    StepRow(kind: k, step: vm.steps[k] ?? .waiting, running: vm.phase == .running)
                    if k != ImportKind.allCases.last(where: { vm.steps[$0] != nil }) {
                        Rectangle().fill(theme.stroke).frame(height: 1).padding(.leading, 49)
                    }
                }
            }
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(cardFill))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(theme.stroke))
            if vm.needsFullDiskAccess {
                Button(L10n.t("Open Full Disk Access Settings…")) {
                    if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") { NSWorkspace.shared.open(u) }
                }
                .buttonStyle(SoftButton(prominent: false))
            }
            if vm.phase == .done {
                Button { vm.startOver() } label: { Label(L10n.t("Import from another browser"), systemImage: "arrow.uturn.backward") }
                    .buttonStyle(.link).font(.system(size: 12, weight: .medium))
            }
        }
    }
}

private struct StepRow: View {
    @Environment(\.dialogPalette) private var theme
    let kind: ImportKind
    let step: ImportViewModel.Step
    let running: Bool

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: kind.icon).font(.system(size: 12, weight: .semibold)).foregroundStyle(theme.secondary)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(theme.chip))
            VStack(alignment: .leading, spacing: 2) {
                Text(kind.title).font(.system(size: 13, weight: .medium)).foregroundStyle(theme.text)
                switch step {
                case .done(let s): Text(s).font(.system(size: 11)).foregroundStyle(theme.label)
                case .failed(let s): Text(s).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFFB86B)).fixedSize(horizontal: false, vertical: true)
                default: EmptyView()
                }
            }
            Spacer()
            Group {
                switch step {
                case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(theme.accent).transition(.scale.combined(with: .opacity))
                case .failed: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Color(hex: 0xFFB86B))
                default: ProgressView().controlSize(.small)
                }
            }
            .font(.system(size: 17))
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .animation(Motion.anim(.spring(response: 0.35, dampingFraction: 0.7)), value: step)
    }
}

private struct BrowserTile: View {
    @Environment(\.dialogPalette) private var theme
    let browser: DetectedBrowser
    let selected: Bool
    let fill: Color
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            VStack(spacing: 7) {
                ZStack(alignment: .topTrailing) {
                    Group {
                        if let icon = DetectedBrowser.icon(for: browser.source) { Image(nsImage: icon).resizable() }
                        else { Image(systemName: "globe").resizable().foregroundStyle(theme.secondary).padding(6) }
                    }
                    .frame(width: 40, height: 40)
                    .shadow(color: .black.opacity(0.3), radius: 5, y: 2)
                    .scaleEffect(hover || selected ? 1.06 : 1)
                }
                Text(browser.source.title).font(.system(size: 12, weight: .medium)).foregroundStyle(theme.text).lineLimit(1)
                Text(browser.isDefault ? L10n.t("Default browser") : (browser.needsAccess ? L10n.t("Needs access") : L10n.tn(browser.profiles.count, "{count} profile", "{count} profiles")))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(browser.isDefault ? theme.accent : theme.label)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(selected ? theme.selected : fill))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(selected ? theme.accent : theme.stroke, lineWidth: selected ? 1.5 : 1))
            .overlay(alignment: .topTrailing) {
                if selected {
                    Image(systemName: "checkmark.circle.fill").font(.system(size: 14)).foregroundStyle(theme.accent)
                        .background(Circle().fill(Color.black.opacity(0.4)).padding(1)).padding(6)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .animation(Motion.anim(.spring(response: 0.3, dampingFraction: 0.75)), value: hover)
        .accessibilityLabel(browser.source.title + (browser.isDefault ? L10n.t(", default browser") : ""))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// File ▸ Import From Browser… and Settings ▸ Import: the panel in a floating dialog.
private struct ImportDialogView: View {
    @ObservedObject var vm: ImportViewModel
    let close: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: "square.and.arrow.down.on.square.fill").font(.system(size: 18))
                    .foregroundStyle(DialogTheme.accent)
                    .frame(width: 38, height: 38)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.accent.opacity(0.14)))
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("Import from Another Browser")).font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text(L10n.t("Bring your bookmarks, history, passwords and more into Melon.")).font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                }
                Spacer()
            }
            .padding(.horizontal, 24).padding(.top, 22).padding(.bottom, 16)
            ScrollView { ImportPanel(vm: vm).padding(.horizontal, 24).padding(.bottom, 16) }
            HStack(spacing: 10) {
                Spacer()
                if vm.phase == .done {
                    Button(L10n.t("Done"), action: close).buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                } else {
                    Button(L10n.t("Cancel"), action: close).buttonStyle(SoftButton(prominent: false)).keyboardShortcut(.cancelAction)
                        .disabled(vm.phase == .running)
                    Button { vm.run() } label: { Text(vm.phase == .running ? L10n.t("Importing…") : L10n.t("Import")).frame(minWidth: 80) }
                        .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                        .disabled(!vm.canImport)
                }
            }
            .padding(.horizontal, 22).padding(.vertical, 14)
            .overlay(Rectangle().fill(DialogTheme.stroke).frame(height: 1), alignment: .top)
        }
        .frame(width: 600, height: 640)
        .dialogSurface()
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
    }
}
