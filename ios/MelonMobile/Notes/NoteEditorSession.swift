import Foundation
import MelonKit

/// The bundled notes editor page (docs/NOTES.md §7.2, built from apps/browser-chrome's `notes-editor` entry and copied
/// to `Editor/` by `ios/tooling/copy-notes-editor.sh`) and the note's op bytes in the NotesStore: what each says to the
/// other. The web view that shows the page is each platform's own.
///
/// page → app (`window.webkit.messageHandlers.notes.postMessage`): `{type:"ready"}`, `{type:"update", noteId, update}`,
/// `{type:"markdown", noteId, markdown}`, `{type:"snapshot", noteId, state}`, `{type:"openLink", url}`.
/// app → page: `melonNotes.load({noteId, updates, seed?, editable, theme, accent?})`, `melonNotes.remote([b64…])`,
/// `melonNotes.snapshot()`.
@MainActor
final class NoteEditorSession {
    let noteId: String
    let store: NotesStore
    /// Markdown for an empty document (the demo's notes; an import).
    let seed: String?
    private(set) var theme: String
    var accent: String?
    var openLink: (URL) -> Void = { _ in }
    /// Run a script in the page.
    var run: (String) -> Void = { _ in }
    /// The stand-in page (ios/MelonMobile/Notes/Editor before the real editor is copied in) sends no Yjs: what it
    /// writes is kept only where nothing syncs (the demo launch), never stored or pushed otherwise.
    var allowsStandInWrites = false
    private var isStandIn = false
    private var writes: Bool { !isStandIn || allowsStandInWrites }

    /// The page said `ready` and was loaded with the note.
    private(set) var isLoaded = false
    /// The `noteops` the page has applied (what a compaction may tombstone).
    private var given: Set<String> = []
    /// The ops the page had applied when its state was asked for, until the `snapshot` answer comes back.
    private var snapshotCovering: Set<String>?
    private var snapshotAskedAt: Date?
    private var remoteTask: Task<Void, Never>?

    init(noteId: String, store: NotesStore, seed: String?, theme: String, accent: String?) {
        self.noteId = noteId
        self.store = store
        self.seed = seed
        self.theme = theme
        self.accent = accent
        remoteTask = Task { [weak self, store, noteId] in
            for await u in store.remoteUpdates(noteId: noteId) {
                self?.applyRemote(u)
            }
        }
    }

    func stop() {
        remoteTask?.cancel()
        remoteTask = nil
    }

    /// The page is being loaded (again).
    func pageWillLoad() { isLoaded = false }

    /// The appearance changed: true when the page has to be loaded again, as it takes its theme at load.
    func setTheme(_ t: String) -> Bool {
        guard t != theme else { return false }
        theme = t
        return true
    }

    // MARK: page → app

    func receive(_ m: [String: Any]) {
        guard let type = m["type"] as? String else { return }
        // Messages for another note (a stale page) are ignored.
        if let n = m["noteId"] as? String, n != noteId { return }
        switch type {
        case "ready":
            isStandIn = (m["standIn"] as? Bool) == true
            sendLoad()
        case "update":
            guard writes, let u = m["update"] as? String, !u.isEmpty else { return }
            given.formUnion(store.appendLocalUpdate(noteId: noteId, update: u))
            compactIfNeeded()
        case "markdown":
            if let md = m["markdown"] as? String { store.setMarkdown(noteId: noteId, markdown: md) }
        case "snapshot":
            guard writes, let state = m["state"] as? String, let covering = snapshotCovering else { return }
            snapshotCovering = nil
            snapshotAskedAt = nil
            given.formUnion(store.compact(noteId: noteId, state: state, covering: covering))
        case "openLink":
            guard let s = m["url"] as? String, let url = URL(string: s), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
            openLink(url)
        default:
            break
        }
    }

    private func sendLoad() {
        let state = store.editorState(noteId: noteId)
        given = state.opIds
        var payload: [String: Any] = ["noteId": noteId, "updates": state.updates, "editable": true, "theme": theme]
        if state.updates.isEmpty, let seed, !seed.isEmpty { payload["seed"] = seed }
        if let accent { payload["accent"] = accent }
        call("load", payload)
        isLoaded = true
        compactIfNeeded()
    }

    // MARK: app → page

    private func applyRemote(_ u: NoteRemoteUpdate) {
        // Before the page loaded, `load` will carry these from the store.
        guard isLoaded, !u.updates.isEmpty else { return }
        given.formUnion(u.opIds)
        call("remote", u.updates)
        compactIfNeeded()
    }

    /// More than 40 live ops or 200 KB of them: ask the page for its full state (docs/NOTES.md §2 compaction).
    private func compactIfNeeded() {
        guard isLoaded, writes, store.needsCompaction(noteId: noteId) else { return }
        if snapshotCovering != nil, let at = snapshotAskedAt, Date().timeIntervalSince(at) < 15 { return }
        snapshotCovering = given
        snapshotAskedAt = Date()
        call("snapshot", nil)
    }

    private func call(_ fn: String, _ arg: Any?) {
        var js = "window.melonNotes && window.melonNotes.\(fn)("
        if let arg, let d = try? JSONSerialization.data(withJSONObject: arg), let s = String(data: d, encoding: .utf8) { js += s }
        js += ");"
        run(js)
    }
}
