import AppKit
import SwiftUI

/// Bringing a person's things over from another browser: File ▸ Import From Browser…, Settings ▸ Import, and the
/// first-run guide all use `ImportPanel`. It finds the browsers installed, shows what each profile holds, then
/// imports bookmarks and history (merged by URL into Melon's stores), passwords (into the chosen Space's profile),
/// Web Store extensions and, from Arc, its Spaces with their pinned tabs, folders and open tabs.
@MainActor
final class ImportSheetController {
    static let shared = ImportSheetController()

    private(set) weak var bookmarks: BookmarksStore?
    private(set) weak var history: HistoryStore?
    private(set) weak var model: AppModel?
    private(set) weak var browser: BrowserModel?
    private let dialog = FloatingDialog()

    /// Called by the main window controller so imports can reach the live stores.
    func attach(bookmarks: BookmarksStore, history: HistoryStore, model: AppModel, browser: BrowserModel) {
        self.bookmarks = bookmarks; self.history = history; self.model = model; self.browser = browser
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
            while vm.preview == nil { try? await Task.sleep(nanoseconds: 100_000_000) }
            vm.kinds = vm.kinds.intersection([.bookmarks, .history, .spaces])
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            NSLog("[Melon] test import from \(source.rawValue): \(vm.chosenProfiles.count) profiles, \(vm.kinds.map(\.rawValue).sorted())")
            vm.run()
            while vm.phase != .done { try? await Task.sleep(nanoseconds: 100_000_000) }
            NSLog("[Melon] test import done: \(vm.imported.map { "\($0.key.rawValue)=\($0.value)" }.sorted()) steps=\(vm.steps.values.map { "\($0)" })")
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
                self.source = list.first(where: { !$0.needsAccess })?.source ?? list.first?.source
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

    func toggle(_ k: ImportKind) { if kinds.contains(k) { kinds.remove(k) } else { kinds.insert(k) } }

    /// "96 bookmarks", "44,347 pages", … for a kind, from the preview.
    func countText(_ k: ImportKind) -> String? {
        guard let n = preview?.counts[k] else { return nil }
        let f = n.formatted()
        switch k {
        case .bookmarks: return n == 1 ? "1 bookmark" : "\(f) bookmarks"
        case .history: return n == 1 ? "1 page" : "\(f) pages"
        case .passwords: return n == 1 ? "1 password" : "\(f) passwords"
        case .extensions: return n == 1 ? "1 extension" : "\(f) extensions"
        case .spaces: return n == 1 ? "1 Space" : "\(f) Spaces"
        }
    }

    func detail(_ k: ImportKind) -> String {
        let name = source?.title ?? "the browser"
        switch k {
        case .bookmarks: return "With their folders, merged with any you already have."
        case .history: return "So the address bar suggests the sites you visit."
        case .passwords: return "macOS asks once to unlock \(name)'s passwords. Only you can approve it."
        case .extensions:
            let names = preview?.extensionNames ?? []
            if names.isEmpty { return "Installed again from the Chrome Web Store." }
            let shown = names.prefix(3).joined(separator: ", ")
            return names.count > 3 ? "\(shown) and \(names.count - 3) more, from the Chrome Web Store." : "\(shown), from the Chrome Web Store."
        case .spaces: return "Each Arc Space with its icon and color, pinned tabs, folders and open tabs. Favorites become pinned tabs."
        }
    }

    func run() {
        guard let source, canImport else { return }
        let kinds = kinds
        let chosen = chosenProfiles
        phase = .running
        needsFullDiskAccess = false
        imported = [:]
        steps = Dictionary(uniqueKeysWithValues: orderedKinds.filter(kinds.contains).map { ($0, Step.waiting) })
        status = "Reading \(source.title)…"
        Task.detached(priority: .userInitiated) {
            let payload = ProfileImport.collect(source: source, profiles: chosen, kinds: kinds) { msg in
                Task { @MainActor in self.status = msg }
            }
            await self.apply(payload, source: source)
        }
    }

    /// Brings each kind in on the main thread, one at a time, pausing between them so the steps visibly progress.
    private func apply(_ p: ImportPayload, source: ImportSource) async {
        let c = ImportSheetController.shared
        status = ""
        for k in orderedKinds where p.requested.contains(k) {
            steps[k] = .working
            try? await Task.sleep(nanoseconds: 140_000_000)
            if let err = p.errors[k] {
                steps[k] = .failed(err.errorDescription ?? "Couldn't be read.")
                if err.isPermissionDenied { needsFullDiskAccess = true }
                continue
            }
            switch k {
            case .bookmarks:
                guard let store = c.bookmarks else { steps[k] = .failed("Melon isn't ready yet."); continue }
                let r = store.merge(p.bookmarks.map {
                    LinkEntry(url: $0.url, title: $0.title, faviconURL: nil, date: $0.dateAdded ?? Date().timeIntervalSince1970, folder: $0.folder)
                })
                imported[k] = r.added
                let untitled = p.bookmarks.filter { $0.title.isEmpty || $0.title == $0.url }.map(\.url)
                if !untitled.isEmpty {
                    Task { @MainActor in
                        for (url, title) in await PageTitles.fetch(untitled) { c.bookmarks?.setTitle(title, forUntitled: url) }
                    }
                }
                steps[k] = .done(r.duplicates > 0 ? "\(r.added.formatted()) added, \(r.duplicates.formatted()) already here" : "\(r.added.formatted()) added")
            case .history:
                guard let store = c.history else { steps[k] = .failed("Melon isn't ready yet."); continue }
                let r = store.merge(p.history.map { LinkEntry(url: $0.url, title: $0.title, faviconURL: nil, date: $0.lastVisit, visitCount: $0.visitCount) })
                imported[k] = r.added + r.updated
                // Melon keeps a capped history, so a long one comes over as its most recent pages.
                steps[k] = .done(r.trimmed > 0 ? "Your \(store.items.count.formatted()) most recent pages" : "\((r.added + r.updated).formatted()) pages")
            case .passwords:
                steps[k] = importPasswords(p.logins)
            case .extensions:
                guard let engine = EngineBridge.shared.engine else { steps[k] = .failed("Extensions need the Chromium engine."); continue }
                for e in p.extensions { engine.installExtension(fromWebStoreId: e.id) }
                imported[k] = p.extensions.count
                steps[k] = .done(p.extensions.isEmpty ? "None to install" : "\(p.extensions.count) installing")
            case .spaces:
                guard let arc = p.arc else { steps[k] = .failed("Arc's sidebar wasn't found."); continue }
                let r = importArc(arc)
                imported[k] = r.spaces
                steps[k] = .done("\(r.spaces) Spaces, \(r.tabs.formatted()) tabs")
            }
        }
        status = ""
        phase = .done
        var params: [String: Any] = ["source": source.rawValue, "context": context, "profiles": chosenProfiles.count]
        for (k, n) in imported { params[k.rawValue] = n }
        params["failed"] = steps.values.filter { if case .failed = $0 { return true }; return false }.count
        Telemetry.shared.track("import_complete", params)
    }

    private func importPasswords(_ logins: [ImportedLogin]) -> Step {
        guard let engine = EngineBridge.shared.engine, engine.importPasswords != nil else {
            return .failed("Passwords need the Chromium engine.")
        }
        guard let model, let space = model.spaces.first(where: { $0.id == spaceId }) ?? model.spaces.first else {
            return .failed("Melon is still starting. Try again in a moment.")
        }
        let pid = SpaceProfiles.map[space.id] ?? space.profileId
        let n = engine.importPasswords?(logins.map(\.engineEntry), intoProfileId: pid) ?? 0
        imported[.passwords] = n
        return .done("\(n.formatted()) saved" + (model.spaces.count > 1 ? " in \(space.name)" : ""))
    }

    /// Arc's Spaces become Melon Spaces (same name, icon and color) with their pinned tabs, folders and open tabs, all
    /// unloaded until opened. Ids come from Arc's, so importing again adds only what's new.
    private func importArc(_ arc: ArcSidebar) -> (spaces: Int, tabs: Int) {
        guard let model, let browser = ImportSheetController.shared.browser else { return (0, 0) }
        var spaces = 0, tabs = 0
        var favoritesPlaced = arc.favorites.isEmpty
        browser.performBatch {
            for s in arc.spaces where !s.isEmpty || !favoritesPlaced {
                let sid = ProfileImport.stableUUID("arc-space", s.id).uuidString.lowercased()
                if !model.spaces.contains(where: { $0.id == sid }) {
                    model.createSpace(id: sid, name: s.title, folder: nil, icon: s.emoji ?? "🌐", accent: s.colorHex)
                    spaces += 1
                }
                @MainActor func add(_ t: ArcSidebar.Tab, pinned: Bool, folder: UUID?) {
                    let id = ProfileImport.stableUUID("arc-tab", t.id)
                    guard !browser.tabs.contains(where: { $0.id == id }) else { return }
                    browser.insertSyncedTab(id: id, url: t.url, title: t.title, spaceId: sid, pinned: pinned, folderId: folder)
                    tabs += 1
                }
                if !favoritesPlaced {
                    arc.favorites.forEach { add($0, pinned: true, folder: nil) }
                    favoritesPlaced = true
                }
                s.pinned.forEach { add($0, pinned: true, folder: nil) }
                for f in s.folders {
                    let fid = ProfileImport.stableUUID("arc-folder", f.id)
                    browser.upsertSyncedFolder(id: fid, name: f.name, spaceId: sid, collapsed: true)
                    f.tabs.forEach { add($0, pinned: false, folder: fid) }
                }
                s.open.forEach { add($0, pinned: false, folder: nil) }
            }
        }
        return (spaces, tabs)
    }

    func startOver() {
        steps = [:]; imported = [:]
        phase = .choosing
        loadPreview()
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
    @ObservedObject var vm: ImportViewModel
    /// Cards on a glass backdrop (first run) are a little lighter than on the dialog's dark card.
    var onGlass = false

    var body: some View {
        Group {
            switch vm.phase {
            case .loading:
                VStack(spacing: 10) { ProgressView().controlSize(.small); Text("Looking for browsers…").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary) }
                    .frame(maxWidth: .infinity, minHeight: 200)
            case .choosing:
                if vm.browsers.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "safari").font(.system(size: 30, weight: .light)).foregroundStyle(DialogTheme.label)
                        Text("No other browsers were found.").font(.system(size: 13)).foregroundStyle(DialogTheme.secondary)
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

    private var cardFill: Color { Color.white.opacity(onGlass ? 0.07 : 0.045) }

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
                        Text("Profile").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary)
                        DialogMenu(title: vm.allProfiles ? "All \(b.profiles.count) Profiles" : vm.profile?.name ?? "Choose",
                                   icon: vm.allProfiles ? "person.2.crop.square.stack" : "person.crop.circle") {
                            Button("All \(b.profiles.count) Profiles") { vm.allProfiles = true }
                            Divider()
                            ForEach(b.profiles) { p in Button(p.name) { vm.allProfiles = false; vm.profile = p } }
                        }
                        if vm.allProfiles {
                            Text(b.profiles.map(\.name).joined(separator: ", ")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                                .lineLimit(1).truncationMode(.tail)
                        }
                    }
                }
                if !b.profiles.isEmpty { kindList }
            }
        }
    }

    private func accessNote(_ b: DetectedBrowser) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "lock.shield").font(.system(size: 15)).foregroundStyle(DialogTheme.accent)
            VStack(alignment: .leading, spacing: 6) {
                Text(b.source == .safari
                     ? "macOS protects Safari's data. Give Melon Full Disk Access to bring over its bookmarks and history; Safari passwords can be exported from the Passwords app."
                     : "macOS kept Melon out of \(b.source.title)'s data. Allow Melon in Privacy & Security, then come back.")
                    .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
                Button("Open Privacy & Security") {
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
                            .foregroundStyle(vm.kinds.contains(k) ? Color.black.opacity(0.8) : DialogTheme.secondary)
                            .frame(width: 26, height: 26)
                            .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(vm.kinds.contains(k) ? DialogTheme.accent : Color.white.opacity(0.07)))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(k.title).font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.text)
                                if let count {
                                    Text(count).font(.system(size: 11, weight: .medium)).foregroundStyle(DialogTheme.label)
                                } else if vm.preview == nil {
                                    ProgressView().controlSize(.mini)
                                }
                            }
                            Text(empty ? "Nothing to bring over." : vm.detail(k)).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                                .fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: vm.kinds.contains(k) ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 17)).foregroundStyle(vm.kinds.contains(k) ? DialogTheme.accent : DialogTheme.label)
                            .padding(.top, 3)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(empty)
                .opacity(empty ? 0.45 : 1)
                .accessibilityAddTraits(vm.kinds.contains(k) ? .isSelected : [])
                if k != vm.orderedKinds.last { Rectangle().fill(DialogTheme.stroke).frame(height: 1).padding(.leading, 49) }
            }
            if vm.kinds.contains(.passwords), let spaces = vm.model?.spaces, spaces.count > 1 {
                Rectangle().fill(DialogTheme.stroke).frame(height: 1)
                HStack {
                    Text("Save passwords in").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary)
                    Spacer()
                    DialogMenu(title: spaces.first { $0.id == vm.spaceId }?.name ?? "Space") {
                        ForEach(spaces) { s in Button(s.name) { vm.spaceId = s.id } }
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
            }
        }
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(cardFill))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
        .animation(Motion.anim(.easeOut(duration: 0.15)), value: vm.kinds)
    }

    // MARK: Running / done

    private var progress: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                if let s = vm.source, let icon = DetectedBrowser.icon(for: s) {
                    Image(nsImage: icon).resizable().frame(width: 34, height: 34)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(vm.phase == .done ? "Brought over from \(vm.source?.title ?? "")" : "Importing from \(vm.source?.title ?? "")…")
                        .font(.system(size: 14, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text(vm.phase == .done ? "Everything below is in Melon now." : (vm.status.isEmpty ? "Working…" : vm.status))
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.label).lineLimit(1)
                }
            }
            VStack(spacing: 0) {
                ForEach(vm.orderedKinds.filter { vm.steps[$0] != nil }) { k in
                    StepRow(kind: k, step: vm.steps[k] ?? .waiting, running: vm.phase == .running)
                    if k != vm.orderedKinds.last(where: { vm.steps[$0] != nil }) {
                        Rectangle().fill(DialogTheme.stroke).frame(height: 1).padding(.leading, 49)
                    }
                }
            }
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(cardFill))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
            if vm.needsFullDiskAccess {
                Button("Open Full Disk Access Settings…") {
                    if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") { NSWorkspace.shared.open(u) }
                }
                .buttonStyle(SoftButton(prominent: false))
            }
            if vm.phase == .done {
                Button { vm.startOver() } label: { Label("Import from another browser", systemImage: "arrow.uturn.backward") }
                    .buttonStyle(.link).font(.system(size: 12, weight: .medium))
            }
        }
    }
}

