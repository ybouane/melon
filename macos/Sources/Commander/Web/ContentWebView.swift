import AppKit
import WebKit

/// Dev-host content surface: a WKWebView that loads the web apps (PLAN.md §18.2 dev host). In
/// production this is replaced by EngineContentView (Chromium). A custom URL scheme bridges the
/// view to the Core in the engine build; here the page connects to the Core over WebSocket
/// directly.
final class DevWebContentView: NSObject, WebContentHosting, WKNavigationDelegate {
    private let webView: WKWebView

    override init() {
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
    }

    var view: NSView { webView }

    func load(_ url: URL) {
        if url.isFileURL {
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            webView.load(URLRequest(url: url))
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        NSLog("[Commander] content load failed: \(error.localizedDescription)")
    }
}
