import AppKit
import SwiftUI

/// The omnibar FILE PICKER (PLAN.md §5/§6B): an integrated, floating file browser — NOT a tab. Type to
/// filter the current folder, arrow-navigate into directories, ⏎ to open a file in an editor tab. Works
/// for LOCAL and REMOTE (ssh) spaces (everything goes through the Core's remote-aware `fs.*`). Supports
/// rename / delete / move / new-folder, and an "open as full tab" affordance. Presented like the command
/// bar (dimmed backdrop, floating box) so it feels like part of the omnibar, not a separate window.
@MainActor
final class FilePickerController: NSObject, NSWindowDelegate {
    static let shared = FilePickerController()
    private var panel: NSPanel?

    func present(model: AppModel, browser: BrowserModel, over parent: NSWindow) {
        dismiss()
        guard let spaceId = browser.currentSpaceId ?? model.activeSpaceId else { return }
        let root = FilePickerView(model: model, browser: browser, spaceId: spaceId,
                                  onClose: { [weak self] in self?.dismiss() })
        let pf = parent.frame
        let hosting = NSHostingView(rootView: root)
        hosting.frame = NSRect(origin: .zero, size: pf.size)
        let p = FilePickerPanel(contentRect: hosting.frame,
                                styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isFloatingPanel = true; p.level = .modalPanel
        p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = false
        p.contentView = hosting; p.delegate = self
        p.setFrameOrigin(pf.origin)
        parent.addChildWindow(p, ordered: .above)
        p.makeKeyAndOrderFront(nil)
        panel = p
    }

    func dismiss() {
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil
    }
    func windowDidResignKey(_ notification: Notification) { dismiss() }
}

private final class FilePickerPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct FilePickerView: View {
    @ObservedObject var model: AppModel
    let browser: BrowserModel
    let spaceId: String
    var onClose: () -> Void

    @State private var dir = "."                 // current directory, relative to the space root
    @State private var entries: [FsEntry] = []
    @State private var filter = ""
    @State private var sel = 0
    @State private var loading = true
    @State private var renaming: String? = nil   // path being renamed
    @State private var renameText = ""
    @FocusState private var searchFocused: Bool
    @FocusState private var renameFocused: Bool