private struct StepRow: View {
    let kind: ImportKind
    let step: ImportViewModel.Step
    let running: Bool

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: kind.icon).font(.system(size: 12, weight: .semibold)).foregroundStyle(DialogTheme.secondary)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(0.07)))
            VStack(alignment: .leading, spacing: 2) {
                Text(kind.title).font(.system(size: 13, weight: .medium)).foregroundStyle(DialogTheme.text)
                switch step {
                case .done(let s): Text(s).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                case .failed(let s): Text(s).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFFB86B)).fixedSize(horizontal: false, vertical: true)
                default: EmptyView()
                }
            }
            Spacer()
            Group {
                switch step {
                case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(DialogTheme.accent).transition(.scale.combined(with: .opacity))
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
                        else { Image(systemName: "globe").resizable().foregroundStyle(DialogTheme.secondary).padding(6) }
                    }
                    .frame(width: 40, height: 40)
                    .shadow(color: .black.opacity(0.3), radius: 5, y: 2)
                    .scaleEffect(hover || selected ? 1.06 : 1)
                }
                Text(browser.source.title).font(.system(size: 12, weight: .medium)).foregroundStyle(DialogTheme.text).lineLimit(1)
                Text(browser.isDefault ? "Default browser" : (browser.needsAccess ? "Needs access" : "\(browser.profiles.count) profile\(browser.profiles.count == 1 ? "" : "s")"))
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(browser.isDefault ? DialogTheme.accent : DialogTheme.label)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(selected ? Color.white.opacity(0.11) : fill))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(selected ? DialogTheme.accent : DialogTheme.stroke, lineWidth: selected ? 1.5 : 1))
            .overlay(alignment: .topTrailing) {
                if selected {
                    Image(systemName: "checkmark.circle.fill").font(.system(size: 14)).foregroundStyle(DialogTheme.accent)
                        .background(Circle().fill(Color.black.opacity(0.4)).padding(1)).padding(6)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .animation(Motion.anim(.spring(response: 0.3, dampingFraction: 0.75)), value: hover)
        .accessibilityLabel(browser.source.title + (browser.isDefault ? ", default browser" : ""))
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
                    Text("Import from Another Browser").font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text("Bring your bookmarks, history, passwords and more into Melon.").font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                }
                Spacer()
            }
            .padding(.horizontal, 24).padding(.top, 22).padding(.bottom, 16)
            ScrollView { ImportPanel(vm: vm).padding(.horizontal, 24).padding(.bottom, 16) }
            HStack(spacing: 10) {
                Spacer()
                if vm.phase == .done {
                    Button("Done", action: close).buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                } else {
                    Button("Cancel", action: close).buttonStyle(SoftButton(prominent: false)).keyboardShortcut(.cancelAction)
                        .disabled(vm.phase == .running)
                    Button { vm.run() } label: { Text(vm.phase == .running ? "Importing…" : "Import").frame(minWidth: 80) }
                        .buttonStyle(SoftButton(prominent: true)).keyboardShortcut(.defaultAction)
                        .disabled(!vm.canImport)
                }
            }
            .padding(.horizontal, 22).padding(.vertical, 14)
            .overlay(Rectangle().fill(DialogTheme.stroke).frame(height: 1), alignment: .top)
        }
        .frame(width: 600, height: 640)
        .background(DialogTheme.bg)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
    }
}
