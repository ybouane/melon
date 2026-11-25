import SwiftUI
import WebKit
import MelonKit

/// The bundled notes editor page (docs/NOTES.md §7.2, built from apps/browser-chrome's `notes-editor` entry and copied
/// here by `ios/tooling/copy-notes-editor.sh`), bridged to the note's op bytes in the NotesStore.
///
/// page → app (`window.webkit.messageHandlers.notes.postMessage`): `{type:"ready"}`, `{type:"update", noteId, update}`,
/// `{type:"markdown", noteId, markdown}`, `{type:"snapshot", noteId, state}`, `{type:"openLink", url}`.
/// app → page: `melonNotes.load({noteId, updates, seed?, editable, theme, accent?})`, `melonNotes.remote([b64…])`,
/// `melonNotes.snapshot()`.
@MainActor
final class NoteEditorBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let noteId: String
    let store: NotesStore
    /// Markdown for an empty document (the demo's notes; an import).
    let seed: String?
    var theme: String
    var accent: String?
    var openLink: (URL) -> Void = { _ in }
    /// The stand-in page (ios/MelonMobile/Notes/Editor before the real editor is copied in) sends no Yjs: what it
    /// writes is kept only where nothing syncs (the demo launch), never stored or pushed otherwise.
    var allowsStandInWrites = false
    private var isStandIn = false
    private var writes: Bool { !isStandIn || allowsStandInWrites }

    private(set) var webView: WKWebView!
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
        super.init()
        let config = WKWebViewConfiguration()
        // Weakly held: WKUserContentController retains its handlers.
        config.userContentController.add(WeakMessageHandler(self), name: "notes")
        config.websiteDataStore = .nonPersistent()
        let wv = WKWebView(frame: .zero, configuration: config)
        wv.navigationDelegate = self
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
        wv.scrollView.keyboardDismissMode = .interactive
        #if DEBUG
        wv.isInspectable = true
        #endif
        webView = wv
        loadPage()
        remoteTask = Task { [weak self, store, noteId] in
            for await u in store.remoteUpdates(noteId: noteId) {
                self?.applyRemote(u)
            }
        }
    }

    func stop() {
        remoteTask?.cancel()
        remoteTask = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "notes")
    }

    /// The editor's folder in the app bundle (`Notes/Editor`, copied as a folder).
    static var pageURL: URL? {
        for sub in ["Editor", "Notes/Editor", "NotesEditor"] {
            if let u = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: sub) { return u }
        }
        return nil
    }

    private func loadPage() {
        isLoaded = false
        guard let url = Self.pageURL else {
            webView.loadHTMLString("<p style='font:17px -apple-system;color:gray;padding:24px'>The notes editor isn't in this build. Run ios/tooling/copy-notes-editor.sh.</p>", baseURL: nil)
            return
        }
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    /// The appearance changed: the page takes its theme at load, so load it again.
    func setTheme(_ t: String) {
        guard t != theme else { return }
        theme = t
        loadPage()
    }

    // MARK: page → app

    nonisolated func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        MainActor.assumeIsolated { self.receive(body) }
    }

    private func receive(_ body: Any) {
        guard let m = body as? [String: Any], let type = m["type"] as? String else { return }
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
        webView.evaluateJavaScript(js) { _, _ in }
    }

    // MARK: Navigation: the page stays put; links open as tabs.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.isFileURL || url.scheme == "about" { return .allow }
        if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { openLink(url) }
        return .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loadPage() }
}

/// Breaks the WKUserContentController → handler retain cycle.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { target = t }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(ucc, didReceive: message)
    }
}

/// The page in SwiftUI.
struct NoteEditorView: UIViewRepresentable {
    let bridge: NoteEditorBridge

    func makeUIView(context: Context) -> WKWebView { bridge.webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
