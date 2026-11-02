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
    private var dim: WindowScrim?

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
        dim = WindowScrim.show(over: parent, alpha: 0.30, animated: false) { [weak self] in self?.dismiss() }
        parent.addChildWindow(p, ordered: .above)
        p.makeKeyAndOrderFront(nil)
        panel = p
    }

    func dismiss() {
        dim?.remove(animated: false); dim = nil
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil
    }
    func windowDidResignKey(_ notification: Notification) { dismiss() }
}

private final class FilePickerPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct PickerHover: ViewModifier {
    @State private var hover = false
    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(hover ? Theme.elevatedHover : .clear))
            .onHover { hover = $0 }
    }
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
    @State private var hovered: String?
    /// Matches from the whole project, shown after the ones in this folder (search.files).
    @State private var projectHits: [FsEntry] = []
    @State private var searchTask: Task<Void, Never>?
    @FocusState private var searchFocused: Bool
    @FocusState private var renameFocused: Bool

    private var shown: [FsEntry] {
        let f = filter.trimmingCharacters(in: .whitespaces).lowercased()
        guard !f.isEmpty else { return entries }
        let here = entries.filter { $0.name.lowercased().contains(f) }
        let seen = Set(here.map(\.path))
        return here + projectHits.filter { !seen.contains($0.path) }
    }
    private var crumbs: [String] { dir == "." ? [] : dir.split(separator: "/").map(String.init) }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .top) {
                // The dim is drawn by the window underneath (WindowScrim), so it keeps the window's round corners.
                Color.clear.ignoresSafeArea().contentShape(Rectangle()).onTapGesture(perform: onClose)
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
            list
            footer
        }
        .background(Theme.raised)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.raisedBorder, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.42), radius: 32, y: 14)
    }

    // MARK: Header (search first, as it's what you came for; the location sits under it)

    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.textMuted)
                filterField
                if !filter.isEmpty {
                    Button { filter = "" } label: {
                        Image(systemName: "xmark.circle.fill").font(.system(size: 13)).foregroundStyle(Theme.textFaint).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("Clear search").accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            Rectangle().fill(Theme.separator).frame(height: 0.5)
            HStack(spacing: 3) {
                crumb("Project", path: ".", current: crumbs.isEmpty)
                ForEach(Array(crumbs.enumerated()), id: \.offset) { i, c in
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.textFaint)
                    crumb(c, path: crumbs.prefix(i + 1).joined(separator: "/"), current: i == crumbs.count - 1)
                }
                Spacer(minLength: 8)
                iconButton("folder.badge.plus", "New Folder") { promptNewFolder() }
                iconButton("arrow.up.left.and.arrow.down.right", "Open in a Files tab") {
                    browser.newToolTab("files", params: dir == "." ? [:] : ["dir": dir]); onClose()
                }
            }
            .padding(.horizontal, 10).frame(height: 34)
            Rectangle().fill(Theme.separator).frame(height: 0.5)
        }
    }

    private func crumb(_ title: String, path: String, current: Bool) -> some View {
        Button { load(path) } label: {
            Text(title).font(.system(size: 12, weight: current ? .medium : .regular))
                .foregroundStyle(current ? Theme.text : Theme.textMuted).lineLimit(1)
                .padding(.horizontal, 6).frame(height: 24)
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.clear))
        }.buttonStyle(.plain)
    }

    private var filterField: some View {
        let tf = TextField("Find a file", text: $filter)
            .textFieldStyle(.plain).font(.system(size: 16)).foregroundStyle(Theme.text)
            .focused($searchFocused)
            .onChange(of: filter) { _ in sel = 0; searchProject() }
            .onSubmit { activateSelected() }
        if #available(macOS 14, *) {
            return AnyView(tf
                // ↑/↓ move the selection; ⏎ opens/enters (onSubmit). The arrow keys must NOT steal
                // left/right — those move the text cursor in the search field.
                .onKeyPress(.downArrow) { sel = min(sel + 1, max(0, shown.count - 1)); return .handled }
                .onKeyPress(.upArrow) { sel = max(sel - 1, 0); return .handled }
                // ⌫ on an empty search goes up a folder, the way a Finder column would.
                .onKeyPress(.delete) {
                    guard filter.isEmpty, !crumbs.isEmpty else { return .ignored }
                    load(crumbs.dropLast().joined(separator: "/").isEmpty ? "." : crumbs.dropLast().joined(separator: "/"))
                    return .handled
                })
        }
        return AnyView(tf)
    }

    // MARK: List

    private var list: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if loading {
                        ForEach(0..<6, id: \.self) { i in
                            HStack(spacing: 11) {
                                RoundedRectangle(cornerRadius: 4).fill(Theme.elevated).frame(width: 16, height: 16)
                                RoundedRectangle(cornerRadius: 3).fill(Theme.elevated).frame(width: CGFloat(120 + (i * 53) % 150), height: 10)
                                Spacer()
                            }.padding(.horizontal, 10).frame(height: 34)
                        }
                    } else if shown.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: filter.isEmpty ? "folder" : "magnifyingglass").font(.system(size: 20)).foregroundStyle(Theme.textFaint)
                            Text(filter.isEmpty ? "This folder is empty" : "No files match “\(filter)”")
                                .font(.system(size: 13)).foregroundStyle(Theme.textMuted)
                        }
                        .frame(maxWidth: .infinity).padding(.vertical, 56)
                    }
                    ForEach(Array(shown.enumerated()), id: \.element.id) { idx, e in
                        row(e, idx: idx).id(e.id)
                    }
                }.padding(6)
            }
            .frame(height: 340)
            .onChange(of: sel) { s in
                if s >= 0, s < shown.count { Motion.with(.linear(duration: 0.08)) { proxy.scrollTo(shown[s].id, anchor: .center) } }
            }
        }
    }

    @ViewBuilder private func row(_ e: FsEntry, idx: Int) -> some View {
        let highlighted = idx == min(sel, max(0, shown.count - 1))
        let parent = (e.path as NSString).deletingLastPathComponent
        HStack(spacing: 11) {
            Image(systemName: e.isDir ? "folder.fill" : iconFor(e.name))
                .font(.system(size: 13)).foregroundStyle(highlighted ? .white : (e.isDir ? Theme.accent(Theme.look.accentHex) : Theme.textMuted))
                .frame(width: 18)
            if renaming == e.path {
                TextField("", text: $renameText).textFieldStyle(.plain).font(.system(size: 13))
                    .focused($renameFocused).onSubmit { commitRename(e) }
                    .onExitCommand { renaming = nil }
            } else {
                Text(e.name).font(.system(size: 13)).foregroundStyle(highlighted ? .white : Theme.text).lineLimit(1)
                // A project-wide match needs its folder to tell two index.ts files apart.
                if !filter.isEmpty, !parent.isEmpty, parent != dir, parent != "." {
                    Text(parent).font(.system(size: 12)).foregroundStyle(highlighted ? Color.white.opacity(0.75) : Theme.textFaint)
                        .lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: 8)
            if e.isDir { Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(highlighted ? Color.white.opacity(0.8) : Theme.textFaint) }
        }
        .padding(.horizontal, 10).frame(height: 34)
        .background(highlighted ? Theme.selectionFill(Theme.look.accentHex) : (hovered == e.id ? Theme.elevatedHover : .clear),
                    in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .contentShape(Rectangle())
        .onHover { hovered = $0 ? e.id : (hovered == e.id ? nil : hovered) }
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
            hint("arrow.up.arrow.down", "Navigate"); hint("return", "Open")
            if !crumbs.isEmpty && filter.isEmpty { hint("delete.left", "Up a folder") }
            Spacer()
            if !remoteBadge.isEmpty {
                HStack(spacing: 4) { Image(systemName: "network"); Text(remoteBadge) }
            }
        }
        .font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        .padding(.horizontal, 14).frame(height: 30)
        .overlay(alignment: .top) { Rectangle().fill(Theme.separator).frame(height: 0.5) }
    }
    private var remoteBadge: String {
        if let s = model.spaces.first(where: { $0.id == spaceId }), let ssh = s.folder?.ssh { return ssh }
        return ""
    }
    private func hint(_ symbol: String, _ label: String) -> some View {
        HStack(spacing: 5) { Image(systemName: symbol).font(.system(size: 9, weight: .semibold)); Text(label) }
    }

    private func iconButton(_ name: String, _ help: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: name).font(.system(size: 12.5)).frame(width: 28, height: 26)
                .foregroundStyle(Theme.textMuted).contentShape(Rectangle())
                .modifier(PickerHover())
        }.buttonStyle(.plain).help(help).accessibilityLabel(help)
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

    private func searchProject() {
        searchTask?.cancel()
        let q = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { projectHits = []; return }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 140_000_000)   // debounce keystrokes
            guard !Task.isCancelled else { return }
            let paths = (await model.client.tryCall("search.files", params: ["spaceId": spaceId, "query": q, "limit": 30], as: [String].self)) ?? []
            guard !Task.isCancelled else { return }
            await MainActor.run {
                projectHits = paths.map { FsEntry(path: $0, name: ($0 as NSString).lastPathComponent, kind: "file") }
            }
        }
    }

    private func load(_ d: String) {
        loading = true; dir = d; entries = []   // clear so the spinner shows (esp. for slow remote loads)
        Task {
            let list = (await model.client.tryCall("fs.tree", params: ["spaceId": spaceId, "dir": d], as: [FsEntry].self)) ?? []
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
            _ = await model.client.tryRaw(method, params: params)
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
