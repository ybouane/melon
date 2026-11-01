import AppKit
import SwiftUI

/// File > Import From Browser… (and Settings > Import). Pick source browser + profile + data types, run the
/// import off the main thread, then show a summary. Bookmarks/history merge into Melon's stores (dedupe on
/// URL); passwords go to the engine's login database for the chosen Space's profile.
@MainActor
final class ImportSheetController {
    static let shared = ImportSheetController()

    private weak var bookmarks: BookmarksStore?
    private weak var history: HistoryStore?
    private weak var model: AppModel?
    private var panel: NSPanel?

    /// Called by the main window controller so the sheet can reach the live stores.
    func attach(bookmarks: BookmarksStore, history: HistoryStore, model: AppModel) {
        self.bookmarks = bookmarks; self.history = history; self.model = model
    }

    func present() {
        guard let bookmarks, let history, let model else { return }
        if let panel, panel.isVisible { panel.makeKeyAndOrderFront(nil); return }
        let vm = ImportViewModel(bookmarks: bookmarks, history: history, model: model)
        vm.onClose = { [weak self] in
            guard let p = self?.panel else { return }
            if let parent = p.sheetParent { parent.endSheet(p) } else { p.close() }
            self?.panel = nil
        }
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 460, height: 420),
                        styleMask: [.titled, .closable], backing: .buffered, defer: false)
        p.title = "Import From Browser"
        p.contentView = NSHostingView(rootView: ImportSheetView(vm: vm))
        panel = p
        if let parent = NSApp.keyWindow ?? NSApp.mainWindow { parent.beginSheet(p, completionHandler: nil) }
        else { p.center(); p.makeKeyAndOrderFront(nil) }
    }
}

extension MainWindowController {
    @objc func importFromBrowserCommand(_ sender: Any?) { ImportSheetController.shared.present() }
}

@MainActor
final class ImportViewModel: ObservableObject {
    @Published var sources: [ImportSource] = ImportSource.allCases.filter { $0.isInstalled() }
    @Published var source: ImportSource
    @Published var profiles: [ImportProfile] = []
    @Published var profile: ImportProfile?
    @Published var kinds: Set<ImportKind> = [.bookmarks, .history, .passwords]
    @Published var spaceId: String?
    @Published var running = false
    @Published var status = ""
    @Published var summary: [String] = []
    @Published var failures: [String] = []
    @Published var needsFullDiskAccess = false
    @Published var done = false

    var onClose: () -> Void = {}
    private let bookmarks: BookmarksStore
    private let history: HistoryStore
    let model: AppModel

    init(bookmarks: BookmarksStore, history: HistoryStore, model: AppModel) {
        self.bookmarks = bookmarks; self.history = history; self.model = model
        source = ImportSource.allCases.first { $0.isInstalled() } ?? .chrome
        spaceId = model.activeSpaceId ?? model.spaces.first?.id
        reloadProfiles()
    }

    func reloadProfiles() {
        profiles = ProfileImport.profiles(for: source)
        profile = profiles.first
        if !source.supportsPasswords { kinds.remove(.passwords) }
    }

    func toggle(_ k: ImportKind) { if kinds.contains(k) { kinds.remove(k) } else { kinds.insert(k) } }

    var canImport: Bool { !running && profile != nil && !kinds.isEmpty }

