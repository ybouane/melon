import SwiftUI
import MelonKit

/// One note as a page (docs/NOTES.md §7.3): a large icon and the editable title above the editor page.
struct NoteScreen: View {
    let noteId: String
    let spaceId: String
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var bridge: NoteEditorBridge?
    @State private var title = ""
    @State private var pickingIcon = false
    @State private var moving = false
    @State private var confirmingDelete = false
    @Environment(\.dismiss) private var dismiss
    @State private var renameTask: Task<Void, Never>?
    @FocusState private var titleFocused: Bool
    @ScaledMetric(relativeTo: .largeTitle) private var iconSize: CGFloat = 44
    @ScaledMetric(relativeTo: .headline) private var compactIconSize: CGFloat = 22
    /// Scrolled into the note: the header is one line.
    private var compact: Bool { (bridge?.scrolled ?? false) && !titleFocused }

    private var node: NoteNode? { model.notes.node(id: noteId) }

    var body: some View {
        Group {
            if let node {
                VStack(spacing: 0) {
                    header(node)
                    if let bridge {
                        NoteEditorView(bridge: bridge)
                            // Under the keyboard too: the editor keeps its height, and the web view adds the room to
                            // scroll its end up above the keys.
                            .ignoresSafeArea(.all, edges: .bottom)
                            .accessibilityLabel(L("Note text"))
                    } else {
                        Spacer()
                    }
                }
            } else {
                StateView(symbol: "note.text", title: L("Note Deleted"), message: L("This note was deleted on another device."))
            }
        }
        .background(Color(uiColor: .systemBackground))
        // The page header shows the title (and edits it); the bar stays clear.
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let node {
                ToolbarItem(placement: .topBarTrailing) { moreMenu(node) }
            }
        }
        .sheet(isPresented: $moving) {
            if let node { NoteMoveSheet(node: node, spaceId: spaceId) { model.notes.move(id: node.id, parentId: $0) } }
        }
        .confirmationDialog(L("Delete “{value}”?", ["value": node?.shownTitle ?? ""]), isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button(L("Delete Note"), role: .destructive) {
                model.notes.delete(id: noteId)
                dismiss()
            }
            Button(L("Cancel"), role: .cancel) {}
        } message: {
            Text(L("It's deleted on every device."))
        }
        .sheet(isPresented: $pickingIcon) {
            NoteIconPicker(current: node?.icon, isFolder: false) { model.notes.setIcon(id: noteId, icon: $0) }
        }
        .onAppear {
            title = node?.title ?? ""
            if bridge == nil {
                let session = NoteEditorSession(noteId: noteId, store: model.notes, seed: DemoNotes.seed(for: noteId, isDemo: model.isDemo),
                                                theme: colorScheme == .dark ? "dark" : "light", accent: model.theme(for: spaceId).accentHex)
                session.openLink = { [weak model] url in model?.newTab(url: url, in: spaceId) }
                session.allowsStandInWrites = model.isDemo
                bridge = NoteEditorBridge(session: session)
            }
            // A new note starts with its title.
            if node?.title.isEmpty == true { titleFocused = true }
        }
        .onDisappear { commitTitle() }
        .onChange(of: colorScheme) { _, s in bridge?.setTheme(s == .dark ? "dark" : "light") }
        .onChange(of: node?.title) { _, t in if !titleFocused, let t { title = t } }
        .onDisappear { bridge?.stop() }
    }

    /// The note's ⋯ menu: what the list's long-press menu offers, plus copy and share of its Markdown.
    private func moreMenu(_ node: NoteNode) -> some View {
        Menu {
            Section {
                Button(L("Change Icon"), systemImage: "face.smiling") { pickingIcon = true }
                Button(L(L("Move…")), systemImage: "folder") { commitTitle(); moving = true }
            }
            Section {
                Button(L("Copy as Markdown"), systemImage: "doc.on.doc") { UIPasteboard.general.string = model.notes.markdownExport(node, title: title) }
                ShareLink(item: model.notes.markdownExport(node, title: title), subject: Text(node.shownTitle)) {
                    Label(L(L("Share…")), systemImage: "square.and.arrow.up")
                }
            }
            Section {
                Button(L("Delete"), systemImage: "trash", role: .destructive) { confirmingDelete = true }
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .accessibilityLabel(L("More"))
    }

    private func header(_ node: NoteNode) -> some View {
        // One layout or the other around the same views, so the title field stays the same field.
        let layout = compact ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
        let size = compact ? compactIconSize : iconSize
        return layout {
            Button { pickingIcon = true } label: {
                Group {
                    if let icon = node.icon {
                        Text(icon).font(.system(size: size))
                    } else {
                        Image(systemName: "doc.text")
                            .font(.system(size: size * 0.8, weight: .light))
                            .foregroundStyle(model.theme(for: spaceId).accent)
                    }
                }
                .frame(minWidth: size + 8, minHeight: size + 8, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(node.icon.map { L("Icon {value}", ["value": $0]) } ?? L("Default icon"))
            .accessibilityHint(L("Changes the note's icon"))

            TextField(L("Untitled"), text: $title, axis: .vertical)
                .font(compact ? .headline : .largeTitle.bold())
                .focused($titleFocused)
                .submitLabel(.done)
                .lineLimit(compact ? 1...1 : 1...4)
                .onChange(of: title) { _, t in
                    // A newline from the keyboard's return ends editing (the title is one line).
                    if t.contains("\n") { title = t.replacingOccurrences(of: "\n", with: ""); titleFocused = false; commitTitle(); return }
                    renameTask?.cancel()
                    renameTask = Task {
                        try? await Task.sleep(for: .milliseconds(600))
                        guard !Task.isCancelled else { return }
                        commitTitle()
                    }
                }
                .onSubmit { commitTitle() }
                .accessibilityLabel(L("Title"))
        }
        .padding(.horizontal, 20)
        .padding(.top, compact ? 0 : 8)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.snappy(duration: 0.22), value: compact)
    }

    private func commitTitle() {
        renameTask?.cancel()
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let node, node.title != t { model.notes.rename(id: node.id, title: t) }
    }
}
