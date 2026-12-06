import Foundation
import Observation
import UIKit
import WebKit
import MelonKit

/// Which tab a page belongs to: a This Phone tab, a synced Space's web tab, or a private one.
enum TabRef: Hashable, Codable {
    case phone(String)
    case synced(String)
    case privateTab(String)

    var id: String {
        switch self { case .phone(let id), .synced(let id), .privateTab(let id): id }
    }
    var isPrivate: Bool { if case .privateTab = self { true } else { false } }
    var isSynced: Bool { if case .synced = self { true } else { false } }
}

/// What a page tells the app (history, tab records, new windows, downloads).
@MainActor
protocol WebPageHost: AnyObject {
    func pageDidCommit(_ page: WebPage)
    func pageDidFinish(_ page: WebPage)
    func page(_ page: WebPage, openInNewTab url: URL)
    func page(_ page: WebPage, didStart download: WKDownload)
}

/// One live tab: its WKWebView and the state the chrome shows. Created on demand, dropped when evicted (the tab record
/// stays; the page reloads from its URL when opened again).
@Observable @MainActor
final class WebPage: NSObject {
    let ref: TabRef
    let webView: WKWebView
    /// Back and forward by swiping anywhere on the page (WebKit's edge swipe stays on for the edges).
    let pageSwipe: PageSwipeController
    /// For synced tabs: the URL never loads on the phone if it is the desktop's own machine.
    let blocksHostLocal: Bool

    private(set) var url: URL?
    private(set) var title: String = ""
    private(set) var progress: Double = 0
    private(set) var isLoading = false
    private(set) var canGoBack = false
    private(set) var canGoForward = false
    private(set) var hasLoaded = false
    /// A host-local URL this synced tab points at, shown as "Running on <computer>" instead of loading.
    var blockedHostLocalURL: URL?
    /// The toolbar shrinks to a URL pill while the page scrolls down; swiping that pill away hides it until the person
    /// scrolls back up, reaches the top, navigates or taps the bottom edge (`ToolbarGestures.Scroll`).
    var chrome: ToolbarGestures.ChromeState = .full
    var lastError: String?
    /// The page's zoom (1 = 100%), remembered per site (`SiteSettings`).
    private(set) var zoom: Double = 1
    /// The page in view was asked for as the desktop site.
    private(set) var desktopSite = false
    @ObservationIgnored private var recentCrashes: [Date] = []

    @ObservationIgnored weak var host: WebPageHost?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var lastOffsetY: CGFloat = 0
    @ObservationIgnored private var pendingURL: URL?