    func run() {
        guard let profile else { return }
        let source = source, kinds = kinds
        running = true; done = false; summary = []; failures = []; needsFullDiskAccess = false
        status = "Starting…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let payload = ProfileImport.collect(source: source, profile: profile, kinds: kinds) { msg in
                DispatchQueue.main.async { self?.status = msg }
            }
            DispatchQueue.main.async { self?.apply(payload) }
        }
    }

    private func apply(_ p: ImportPayload) {
        status = "Saving…"
        var lines: [String] = []
        if p.requested.contains(.bookmarks), p.errors[.bookmarks] == nil {
            let entries = p.bookmarks.map {
                LinkEntry(url: $0.url, title: $0.title, faviconURL: nil, date: $0.dateAdded ?? Date().timeIntervalSince1970, folder: $0.folder)
            }
            let r = bookmarks.merge(entries)
            lines.append("Bookmarks: \(r.added) added" + (r.duplicates > 0 ? ", \(r.duplicates) already present" : ""))
        }
        if p.requested.contains(.history), p.errors[.history] == nil {
            let entries = p.history.map {
                LinkEntry(url: $0.url, title: $0.title, faviconURL: nil, date: $0.lastVisit, visitCount: $0.visitCount)
            }
            let r = history.merge(entries)
            lines.append("History: \(r.added) added, \(r.updated) updated" + (r.trimmed > 0 ? ", \(r.trimmed) oldest not kept (history limit)" : ""))
        }
        if p.requested.contains(.passwords), p.errors[.passwords] == nil {
            lines.append(importPasswords(p.logins))
        }
        for (kind, err) in p.errors.sorted(by: { $0.key.rawValue < $1.key.rawValue }) {
            failures.append("\(kind.title): \(err.errorDescription ?? "failed")")
            if err.isPermissionDenied { needsFullDiskAccess = true }
        }
        summary = lines
        running = false; done = true; status = ""
    }

    private func importPasswords(_ logins: [ImportedLogin]) -> String {
        let saved = logins.filter { !$0.blocked }
        guard let engine = EngineBridge.shared.engine, engine.importPasswords != nil else {
            return "Passwords: the Chromium engine isn't running, nothing imported"
        }
        guard let space = model.spaces.first(where: { $0.id == spaceId }) else { return "Passwords: no Space selected" }
        let pid = SpaceProfiles.map[space.id] ?? space.profileId
        let n = engine.importPasswords?(logins.map(\.engineEntry), intoProfileId: pid) ?? 0
        return "Passwords: \(n) of \(logins.count) entries imported into \(space.name) (\(saved.count) saved logins found)"
    }
}

struct ImportSheetView: View {
    @ObservedObject var vm: ImportViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Import From Browser").font(.title3.weight(.semibold))

            if vm.sources.isEmpty {
                Text("No supported browsers were found.").foregroundStyle(.secondary)
            } else {
                Form {
                    Picker("Browser", selection: $vm.source) {
                        ForEach(vm.sources) { Text($0.title).tag($0) }
                    }
                    .onChange(of: vm.source) { _ in vm.reloadProfiles() }
                    if vm.source.isChromium {
                        Picker("Profile", selection: $vm.profile) {
                            if vm.profiles.isEmpty { Text("No profiles found").tag(ImportProfile?.none) }
                            ForEach(vm.profiles) { Text($0.name).tag(Optional($0)) }
                        }
                    }
                    Section("Import") {
                        ForEach(ImportKind.allCases) { k in
                            Toggle(k.title, isOn: Binding(get: { vm.kinds.contains(k) }, set: { _ in vm.toggle(k) }))
                                .disabled(k == .passwords && !vm.source.supportsPasswords)
                        }
                    }
                    if vm.kinds.contains(.passwords) {
                        Picker("Passwords into", selection: $vm.spaceId) {
                            ForEach(vm.model.spaces) { Text($0.name).tag(Optional($0.id)) }
                        }
                    }
                }
                .formStyle(.grouped)
                .disabled(vm.running)

                if vm.kinds.contains(.passwords) {
                    note("macOS will ask you to allow access to the browser's Keychain item to decrypt passwords. Only you can approve that prompt.")
                }
                if vm.source == .safari {
                    note("Safari data is protected by macOS. Melon needs Full Disk Access to read it. Safari passwords can't be imported (export a CSV from the Passwords app).")
                }
            }

            if vm.running {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(vm.status).font(.callout).foregroundStyle(.secondary) }
            }
            if vm.done {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(vm.summary, id: \.self) { Label($0, systemImage: "checkmark.circle").font(.callout) }
                    ForEach(vm.failures, id: \.self) {
                        Label($0, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.orange)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if vm.summary.isEmpty && vm.failures.isEmpty { Text("Nothing to import.").font(.callout).foregroundStyle(.secondary) }
                    if vm.needsFullDiskAccess {
                        Button("Open Full Disk Access Settings…") {
                            if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") { NSWorkspace.shared.open(u) }
                        }
                    }
                }
            }

            Spacer(minLength: 0)
            HStack {
                Spacer()
                Button(vm.done ? "Done" : "Cancel") { vm.onClose() }.keyboardShortcut(.cancelAction)
                Button(vm.done ? "Import Again" : "Import") { vm.run() }
                    .keyboardShortcut(.defaultAction).disabled(!vm.canImport)
            }
        }
        .padding(20)
        .frame(width: 460, height: 420)
    }

    private func note(_ s: String) -> some View {
        Text(s).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}
