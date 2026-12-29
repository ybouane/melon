import SwiftUI
import MelonKit

/// A note opened from the list.
struct NoteRoute: Hashable { let id: String }

/// A synced Space's notes full screen (`Route.notes`), with the Spaces button like every mini-app.
struct NotesScreen: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationStack {
            if model.spaceHasNotes(spaceId) {
                NotesHomeView(spaceId: spaceId)
            } else {
                StateView(symbol: "note.text", title: L("Notes Unavailable"), message: L("This Space isn't synced to this phone anymore."),
                          actionTitle: L("Open Spaces")) { model.showDrawer() }
                    .toolbar { SpacesToolbarButton() }
            }
        }
    }
}

/// The Space's notes tree (docs/NOTES.md §7.3): folders with disclosure, swipe to delete, a long-press menu (Rename,
/// Change Icon, Move, Delete), + for a new note or folder, and search over titles and the notes' cached text. Works
/// offline; sync catches up.
struct NotesHomeView: View {
    let spaceId: String
    /// A note to open on top of the list (a desktop Notes tab showing it), once it's known here.
    var initialNote: String? = nil
    @Environment(AppModel.self) private var model
    @State private var openedInitial = false
    @State private var query = ""
    @State private var expanded: Set<String> = []
    @State private var openNote: NoteRoute?
    @State private var renaming: NoteNode?
    @State private var renameText = ""
    @State private var iconFor: NoteNode?
    @State private var moving: NoteNode?
    @State private var deleting: NoteNode?

    private var store: NotesStore { model.notes }

    private func openInitial() {
        guard !openedInitial, let id = initialNote, store.node(id: id) != nil else { return }
        openedInitial = true
        openNote = NoteRoute(id: id)
    }

