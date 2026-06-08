import AppKit
import WebKit

/// A real browsing surface backed by WKWebView. Used until the Chromium engine framework is built
/// (PLAN.md §18.2 — the host-portable interim). Unlike the old iframe approach this renders real
/// top-level pages (no X-Frame-Options blocking), so the entire Arc chrome — tabs, navigation,
/// favicons, loading state — is exercised against live sites. Swaps for `EngineWebTab` 1:1.
@MainActor
final class WKWebTab: NSObject, WebTabHosting, WKNavigationDelegate, WKUIDelegate {
    private(set) var info: TabInfo
    var onChange: ((TabInfo) -> Void)?

    private let webView: WKWebView
    private var observations: [NSKeyValueObservation] = []

    var view: NSView { webView }

    init(id: UUID, spaceId: String?, kind: TabKind) {
        self.info = TabInfo(id: id, kind: kind, spaceId: spaceId)

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        // A per-Space data store would map to the Space's profile (§1.2); default store for now.
        config.websiteDataStore = .default()
        self.webView = WKWebView(frame: .zero, configuration: config)

        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        webView.setValue(false, forKey: "drawsBackground")
        webView.customUserAgent = Self.userAgent
        wireObservations()
    }

    deinit { observations.forEach { $0.invalidate() } }

    // MARK: - Loading

    func load(_ url: URL) {
        if url.scheme == "melon" { loadStartPage(); return }
        if url.isFileURL {
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            webView.load(URLRequest(url: url))
        }
        info.url = url.absoluteString
        push()
    }

    func loadStartPage() {
        webView.loadHTMLString(StartPage.html, baseURL: nil)
        info.url = ""
        info.title = "New Tab"
        push()
    }

    func goBack()    { webView.goBack() }
    func goForward() { webView.goForward() }
    func reload()    { webView.reload() }
    func stop()      { webView.stopLoading() }

    // MARK: - KVO → chrome state

    private func wireObservations() {
        observations = [
            webView.observe(\.title, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in
                    guard let self else { return }
                    if let t = wv.title, !t.isEmpty { self.info.title = t; self.push() }
                }
            },
            webView.observe(\.url, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in
                    guard let self else { return }
                    if let u = wv.url, u.scheme != nil { self.info.url = u.absoluteString; self.push() }
                }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in self?.info.isLoading = wv.isLoading; self?.push() }
            },
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in self?.info.progress = wv.estimatedProgress; self?.push() }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in self?.info.canGoBack = wv.canGoBack; self?.push() }
            },
            webView.observe(\.canGoForward, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor in self?.info.canGoForward = wv.canGoForward; self?.push() }
            },
        ]
    }

    private func push() { onChange?(info) }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        info.isLoading = false
        info.progress = 1
        push()
        resolveFavicon()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        info.isLoading = false
        push()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        info.isLoading = false
        push()
    }

    /// Open target=_blank / window.open in a new Melon tab instead of a detached WKWebView.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NotificationCenter.default.post(name: .melonOpenInNewTab, object: url)
        }
        return nil
    }

    // MARK: - Favicon

    private func resolveFavicon() {
        let js = """
        (function(){
          var sel = ['link[rel~="icon"]','link[rel="shortcut icon"]','link[rel="apple-touch-icon"]'];
          for (var i=0;i<sel.length;i++){var l=document.querySelector(sel[i]); if(l&&l.href) return l.href;}
          return '';
        })()
        """
        webView.evaluateJavaScript(js) { [weak self] result, _ in
            Task { @MainActor in
                guard let self else { return }
                if let href = result as? String, !href.isEmpty {
                    self.info.faviconURL = href
                } else if let host = self.webView.url?.host {
                    self.info.faviconURL = "https://www.google.com/s2/favicons?sz=64&domain=\(host)"
                }
                self.push()
            }
        }
    }

    static let userAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Melon/0.1 Safari/605.1.15"
}

extension Notification.Name {
    /// Posted when web content asks to open a URL in a new tab (target=_blank / window.open).
    static let melonOpenInNewTab = Notification.Name("melon.openInNewTab")
}
