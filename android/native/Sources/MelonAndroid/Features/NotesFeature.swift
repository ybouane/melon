import Foundation
import MelonKit

/// The Swift side of notes: its topics and actions, over the same `NotesStore` and `NoteEditorSession` the iPhone uses.

private struct NoteRowState: Encodable {
    var id: String
    var title: String
    /// As typed (for Rename).
    var rawTitle: String
    var icon: String?
    var isFolder: Bool
    var parentId: String?
    var depth: Int
    /// A search result's matching line, or its folders.
    var subtitle: String?
    var deleteWarning: String

    init(_ n: NoteNode, depth: Int = 0, subtitle: String? = nil) {
        id = n.id
        title = n.shownTitle
        rawTitle = n.title
        icon = n.icon
        isFolder = n.isFolder
        parentId = n.parentId
        self.depth = depth
        self.subtitle = subtitle
        deleteWarning = n.deleteWarning
    }
}

private struct NotesState: Encodable {
    var available: Bool
    /// The whole tree in the order shown; a folder's rows follow it.
    var rows: [NoteRowState]
    var results: [NoteRowState]
    var footnote: String?
    var footnoteSymbol: String
}

private struct NoteState: Encodable {
    var exists: Bool
    var title: String
    var icon: String?
    var parentId: String?
    /// The note a desktop Notes tab shows is here.
    var accentHex: String?
}

/// One open editor page.
private final class NoteEditorScreen {
    let session: NoteEditorSession
    init(_ session: NoteEditorSession) { self.session = session }
}

enum NotesFeature {
    private static var editors: [String: NoteEditorScreen] = [:]

    private struct Id: Decodable { var id: String }

    private static var model: AppModel { AppHost.model }
    private static var store: NotesStore { AppHost.model.notes }

    private static func flatten(_ items: [NoteTreeItem], depth: Int, into out: inout [NoteRowState]) {
        for item in items {
            out.append(NoteRowState(item.node, depth: depth))
            if let children = item.children { flatten(children, depth: depth + 1, into: &out) }
        }
    }

    private static func state(spaceId: String, query: String) -> NotesState {
        var rows: [NoteRowState] = []
        flatten(store.tree(spaceId: spaceId), depth: 0, into: &rows)
        let results = query.isEmpty ? [] : store.search(spaceId: spaceId, query: query).map {
            NoteRowState($0, subtitle: store.snippet(noteId: $0.id, query: query) ?? store.folderPath(of: $0))
        }
        return NotesState(available: model.spaceHasNotes(spaceId), rows: rows, results: results,
                          footnote: store.status.footnote, footnoteSymbol: store.status.footnoteSymbol)
    }

    private static func accentHex(_ spaceId: String) -> String? { model.theme(for: spaceId).accentHex }

    static func register() {
        // The demo's notes and the picker read the emoji list from the app's assets.
        EmojiCatalog.data = { Bridge.sync("notes.emojiData") }
        registerTree()
        registerEditor()
        registerEmoji()
    }

    private static func registerTree() {
        struct Space: Decodable { var spaceId: String; var query: String? }
        struct Create: Decodable { var spaceId: String; var parentId: String? }
        struct Created: Encodable { var id: String; var title: String }
        struct Rename: Decodable { var id: String; var title: String }
        struct Icon: Decodable { var id: String; var icon: String? }
        struct Move: Decodable { var id: String; var parentId: String? }
        struct Visible: Decodable { var on: Bool }
        struct Note: Decodable { var spaceId: String; var id: String }
        struct Export: Decodable { var id: String; var title: String }
        struct Target: Encodable { var id: String; var title: String; var icon: String?; var depth: Int; var current: Bool }
        struct Targets: Encodable { var title: String; var top: Bool; var rows: [Target] }
        struct Initial: Encodable { var id: String? }
        struct Tab: Decodable { var tabId: String }

        Bridge.topic("notes") { (p: Space) in state(spaceId: p.spaceId, query: p.query ?? "") }
        Bridge.topic("notes.note") { (p: Note) -> NoteState in
            let n = store.node(id: p.id)
            return NoteState(exists: n != nil, title: n?.title ?? "", icon: n?.icon, parentId: n?.parentId, accentHex: accentHex(p.spaceId))
        }
        /// The note a desktop Notes tab shows, to open on top of the list.
        Bridge.query("notes.initial") { (p: Tab) in Initial(id: model.directory.tab(id: p.tabId)?.toolParam("note")) }
        Bridge.action("notes.visible") { (p: Visible) in
            store.setVisible(p.on)
            if p.on { await store.refresh() }
        }
        Bridge.query("notes.create") { (p: Create) -> Created in
            let n = store.createNote(spaceId: p.spaceId, parentId: p.parentId)
            return Created(id: n.id, title: n.title)
        }
        Bridge.query("notes.createFolder") { (p: Create) -> Created in
            let f = store.createFolder(spaceId: p.spaceId, parentId: p.parentId)
            return Created(id: f.id, title: f.title)
        }
        Bridge.action("notes.rename") { (p: Rename) in
            let t = p.title.trimmingCharacters(in: .whitespacesAndNewlines)
            if let node = store.node(id: p.id), node.title != t { store.rename(id: p.id, title: t) }
        }
        Bridge.action("notes.setIcon") { (p: Icon) in store.setIcon(id: p.id, icon: p.icon) }
        Bridge.action("notes.move") { (p: Move) in store.move(id: p.id, parentId: p.parentId) }
        Bridge.action("notes.delete") { (p: Id) in store.delete(id: p.id) }
        Bridge.query("notes.moveTargets") { (p: Id) -> Targets in
            guard let node = store.node(id: p.id) else { return Targets(title: "", top: false, rows: []) }
            return Targets(title: L("Move “{shownTitle}”", ["shownTitle": node.shownTitle]), top: node.parentId == nil,
                           rows: store.moveRows(for: node, spaceId: node.spaceId).map {
                               Target(id: $0.node.id, title: $0.node.shownTitle, icon: $0.node.icon, depth: $0.depth, current: node.parentId == $0.node.id)
                           })
        }
        Bridge.query("notes.markdown") { (p: Export) -> String in
            guard let node = store.node(id: p.id) else { return "" }
            return store.markdownExport(node, title: p.title)
        }
    }