    var body: some View {
        let tree = store.tree(spaceId: spaceId)
        List {
            if query.isEmpty {
                NoteTreeRows(items: tree, expanded: $expanded, actions: actions)
            } else {
                ForEach(store.search(spaceId: spaceId, query: query)) { n in
                    NoteRow(node: n, isExpanded: false, actions: actions, subtitle: store.snippet(noteId: n.id, query: query) ?? store.folderPath(of: n))
                }
            }
        }
        .listStyle(.insetGrouped)
        // The iPad's panes don't give way to the keyboard: the last rows (a search's too) still scroll above it.
        .contentMargins(.bottom, model.padLayout ? KeyboardWatcher.shared.height : 0, for: .scrollContent)
        .overlay {
            if tree.isEmpty {
                ContentUnavailableView {
                    Label(L("No Notes"), systemImage: "note.text")
                } description: {
                    Text(L("Notes sync to your Macs and phones, end-to-end encrypted."))
                } actions: {
                    Button(L("New Note")) { newNote(in: nil) }.buttonStyle(.borderedProminent)
                }
            } else if !query.isEmpty, store.search(spaceId: spaceId, query: query).isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .safeAreaInset(edge: .bottom) { SyncFootnote(status: store.status) }
        .searchable(text: $query, prompt: L("Search notes"))
        .navigationTitle(L("Notes"))
        .navigationDestination(item: $openNote) { NoteScreen(noteId: $0.id, spaceId: spaceId).id($0.id).spacesButtonBesideBack() }
        // The note the tab shows on the desktop, as soon as the notes have arrived (they may still be syncing).
        .onAppear(perform: openInitial)
        .onChange(of: tree.count) { _, _ in openInitial() }
        .toolbar {
            SpacesToolbarButton()
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(L("New Note"), systemImage: "square.and.pencil") { newNote(in: nil) }
                    Button(L("New Folder"), systemImage: "folder.badge.plus") { newFolder(in: nil) }
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel(L("Add"))
            }
        }
        .alert(renaming?.isFolder == true ? L("Rename Folder") : L("Rename Note"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField(L("Title"), text: $renameText)
            Button(L("Rename")) {
                if let n = renaming { store.rename(id: n.id, title: renameText.trimmingCharacters(in: .whitespacesAndNewlines)) }
                renaming = nil
            }
            Button(L("Cancel"), role: .cancel) { renaming = nil }
        }
        .confirmationDialog(deleteTitle, isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { n in
            Button(n.isFolder ? L("Delete Folder") : L("Delete Note"), role: .destructive) { store.delete(id: n.id); deleting = nil }
            Button(L("Cancel"), role: .cancel) { deleting = nil }
        } message: { n in
            Text(n.deleteWarning)
        }
        .sheet(item: $iconFor) { n in
            NoteIconPicker(current: n.icon, isFolder: n.isFolder) { store.setIcon(id: n.id, icon: $0) }
        }
        .sheet(item: $moving) { n in
            NoteMoveSheet(node: n, spaceId: spaceId) { parent in store.move(id: n.id, parentId: parent) }
        }
        .onAppear {
            store.setVisible(true)
            Task { await store.refresh() }
        }
        .onDisappear { store.setVisible(false) }
    }

    private var deleteTitle: String {
        guard let n = deleting else { return "" }
        return L("Delete “{shownTitle}”?", ["shownTitle": n.shownTitle])
    }

    private var actions: NoteRowActions {
        NoteRowActions(
            open: { n in
                if n.isFolder {
                    if expanded.contains(n.id) { expanded.remove(n.id) } else { expanded.insert(n.id) }
                } else {
                    openNote = NoteRoute(id: n.id)
                }
            },
            rename: { n in renameText = n.title; renaming = n },
            changeIcon: { iconFor = $0 },
            move: { moving = $0 },
            delete: { deleting = $0 },
            newNote: { newNote(in: $0) },
            newFolder: { newFolder(in: $0) }
        )
    }

    private func newNote(in folder: String?) {
        let n = store.createNote(spaceId: spaceId, parentId: folder)
        if let folder { expanded.insert(folder) }
        query = ""
        openNote = NoteRoute(id: n.id)
    }

    private func newFolder(in parent: String?) {
        let f = store.createFolder(spaceId: spaceId, parentId: parent)
        if let parent { expanded.insert(parent) }
        renameText = f.title
        renaming = f
    }
}

/// What a row can ask the list to do.
struct NoteRowActions {
    var open: (NoteNode) -> Void
    var rename: (NoteNode) -> Void
    var changeIcon: (NoteNode) -> Void
    var move: (NoteNode) -> Void
    var delete: (NoteNode) -> Void
    var newNote: (String?) -> Void
    var newFolder: (String?) -> Void
}

/// Rows of one level of the tree; folders disclose their children (recursively).
private struct NoteTreeRows: View {
    let items: [NoteTreeItem]
    @Binding var expanded: Set<String>
    let actions: NoteRowActions

    var body: some View {
        ForEach(items) { item in
            if let children = item.children {
                DisclosureGroup(isExpanded: Binding(get: { expanded.contains(item.id) },
                                                    set: { if $0 { expanded.insert(item.id) } else { expanded.remove(item.id) } })) {
                    if children.isEmpty {
                        Text(L("Empty folder")).font(.subheadline).foregroundStyle(.secondary)
                            .accessibilityLabel(L("Empty folder"))
                    } else {
                        NoteTreeRows(items: children, expanded: $expanded, actions: actions)
                    }
                } label: {
                    NoteRow(node: item.node, isExpanded: expanded.contains(item.id), actions: actions)
                }
            } else {
                NoteRow(node: item.node, isExpanded: false, actions: actions)
            }
        }
    }
}

/// One folder or note: its emoji or the default glyph, and its title.
private struct NoteRow: View {
    let node: NoteNode
    let isExpanded: Bool
    let actions: NoteRowActions
    var subtitle: String? = nil
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { actions.open(node) } label: {
            HStack(spacing: 12) {
                NoteGlyph(node: node, isExpanded: isExpanded, tint: model.theme(for: node.spaceId).accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(node.shownTitle)
                        .foregroundStyle(node.title.isEmpty ? .secondary : .primary)
                        .lineLimit(1)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(node.shownTitle), \(node.isFolder ? "folder" : "note")")
        .accessibilityHint(node.isFolder ? (isExpanded ? L("Collapses the folder") : L("Expands the folder")) : L("Opens the note"))
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button { actions.delete(node) } label: { Label(L("Delete"), systemImage: "trash") }
                .tint(.red)
        }
        .contextMenu {
            if node.isFolder {
                Section {
                    Button(L("New Note Here"), systemImage: "square.and.pencil") { actions.newNote(node.id) }
                    Button(L("New Folder Here"), systemImage: "folder.badge.plus") { actions.newFolder(node.id) }
                }
            }
            Section {
                Button(L("Rename"), systemImage: "pencil") { actions.rename(node) }
                Button(L("Change Icon"), systemImage: "face.smiling") { actions.changeIcon(node) }
                Button(L(L("Move…")), systemImage: "folder") { actions.move(node) }
            }
            Button(L("Delete"), systemImage: "trash", role: .destructive) { actions.delete(node) }
        }
    }
}

/// A node's emoji, or the default folder / page glyph in the Space's accent.
struct NoteGlyph: View {
    let node: NoteNode
    var isExpanded = false
    var tint: Color
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 22

    var body: some View {
        Group {
            if let icon = node.icon {
                Text(icon).font(.system(size: size * 0.9))
            } else {
                Image(systemName: node.isFolder ? (isExpanded ? "folder.fill" : "folder") : "doc.text")
                    .font(.body)
                    .foregroundStyle(tint)
            }
        }
        .frame(width: size + 6, height: size + 6)
        .accessibilityHidden(true)
    }
}

/// Only when it matters: notes waiting for the key, offline, or failing.
private struct SyncFootnote: View {
    let status: NotesSyncStatus
    var body: some View {
        if let text = status.footnote {
            Label(text, systemImage: status.footnoteSymbol)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .glassEffect(.regular, in: .capsule)
                .padding(.bottom, 8)
        }
    }
}