    init(ref: TabRef, dataStore: WKWebsiteDataStore, blocksHostLocal: Bool) {
        self.ref = ref
        self.blocksHostLocal = blocksHostLocal
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = .audio
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.dataDetectorTypes = [.phoneNumber, .link, .calendarEvent, .address]
        config.userContentController.addUserScript(PageSwipeController.userScript)
        config.userContentController.addUserScript(DesktopViewport.script(desktop: false, zoom: 1))
        webView = WKWebView(frame: .zero, configuration: config)
        pageSwipe = PageSwipeController(webView: webView)
        super.init()
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = true
        #if DEBUG
        webView.isInspectable = true  // Safari Web Inspector; release builds keep pages (private ones too) closed to it
        #endif
        webView.scrollView.contentInsetAdjustmentBehavior = .always
        webView.scrollView.keyboardDismissMode = .interactive
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Pull down at the top to reload, as in Safari.
        let refresh = UIRefreshControl()
        refresh.addTarget(self, action: #selector(pulledToRefresh(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh
        // A vertical swipe anywhere on the page moves the bar, even on a page that can't scroll (a full-screen dialog that
        // cancels its touches): the bar never stays over buttons at the bottom of the page. It only watches; the page gets
        // every touch as usual.
        let watcher = SwipeWatcher()
        watcher.onBegan = { [weak self] in
            guard let self else { return }
            self.swipeStartOffset = self.webView.scrollView.contentOffset.y
            self.swipeHandled = false
        }
        watcher.onMoved = { [weak self] t in self?.pageSwiped(t) }
        webView.addGestureRecognizer(watcher)
        observe()
    }

    @ObservationIgnored private var swipeStartOffset: CGFloat = 0
    @ObservationIgnored private var swipeHandled = false

    private func pageSwiped(_ t: CGPoint) {
        guard !swipeHandled else { return }
        let scrolled = abs(webView.scrollView.contentOffset.y - swipeStartOffset) > 2
        if let next = ToolbarGestures.Swipe.next(chrome, dx: t.x, dy: t.y, scrolled: scrolled) {
            swipeHandled = true
            if next != chrome { chrome = next }
        }
    }

    @objc private func pulledToRefresh(_ control: UIRefreshControl) {
        reload()
        // The page's own progress takes over; the spinner goes once the reload is under way (or right away if it can't).
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak control] in control?.endRefreshing() }
    }

    // MARK: Loading

    func load(_ url: URL) {
        if blocksHostLocal, HostLocalURL.isHostLocal(url) {
            blockedHostLocalURL = url
            self.url = url
            hasLoaded = true
            return
        }
        blockedHostLocalURL = nil
        lastError = nil
        hasLoaded = true
        webView.load(URLRequest(url: url))
    }

    /// Loads `url` the first time the page is shown (lazy restore).
    func loadIfNeeded(_ url: URL?) {
        guard !hasLoaded, let url else { return }
        load(url)
    }

    func reload() {
        if let blocked = blockedHostLocalURL { load(blocked); return }
        if webView.url == nil, let url { load(url) } else { webView.reload() }
    }
    func stop() { webView.stopLoading() }

    // MARK: Page zoom and desktop site (Site Settings)

    /// Zoom this page (and every page of its site from now on) to `z`.
    func setZoom(_ z: Double) {
        let v = min(3, max(0.5, z))
        zoom = v
        SiteSettings.shared.setZoom(v, for: url)
        applyViewport(for: url, live: true)
    }
    func zoomIn() { setZoom(SiteSettings.zoomSteps.first { $0 > zoom + 0.001 } ?? zoom) }
    func zoomOut() { setZoom(SiteSettings.zoomSteps.last { $0 < zoom - 0.001 } ?? zoom) }

    /// Ask for this site as the desktop version (or back to the mobile one), and load the page again that way.
    func setDesktopSite(_ on: Bool) {
        SiteSettings.shared.setDesktop(on, for: url)
        desktopSite = on
        applyViewport(for: url, live: false)
        webView.reloadFromOrigin()
    }

    /// The site's zoom and desktop choice for pages of `url` (`DesktopViewport`): the script the next page starts with,
    /// the page zoom, and with `live` the page in view moved to the new width right away.
    private func applyViewport(for url: URL?, live: Bool) {
        let desktop = SiteSettings.shared.desktop(for: url)
        let z = SiteSettings.shared.zoom(for: url)
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        ucc.addUserScript(PageSwipeController.userScript)
        ucc.addUserScript(DesktopViewport.script(desktop: desktop, zoom: z))
        let pz = DesktopViewport.pageZoom(desktop: desktop, zoom: z)
        if abs(webView.pageZoom - pz) > 0.001 { webView.pageZoom = pz }
        if live { webView.evaluateJavaScript(DesktopViewport.source(desktop: desktop, zoom: z), completionHandler: nil) }
    }
    func goBack() { webView.goBack() }
    func goForward() { webView.goForward() }

    var displayHost: String {
        guard let url else { return "" }
        var h = url.host(percentEncoded: false) ?? url.absoluteString
        if h.hasPrefix("www.") { h.removeFirst(4) }
        return h
    }

    var shownTitle: String { title.isEmpty ? displayHost : title }

    // MARK: Observation

    private func observe() {
        observations = [
            webView.observe(\.title, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.syncFromWebView() }
            },
            webView.observe(\.url, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.syncFromWebView() }
            },
            webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.progress = wv.estimatedProgress }
            },
            webView.observe(\.isLoading, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.isLoading = wv.isLoading }
            },
            webView.observe(\.canGoBack, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.canGoBack = wv.canGoBack }
            },
            webView.observe(\.canGoForward, options: [.new]) { [weak self] wv, _ in
                MainActor.assumeIsolated { self?.canGoForward = wv.canGoForward }
            },
            webView.scrollView.observe(\.contentOffset, options: [.new]) { [weak self] sv, _ in
                MainActor.assumeIsolated { self?.scrolled(sv) }
            },
        ]
    }

    private func syncFromWebView() {
        if let u = webView.url, u != url {
            url = u
            pageSwipe.pageNavigated(sameDocument: true)
        }
        let t = webView.title ?? ""
        if t != title { title = t }
    }

    private func scrolled(_ sv: UIScrollView) {
        let y = sv.contentOffset.y + sv.adjustedContentInset.top
        defer { lastOffsetY = y }
        guard sv.isTracking || sv.isDecelerating else { return }
        let maxY = sv.contentSize.height + sv.adjustedContentInset.top + sv.adjustedContentInset.bottom - sv.bounds.height
        let sample = ToolbarGestures.ScrollSample(y: y, dy: y - lastOffsetY, maxY: max(0, maxY),
                                                  isScrollable: sv.contentSize.height > sv.bounds.height + 120)
        let next = ToolbarGestures.Scroll.next(chrome, sample)
        if next != chrome { chrome = next }
    }

    // MARK: Find, Reader

    func evaluate(_ script: String) async -> Any? {
        try? await webView.evaluateJavaScript(script)
    }
}

