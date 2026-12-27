import SwiftUI
import WebKit
import MelonKit

/// The notes editor page in a web view, bridged to a `NoteEditorSession`.
@MainActor @Observable
final class NoteEditorBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let session: NoteEditorSession

    @ObservationIgnored private(set) var webView: WKWebView!
    /// The reader has scrolled into the note: the screen's header makes itself small.
    private(set) var scrolled = false
    @ObservationIgnored private var scrolling: NSKeyValueObservation?

    init(session: NoteEditorSession) {
        self.session = session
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
        scrolling = wv.scrollView.observe(\.contentOffset) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.didScroll(view) }
        }
        session.run = { [weak wv] js in wv?.evaluateJavaScript(js) { _, _ in } }
        loadPage()
    }

    /// Only a note with more below than the large header takes up is collapsed: a shorter one would have nothing left
    /// to scroll once the editor grew, spring back to the top, and flip the header back and forth.
    private func didScroll(_ view: UIScrollView) {
        let offset = view.contentOffset.y + view.adjustedContentInset.top
        let range = view.contentSize.height + view.adjustedContentInset.top + view.adjustedContentInset.bottom - view.bounds.height
        if !scrolled, offset > 32, range > 160 {
            scrolled = true
        } else if scrolled, offset <= 1 {
            scrolled = false
        }
    }

    func stop() {
        session.stop()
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
        session.pageWillLoad()
        guard let url = Self.pageURL else {
            webView.loadHTMLString("<p style='font:17px -apple-system;color:gray;padding:24px'>The notes editor isn't in this build. Run ios/tooling/copy-notes-editor.sh.</p>", baseURL: nil)
            return
        }
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    func setTheme(_ t: String) {
        if session.setTheme(t) { loadPage() }
    }

    nonisolated func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        MainActor.assumeIsolated { if let m = body as? [String: Any] { session.receive(m) } }
    }

    // MARK: Navigation: the page stays put; links open as tabs.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.isFileURL || url.scheme == "about" { return .allow }
        if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { session.openLink(url) }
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
