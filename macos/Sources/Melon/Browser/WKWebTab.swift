import AppKit
import WebKit

/// A real browsing surface backed by WKWebView. Used until the Chromium engine framework is built
///. Unlike the old iframe approach this renders real
/// top-level pages (no X-Frame-Options blocking), so the entire Arc chrome — tabs, navigation,
/// favicons, loading state — is exercised against live sites. Swaps for `EngineWebTab` 1:1.
@MainActor
final class WKWebTab: NSObject, WebTabHosting, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private(set) var info: TabInfo
    var onChange: ((TabInfo) -> Void)?
    var onHover: ((String) -> Void)?
    var onViewChange: (() -> Void)?
    /// The WKWebView fallback has no Chromium host Browser, so Browser-dependent chrome:// pages can't be
    /// hosted in-tab — the caller falls back to the "unavailable" notice.
    func enterChromeWebUI(_ url: URL) -> Bool { false }

    private let webView: WKWebView
    private var observations: [NSKeyValueObservation] = []

    var view: NSView { webView }
    var underlyingWebView: WKWebView? { webView }

    init(id: UUID, spaceId: String?, kind: TabKind, incognito: Bool = false) {
        self.info = TabInfo(id: id, kind: kind, spaceId: spaceId, incognito: incognito)

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.preferences.isElementFullscreenEnabled = true   // HTML5 fullscreen (YouTube etc.)
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        // Incognito → an ephemeral (non-persistent) data store; else the default store (§1.2).
        config.websiteDataStore = incognito ? .nonPersistent() : .default()

        // Hover-link preview bridge (Arc): report the href under the cursor.
        let hoverJS = """
        (function(){
          function send(h){ try{ window.webkit.messageHandlers.melonHover.postMessage(h||''); }catch(e){} }
          document.addEventListener('mouseover', function(e){ var a=e.target.closest && e.target.closest('a[href]'); if(a) send(a.href); }, true);
          document.addEventListener('mouseout', function(e){ if(e.target.closest && e.target.closest('a[href]')) send(''); }, true);
        })();
        """
        config.userContentController.addUserScript(
            WKUserScript(source: hoverJS, injectionTime: .atDocumentEnd, forMainFrameOnly: false))

        // Serve melon:// internal pages (start/history/settings) via WebKit, not the OS.
        config.setURLSchemeHandler(MelonSchemeHandler(), forURLScheme: "melon")

        // Attach the Web Extension controller so content scripts / background / APIs run (15.4+).
        if #available(macOS 15.4, *) {
            config.webExtensionController = WebExtensionsManager.shared.controller
        }

        self.webView = WKWebView(frame: .zero, configuration: config)

        super.init()
        // Weak handler to avoid a retain cycle (ucc → handler → self → webView → config → ucc).
        config.userContentController.add(WeakScriptHandler(self), name: "melonHover")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        webView.setValue(false, forKey: "drawsBackground")
        webView.customUserAgent = Self.userAgent
        wireObservations()
    }

    deinit { observations.forEach { $0.invalidate() } }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "melonHover", let href = message.body as? String { onHover?(href) }
    }

    // MARK: - Loading

    func load(_ url: URL) {
        if url.isFileURL {
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            webView.load(URLRequest(url: url))   // http(s) + melon:// (served by the scheme handler)
        }
        info.url = url.absoluteString
        push()
    }

    func loadHTML(_ html: String, baseURL: URL?) {
        webView.loadHTMLString(html, baseURL: baseURL)
    }

    func loadStartPage() {
        webView.load(URLRequest(url: BrowserModel.startPage))
        info.title = L10n.t("New Tab")
        push()
    }

    func goBack()    { webView.goBack() }
    func goForward() { webView.goForward() }
    func reload()    { webView.reload() }
    func reloadBypassingCache() { webView.reloadFromOrigin() }
    func stop()      { webView.stopLoading() }

    func historyEntries() -> [HistoryNavEntry] {
        let list = webView.backForwardList
        var out: [HistoryNavEntry] = []
        for (i, item) in list.backList.enumerated() {
            out.append(HistoryNavEntry(title: item.title ?? item.url.absoluteString,
                                       url: item.url.absoluteString, offset: i - list.backList.count))
        }
        if let cur = list.currentItem {
            out.append(HistoryNavEntry(title: cur.title ?? cur.url.absoluteString, url: cur.url.absoluteString, offset: 0))
        }
        for (i, item) in list.forwardList.enumerated() {
            out.append(HistoryNavEntry(title: item.title ?? item.url.absoluteString,
                                       url: item.url.absoluteString, offset: i + 1))
        }
        return out
    }
    /// WebKit has no way to set a page's history: the reopened tab just loads its page.
    func restoreHistory(urls: [String], titles: [String], index: Int) -> Bool { false }
    func goToHistoryOffset(_ offset: Int) {
        let list = webView.backForwardList
        if let item = list.item(at: offset) { webView.go(to: item) }
    }
    // WKWebView has no public audio-mute API; track state for UI and best-effort mute media via JS.
    func setMuted(_ muted: Bool) {
        info.muted = muted
        webView.evaluateJavaScript("document.querySelectorAll('video,audio').forEach(m=>m.muted=\(muted))", completionHandler: nil)
        push()
    }
    var isMuted: Bool { info.muted }
    func securityInfo() -> [String: Any] {
        guard let u = webView.url else { return [:] }
        return ["scheme": u.scheme ?? "", "host": u.host ?? "",
                "secure": (u.scheme == "https"), "hasCert": false]
    }
    // Casting is an engine (media-router) capability — unavailable on the WebKit fallback backend.
    func canCast() -> Bool { false }
    func castTab() {}

    var zoom: Double { Double(webView.pageZoom) }
    func setZoom(_ z: Double) { webView.pageZoom = CGFloat(z) }

    func find(_ text: String, forward: Bool) {
        guard !text.isEmpty else { clearFind(); return }
        let cfg = WKFindConfiguration()
        cfg.backwards = !forward
        cfg.caseSensitive = false
        cfg.wraps = true
        webView.find(text, configuration: cfg) { _ in }
    }
    func clearFind() {
        webView.evaluateJavaScript("window.getSelection && window.getSelection().removeAllRanges()", completionHandler: nil)
    }

    func evaluateJS(_ js: String, _ completion: @escaping (String?) -> Void) {
        webView.evaluateJavaScript(js) { result, _ in
            completion(result.map { String(describing: $0) })
        }
    }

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
                    if let u = wv.url, u.scheme != nil {
                        let s = u.absoluteString
                        let blank = (s == "about:blank" || s.hasPrefix("melon://start"))
                        self.info.url = blank ? "" : s
                        self.push()
                    }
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

    // Downloads: hand off responses Melon can't display, and explicit downloads.
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        DownloadsManager.shared.attach(download)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        DownloadsManager.shared.attach(download)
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
                } else if let u = self.webView.url, let host = u.host, let scheme = u.scheme {
                    self.info.faviconURL = "\(scheme)://\(host)/favicon.ico"   // the site's own icon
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

/// Weak bridge so the WKUserContentController doesn't retain the tab (avoids a leak).
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(ucc, didReceive: message)
    }
}