    private var shown: [FsEntry] {
        let f = filter.trimmingCharacters(in: .whitespaces).lowercased()
        let base = f.isEmpty ? entries : entries.filter { $0.name.lowercased().contains(f) }
        return base
    }
    private var crumbs: [String] { dir == "." ? [] : dir.split(separator: "/").map(String.init) }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .top) {
                Color.black.opacity(0.30).ignoresSafeArea().contentShape(Rectangle()).onTapGesture(perform: onClose)
                box
                    .frame(width: 680)
                    .padding(.top, max(70, geo.size.height * 0.13))
            }
        }
        .onAppear { load(".") ; DispatchQueue.main.async { searchFocused = true } }
        .onExitCommand(perform: onClose)
    }

    private var box: some View {
        VStack(spacing: 0) {
            header
            Divider().overlay(Theme.separator)
            list
            Divider().overlay(Theme.separator)
            footer
        }
        .background(Theme.raised)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.raisedBorder, lineWidth: 1))
        .shadow(color: .black.opacity(0.45), radius: 28, y: 10)
    }

    // MARK: Header (breadcrumb + search + actions)

    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "folder").font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                Button { load(".") } label: { Text("Files").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.textMuted) }
                    .buttonStyle(.plain)
                ForEach(Array(crumbs.enumerated()), id: \.offset) { i, c in
                    Image(systemName: "chevron.right").font(.system(size: 8)).foregroundStyle(Theme.textFaint)
                    Button { load(crumbs.prefix(i + 1).joined(separator: "/")) } label: {
                        Text(c).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text)
                    }.buttonStyle(.plain)
                }
                Spacer(minLength: 8)
                iconButton("folder.badge.plus", "New Folder") { promptNewFolder() }
                iconButton("arrow.up.forward.app", "Open in a full Files tab") {
                    browser.newToolTab("files", params: dir == "." ? [:] : ["dir": dir]); onClose()
                }
            }
            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 8)

            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.system(size: 13)).foregroundStyle(Theme.textMuted)
                filterField
            }
            .padding(.horizontal, 16).padding(.bottom, 12)
        }
    }

    private var filterField: some View {
        let tf = TextField("Search files in this folder…", text: $filter)
            .textFieldStyle(.plain).font(.system(size: 15)).foregroundStyle(Theme.text)
            .focused($searchFocused)
            .onChange(of: filter) { _ in sel = 0 }
            .onSubmit { activateSelected() }
        if #available(macOS 14, *) {
            return AnyView(tf
                .onKeyPress(.downArrow) { sel = min(sel + 1, max(0, shown.count - 1)); return .handled }
                .onKeyPress(.upArrow) { sel = max(sel - 1, 0); return .handled }
                .onKeyPress(.rightArrow) { enterIfDir(); return .handled }
                .onKeyPress(.leftArrow) { if filter.isEmpty { goUp(); return .handled }; return .ignored }
                .onKeyPress(.delete) { if filter.isEmpty { goUp(); return .handled }; return .ignored })
        }
        return AnyView(tf)
    }

    // MARK: List

    private var list: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if loading {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small).scaleEffect(0.8)
                            Text("Loading…").font(.system(size: 12)).foregroundStyle(Theme.textFaint)
                        }.frame(maxWidth: .infinity).padding(.vertical, 24)
                    } else if shown.isEmpty {
                        Text("Empty folder").font(.system(size: 12))
                            .foregroundStyle(Theme.textFaint).frame(maxWidth: .infinity).padding(.vertical, 24)
                    }
                    ForEach(Array(shown.enumerated()), id: \.element.id) { idx, e in
                        row(e, idx: idx).id(e.id)
                    }
                }.padding(6)
            }
            .frame(height: 360)
            .onChange(of: sel) { s in
                if s >= 0, s < shown.count { withAnimation(.linear(duration: 0.08)) { proxy.scrollTo(shown[s].id, anchor: .center) } }
            }
        }
    }

    @ViewBuilder private func row(_ e: FsEntry, idx: Int) -> some View {
        let highlighted = idx == min(sel, max(0, shown.count - 1))
        HStack(spacing: 11) {
            Image(systemName: e.isDir ? "folder.fill" : iconFor(e.name))
                .font(.system(size: 13)).foregroundStyle(e.isDir ? Theme.accent(nil) : (highlighted ? .white : Theme.textMuted))
                .frame(width: 18)
            if renaming == e.path {
                TextField("", text: $renameText).textFieldStyle(.plain).font(.system(size: 13))
                    .focused($renameFocused).onSubmit { commitRename(e) }
                    .onExitCommand { renaming = nil }
            } else {
                Text(e.name).font(.system(size: 13)).foregroundStyle(highlighted ? .white : Theme.text).lineLimit(1)
            }
            Spacer(minLength: 8)
            if e.isDir { Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(highlighted ? Color.white.opacity(0.8) : Theme.textFaint) }
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(highlighted ? Theme.accent(nil).opacity(0.85) : Color.clear, in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .onTapGesture { sel = idx; activate(e) }
        .contextMenu {
            Button(e.isDir ? "Open Folder" : "Open File") { activate(e) }
            Button("Rename…") { startRename(e) }
            Button("Move…") { promptMove(e) }
            Divider()
            Button("Delete", role: .destructive) { delete(e) }
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 14) {
            hint("↑↓", "Navigate"); hint("→", "Open folder"); hint("⏎", "Open"); hint("←", "Up")
            Spacer()
            Text(remoteBadge).font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
    }
    private var remoteBadge: String {
        if let s = model.spaces.first(where: { $0.id == spaceId }), let ssh = s.folder?.ssh { return "ssh · \(ssh)" }
        return ""
    }
    private func hint(_ k: String, _ label: String) -> some View {
        HStack(spacing: 4) {
            Text(k).font(.system(size: 10, weight: .semibold)).padding(.horizontal, 5).padding(.vertical, 1)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 4)).foregroundStyle(Theme.textMuted)
            Text(label).font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        }
    }

    private func iconButton(_ name: String, _ help: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: name).font(.system(size: 13)).frame(width: 28, height: 24)
                .foregroundStyle(Theme.textMuted).contentShape(Rectangle())
        }.buttonStyle(.plain).help(help)
    }

    // MARK: Actions

    private func activateSelected() {
        let s = shown
        guard !s.isEmpty else { return }
        activate(s[min(max(sel, 0), s.count - 1)])
    }
    private func activate(_ e: FsEntry) {
        if e.isDir { load(e.path); filter = ""; sel = 0 }
        else { browser.newToolTab("editor", params: ["path": e.path]); onClose() }
    }
    private func enterIfDir() {
        let s = shown
        guard sel >= 0, sel < s.count, s[sel].isDir else { return }
        activate(s[sel])
    }
    private func goUp() {
        guard dir != "." else { return }
        var parts = dir.split(separator: "/").map(String.init); parts.removeLast()
        load(parts.isEmpty ? "." : parts.joined(separator: "/")); filter = ""; sel = 0
    }

    private func load(_ d: String) {
        loading = true; dir = d; entries = []   // clear so the spinner shows (esp. for slow remote loads)
        Task {
            let list = (try? await model.client.call("fs.tree", params: ["spaceId": spaceId, "dir": d], as: [FsEntry].self)) ?? []
            await MainActor.run { entries = list; loading = false; sel = 0; searchFocused = true }
        }
    }

    private func startRename(_ e: FsEntry) {
        renaming = e.path; renameText = e.name
        DispatchQueue.main.async { renameFocused = true }
    }
    private func commitRename(_ e: FsEntry) {
        let nm = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        renaming = nil
        guard !nm.isEmpty, nm != e.name else { return }
        let to = dir == "." ? nm : "\(dir)/\(nm)"
        mutate("fs.rename", ["spaceId": spaceId, "from": e.path, "to": to])
    }
    private func delete(_ e: FsEntry) {
        let a = NSAlert()
        a.messageText = "Delete “\(e.name)”?"
        a.informativeText = e.isDir ? "This folder and its contents will be deleted." : "This file will be deleted."
        a.alertStyle = .warning
        a.addButton(withTitle: "Delete"); a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn { mutate("fs.delete", ["spaceId": spaceId, "path": e.path]) }
    }
    private func promptMove(_ e: FsEntry) {
        if let to = prompt("Move “\(e.name)”", "New path (relative to the project root)", e.path) {
            mutate("fs.rename", ["spaceId": spaceId, "from": e.path, "to": to])
        }
    }
    private func promptNewFolder() {
        if let nm = prompt("New Folder", "Folder name", "") {
            let to = dir == "." ? nm : "\(dir)/\(nm)"
            mutate("fs.mkdir", ["spaceId": spaceId, "path": to])
        }
    }

    private func mutate(_ method: String, _ params: [String: Any]) {
        Task {
            _ = try? await model.client.callRaw(method, params: params)
            await MainActor.run { load(dir) }
        }
    }

    private func prompt(_ title: String, _ info: String, _ initial: String) -> String? {
        let a = NSAlert(); a.messageText = title; a.informativeText = info
        a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
        let tf = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24)); tf.stringValue = initial
        a.accessoryView = tf
        guard a.runModal() == .alertFirstButtonReturn else { return nil }
        let v = tf.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return v.isEmpty ? nil : v
    }

    private func iconFor(_ name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "swift", "ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cpp", "h", "mm", "java", "rb": return "chevron.left.forwardslash.chevron.right"
        case "png", "jpg", "jpeg", "gif", "svg", "webp", "heic": return "photo"
        case "md", "txt", "rtf": return "doc.text"
        case "json", "yaml", "yml", "toml", "xml": return "curlybraces"
        case "mp4", "mov", "webm", "mp3", "wav": return "play.rectangle"
        case "pdf": return "doc.richtext"
        case "zip", "tar", "gz": return "archivebox"
        default: return "doc"
        }
    }
}