extension WebPage: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        // The site's choice of desktop or mobile version (Request Desktop Site), for the page's own navigations.
        if navigationAction.targetFrame?.isMainFrame ?? true, let u = navigationAction.request.url {
            preferences.preferredContentMode = SiteSettings.shared.desktop(for: u) ? .desktop : .mobile
            // The new page starts with its site's layout width (the scripts of the page being left already ran).
            applyViewport(for: u, live: false)
        }
        return (await policy(for: navigationAction), preferences)
    }

    private func policy(for navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .allow }
        if blocksHostLocal, navigationAction.targetFrame?.isMainFrame ?? true, HostLocalURL.isHostLocal(url) {
            blockedHostLocalURL = url
            self.url = url
            return .cancel
        }
        if navigationAction.shouldPerformDownload { return .download }
        // Leaving this page: keep a picture of it to show behind the page when swiping back (or forward) to it.
        if navigationAction.targetFrame?.isMainFrame == true, navigationAction.navigationType != .reload {
            pageSwipe.captureCurrentPage()
        }
        // Hand non-web schemes (tel:, mailto:, App Store, maps) to the system.
        if let scheme = url.scheme?.lowercased(), !["http", "https", "about", "data", "blob", "file", "javascript"].contains(scheme) {
            if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil || scheme == "itms-apps" {
                await UIApplication.shared.open(url)
            }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"), disposition.lowercased().hasPrefix("attachment") {
            return .download
        }
        return navigationResponse.canShowMIMEType ? .allow : .download
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        host?.page(self, didStart: download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        host?.page(self, didStart: download)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        blockedHostLocalURL = nil
        lastError = nil
        syncFromWebView()
        // The site's zoom and version, as the person left them.
        let z = SiteSettings.shared.zoom(for: webView.url)
        zoom = z
        desktopSite = SiteSettings.shared.desktop(for: webView.url)
        let pz = DesktopViewport.pageZoom(desktop: desktopSite, zoom: z)
        if abs(webView.pageZoom - pz) > 0.001 { webView.pageZoom = pz }
        chrome = .full
        pageSwipe.pageNavigated()
        host?.pageDidCommit(self)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncFromWebView()
        host?.pageDidFinish(self)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        pageSwipe.pageNavigated()
        let e = error as NSError
        guard e.code != NSURLErrorCancelled, !(e.domain == "WebKitErrorDomain" && e.code == 102) else { return }
        lastError = e.localizedDescription
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Reload after a crash, but a page that keeps crashing stops on an error with Reload instead of looping.
        let now = Date()
        recentCrashes = recentCrashes.filter { now.timeIntervalSince($0) < 30 } + [now]
        if recentCrashes.count >= 3 {
            recentCrashes = []
            isLoading = false
            lastError = "This page keeps crashing."
        } else {
            webView.reload()
        }
    }
}

extension WebPage: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // target=_blank and window.open: open as a new tab of the same Space.
        if let url = navigationAction.request.url { host?.page(self, openInNewTab: url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        await JSDialogs.alert(message: message, host: frame.request.url?.host())
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await JSDialogs.confirm(message: message, host: frame.request.url?.host())
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String? {
        await JSDialogs.prompt(message: prompt, defaultText: defaultText, host: frame.request.url?.host())
    }
}

/// JavaScript alert/confirm/prompt as UIKit alerts on the key window.
@MainActor
enum JSDialogs {
    static func alert(message: String, host: String?) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let a = UIAlertController(title: host, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in c.resume() })
            guard present(a) else { c.resume(); return }
        }
    }

    static func confirm(message: String, host: String?) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let a = UIAlertController(title: host, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in c.resume(returning: false) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in c.resume(returning: true) })
            guard present(a) else { c.resume(returning: false); return }
        }
    }

    static func prompt(message: String, defaultText: String?, host: String?) async -> String? {
        await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
            let a = UIAlertController(title: host, message: message, preferredStyle: .alert)
            a.addTextField { $0.text = defaultText }
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in c.resume(returning: nil) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { [weak a] _ in c.resume(returning: a?.textFields?.first?.text ?? "") })
            guard present(a) else { c.resume(returning: nil); return }
        }
    }

    @discardableResult
    static func present(_ vc: UIViewController) -> Bool {
        guard let top = topViewController() else { return false }
        top.present(vc, animated: true)
        return true
    }

    static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var top = scene?.keyWindow?.rootViewController
        while let p = top?.presentedViewController { top = p }
        return top
    }
}

/// Reports a single finger's travel over the page without ever recognizing: it can't claim the touch from the page, and
/// the page (or WebKit's own touch handling, when a page cancels its touch events) can't stop it from seeing the touch.
final class SwipeWatcher: UIGestureRecognizer {
    var onBegan: (() -> Void)?
    var onMoved: ((CGPoint) -> Void)?
    private var start: CGPoint?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }
    convenience init() { self.init(target: nil, action: nil) }

    override func canBePrevented(by preventing: UIGestureRecognizer) -> Bool { false }
    override func canPrevent(_ prevented: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard start == nil, let touch = touches.first, event.allTouches?.count == 1 else { start = nil; return }
        start = touch.location(in: view?.window)
        onBegan?()
    }
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let start, let touch = touches.first, event.allTouches?.count == 1 else { return }
        let p = touch.location(in: view?.window)
        onMoved?(CGPoint(x: p.x - start.x, y: p.y - start.y))
    }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finish() }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { finish() }
    private func finish() {
        start = nil
        state = .failed   // never recognizes; failing resets it for the next touch
    }
    override func reset() { start = nil }
}
