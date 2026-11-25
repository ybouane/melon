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
    @State private var renameTask: Task<Void, Never>?
    @FocusState private var titleFocused: Bool
    @ScaledMetric(relativeTo: .largeTitle) private var iconSize: CGFloat = 44

    private var node: NoteNode? { model.notes.node(id: noteId) }

    var body: some View {
        Group {
            if let node {
                VStack(spacing: 0) {
                    header(node)
                    if let bridge {
                        NoteEditorView(bridge: bridge)
                            .ignoresSafeArea(.container, edges: .bottom)
                            .accessibilityLabel("Note text")
                    } else {
                        Spacer()
                    }
                }
            } else {
                StateView(symbol: "note.text", title: "Note Deleted", message: "This note was deleted on another device.")
            }
        }
        .background(Color(uiColor: .systemBackground))
        // The page header shows the title (and edits it); the bar stays clear.
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $pickingIcon) {
            NoteIconPicker(current: node?.icon, isFolder: false) { model.notes.setIcon(id: noteId, icon: $0) }
        }
        .onAppear {
            title = node?.title ?? ""
            if bridge == nil {
                let b = NoteEditorBridge(noteId: noteId, store: model.notes, seed: DemoNotes.seed(for: noteId, isDemo: model.isDemo),
                                         theme: colorScheme == .dark ? "dark" : "light", accent: model.theme(for: spaceId).accentHex)
                b.openLink = { [weak model] url in model?.newTab(url: url, in: spaceId) }
                b.allowsStandInWrites = model.isDemo
                bridge = b
            }
            // A new note starts with its title.
            if node?.title.isEmpty == true { titleFocused = true }
        }
        .onDisappear { commitTitle() }
        .onChange(of: colorScheme) { _, s in bridge?.setTheme(s == .dark ? "dark" : "light") }
        .onChange(of: node?.title) { _, t in if !titleFocused, let t { title = t } }
        .onDisappear { bridge?.stop() }
    }

    private func header(_ node: NoteNode) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { pickingIcon = true } label: {
                Group {
                    if let icon = node.icon {
                        Text(icon).font(.system(size: iconSize))
                    } else {
                        Image(systemName: "doc.text")
                            .font(.system(size: iconSize * 0.8, weight: .light))
                            .foregroundStyle(model.theme(for: spaceId).accent)
                    }
                }
                .frame(minWidth: iconSize + 8, minHeight: iconSize + 8, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(node.icon.map { "Icon \($0)" } ?? "Default icon")
            .accessibilityHint("Changes the note's icon")

            TextField("Untitled", text: $title, axis: .vertical)
                .font(.largeTitle.bold())
                .focused($titleFocused)
                .submitLabel(.done)
                .lineLimit(1...4)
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
                .accessibilityLabel("Title")
        }
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func commitTitle() {
        renameTask?.cancel()
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let node, node.title != t { model.notes.rename(id: node.id, title: t) }
    }
}