    private static func registerEditor() {
        struct Open: Decodable { var key: String; var noteId: String; var spaceId: String; var dark: Bool }
        struct Key: Decodable { var key: String }
        struct Message: Decodable { var key: String; var message: String }
        struct Theme: Decodable { var key: String; var dark: Bool }
        struct Script: Encodable { var key: String; var js: String }
        struct Link: Encodable { var key: String }

        Bridge.action("notes.editor.open") { (p: Open) in
            editors[p.key]?.session.stop()
            let session = NoteEditorSession(noteId: p.noteId, store: store, seed: DemoNotes.seed(for: p.noteId, isDemo: model.isDemo),
                                            theme: p.dark ? "dark" : "light", accent: accentHex(p.spaceId))
            session.openLink = { url in model.newTab(url: url, in: p.spaceId) }
            session.allowsStandInWrites = model.isDemo
            session.run = { js in Bridge.host("notes.editor.script", Script(key: p.key, js: js)) }
            editors[p.key] = NoteEditorScreen(session)
            // The page is loaded once the session is listening.
            Bridge.host("notes.editor.load", Link(key: p.key))
        }
        Bridge.action("notes.editor.message") { (p: Message) in
            guard let session = editors[p.key]?.session,
                  let m = try? JSONSerialization.jsonObject(with: Data(p.message.utf8)) as? [String: Any] else { return }
            session.receive(m)
        }
        Bridge.action("notes.editor.loading") { (p: Key) in editors[p.key]?.session.pageWillLoad() }
        Bridge.action("notes.editor.theme") { (p: Theme) in
            if editors[p.key]?.session.setTheme(p.dark ? "dark" : "light") == true { Bridge.host("notes.editor.load", Link(key: p.key)) }
        }
        Bridge.action("notes.editor.close") { (p: Key) in editors.removeValue(forKey: p.key)?.session.stop() }
    }

    private static func registerEmoji() {
        struct Group: Encodable { var name: String; var symbol: String; var emoji: [[String]] }
        struct Catalog: Encodable { var groups: [Group]; var recent: [String] }
        struct Query: Decodable { var query: String }
        struct Pick: Decodable { var emoji: String }
        struct Typed: Encodable { var icon: String? }

        Bridge.query("notes.emoji") { () -> Catalog in
            Catalog(groups: EmojiCatalog.groups.map { g in Group(name: g.name, symbol: g.symbol, emoji: g.emoji.map { [$0.e, $0.name] }) },
                    recent: EmojiCatalog.recent)
        }
        Bridge.query("notes.emojiSearch") { (p: Query) -> [String] in EmojiCatalog.search(p.query) }
        Bridge.action("notes.emojiPicked") { (p: Pick) in EmojiCatalog.remember(p.emoji) }
        /// An emoji typed from the keyboard's emoji page picks it.
        Bridge.query("notes.typedIcon") { (p: Query) -> Typed in
            guard !p.query.contains(where: \.isLetter), let last = p.query.last else { return Typed() }
            return Typed(icon: NotesIds.validIcon(String(last)))
        }
    }
}
