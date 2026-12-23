import AVFoundation
import Foundation
import Observation
import UIKit
import CoreLocation
import UserNotifications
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
    @ObservationIgnored private let permissionBridge: SitePermissionBridge
    /// "Allow Once" answers, kept until the page navigates (permission rawValue + host).
    @ObservationIgnored private var onceGrants: Set<String> = []
    @ObservationIgnored private var askingToOpenApp = false

    @ObservationIgnored weak var host: WebPageHost?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var lastOffsetY: CGFloat = 0
    @ObservationIgnored private var pendingURL: URL?
    /// An https address the app made from a typed domain, and the http one to try if the site has no https.
    @ObservationIgnored private var upgrade: (https: URL, http: URL)?

    init(ref: TabRef, dataStore: WKWebsiteDataStore, blocksHostLocal: Bool) {
        self.ref = ref
        self.blocksHostLocal = blocksHostLocal
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.preferences.isElementFullscreenEnabled = true
        config.applicationNameForUserAgent = SafariUserAgent.mobileSuffix
        config.mediaTypesRequiringUserActionForPlayback = .audio
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.dataDetectorTypes = [.phoneNumber, .link, .calendarEvent, .address]
        config.userContentController.addUserScript(PageSwipeController.userScript)
        permissionBridge = SitePermissionBridge()
        config.userContentController.addUserScript(SitePermissionBridge.script)
        config.userContentController.addScriptMessageHandler(permissionBridge, contentWorld: .page, name: SitePermissionBridge.handlerName)
        config.userContentController.addUserScript(DesktopViewport.script(desktop: false, zoom: 1))
        webView = WKWebView(frame: .zero, configuration: config)
        pageSwipe = PageSwipeController(webView: webView)
        super.init()
        permissionBridge.page = self
        UNUserNotificationCenter.current().delegate = SiteNotificationPresenter.shared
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
        Haptics.tap()
        reload()
        // The page's own progress takes over; the spinner goes once the reload is under way (or right away if it can't).
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak control] in control?.endRefreshing() }
    }

    // MARK: Loading

    func load(_ url: URL, httpFallback: URL? = nil) {
        upgrade = httpFallback.map { (url, $0) }
        if blocksHostLocal, HostLocalURL.isHostLocal(url) {
            blockedHostLocalURL = url
            self.url = url
            hasLoaded = true
            return
        }
        blockedHostLocalURL = nil
        lastError = nil
        hasLoaded = true
        var request = URLRequest(url: url)
        // A server that drops port 443 never answers: don't wait the full minute before trying http.
        if httpFallback != nil { request.timeoutInterval = 15 }
        // The site's version (and the user agent that goes with it) before the first request leaves.
        applyViewport(for: url, live: false)
        webView.load(request)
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
        ucc.addUserScript(SitePermissionBridge.script)
        ucc.addUserScript(DesktopViewport.script(desktop: desktop, zoom: z))
        let pz = DesktopViewport.pageZoom(desktop: desktop, zoom: z)
        if abs(webView.pageZoom - pz) > 0.001 { webView.pageZoom = pz }
        // The desktop user agent without WebKit's own "Mobile" suffix, which a desktop content mode would still carry.
        let agent = desktop ? SafariUserAgent.desktop : nil
        if (webView.customUserAgent ?? "") != (agent ?? "") { webView.customUserAgent = agent }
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
            let desktop = SiteSettings.shared.desktop(for: u)
            preferences.preferredContentMode = desktop ? .desktop : .mobile
            let agent = desktop ? SafariUserAgent.desktop : nil
            if (webView.customUserAgent ?? "") != (agent ?? "") { webView.customUserAgent = agent }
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
                openInAnotherApp(url, scheme: scheme, action: navigationAction)
            }
            return .cancel
        }
        return .allow
    }

    /// Only the page and its own site's frames can send someone to another app, and only a tapped mail, phone or message
    /// link goes without a question. A page never reaches Melon's own links (pairing with a computer is one of them).
    private func openInAnotherApp(_ url: URL, scheme: String, action: WKNavigationAction) {
        guard scheme != "melon", scheme != "melon-pair" else { return }
        let source = action.sourceFrame
        let origin = source.securityOrigin
        guard source.isMainFrame || isPageOrigin(origin) else { return }
        if action.navigationType == .linkActivated, ["mailto", "tel", "sms"].contains(scheme) {
            UIApplication.shared.open(url)
            return
        }
        guard !askingToOpenApp else { return }
        askingToOpenApp = true
        Task {
            if await JSDialogs.openInAnotherApp(scheme: scheme, host: origin.host) { await UIApplication.shared.open(url) }
            askingToOpenApp = false
        }
    }

    private func isPageOrigin(_ origin: WKSecurityOrigin) -> Bool {
        guard let u = webView.url else { return false }
        return u.scheme?.lowercased() == origin.protocol.lowercased()
            && u.host(percentEncoded: false)?.lowercased() == origin.host.lowercased()
            && (u.port ?? 0) == origin.port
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
        upgrade = nil
        onceGrants = []
        syncFromWebView()
        // The clipboard check is synchronous in the page (see SitePermissionBridge), so the answer goes in as a flag.
        if SiteSettings.shared.permission(.clipboard, for: webView.url) == false {
            webView.evaluateJavaScript("window.__melonBlockClipboard && window.__melonBlockClipboard()", completionHandler: nil)
        }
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
        if !ref.isPrivate { FaviconStore.shared.learn(from: webView) }
        host?.pageDidFinish(self)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        pageSwipe.pageNavigated()
        let e = error as NSError
        guard e.code != NSURLErrorCancelled, !(e.domain == "WebKitErrorDomain" && e.code == 102) else { return }
        // No https there: load the typed domain over http, as Safari does. Not on a bad certificate, which is shown.
        if let up = upgrade, e.domain == NSURLErrorDomain,
           (e.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.host() == up.https.host(),
           [NSURLErrorCannotConnectToHost, NSURLErrorSecureConnectionFailed, NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost].contains(e.code) {
            load(up.http)
            return
        }
        upgrade = nil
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

    /// A site asking for the camera, microphone or motion sensors: Melon asks once (Don't Allow / Allow Once / Always Allow)
    /// and remembers the answer per site (Site Settings), then makes sure iOS itself lets Melon use the hardware. When the
    /// person has turned it off for Melon in iOS Settings, say so with the way to turn it on instead of failing silently.
    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        let needed: [SitePermission] = switch type {
        case .camera: [.camera]
        case .microphone: [.microphone]
        case .cameraAndMicrophone: [.camera, .microphone]
        @unknown default: []
        }
        return await decide(needed, origin: origin)
    }

    func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo) async -> WKPermissionDecision {
        await decide([.motion], origin: origin)
    }

    /// The address a per-site choice is stored under: the page itself, or the frame's own origin when it's another site's.
    func siteURL(_ origin: WKSecurityOrigin) -> URL? {
        if let u = webView.url, SiteSettings.key(u) == SiteSettings.key(URL(string: "\(origin.protocol)://\(origin.host)")) { return u }
        return URL(string: "\(origin.protocol)://\(origin.host)") ?? webView.url
    }

    func decideSite(_ needed: [SitePermission], origin: WKSecurityOrigin) async -> WKPermissionDecision {
        await decide(needed, origin: origin)
    }

    private func decide(_ needed: [SitePermission], origin: WKSecurityOrigin) async -> WKPermissionDecision {
        guard !needed.isEmpty else { return .deny }
        let url = siteURL(origin)
        let host = origin.host
        let settings = SiteSettings.shared
        let remember = !ref.isPrivate
        // Another site's frame inside the page: both are named, and it can only be allowed once, whatever was saved.
        let pageSite = SiteSettings.key(webView.url)
        let embedded = pageSite != SiteSettings.key(URL(string: "\(origin.protocol)://\(origin.host)"))
        let saved = needed.map { p -> Bool? in
            let answer = settings.permission(p, for: url)
            return embedded && answer == true ? nil : answer
        }
        if saved.contains(false) {
            if embedded { return .deny }
            // A remembered "Don't Allow" used to refuse in silence, which looks like a missing dialog: say so, and offer to allow.
            let blocked = zip(needed, saved).filter { $0.1 == false }.map(\.0)
            guard await JSDialogs.blockedBySite(blocked, host: host) else { return .deny }
            blocked.forEach { settings.setPermission($0, nil, for: url) }
            return await decide(needed, origin: origin)
        }
        if saved.contains(nil) {
            let pending = zip(needed, saved).filter { $0.1 == nil && !onceGrants.contains("\($0.0.rawValue)@\(host)") }.map(\.0)
            if !pending.isEmpty {
                switch await JSDialogs.sitePermission(pending, host: host, inside: embedded ? pageSite ?? "this page" : nil) {
                case .deny:
                    // Not remembered (an accidental tap would silence the site for ever): the next request asks again.
                    // Blocking a site for good is the Site Settings picker's job.
                    return .deny
                case .once: pending.forEach { onceGrants.insert("\($0.rawValue)@\(host)") }
                case .always:
                    if remember { pending.forEach { settings.setPermission($0, true, for: url) } }
                    else { pending.forEach { onceGrants.insert("\($0.rawValue)@\(host)") } }
                }
            }
        }
        // iOS's own switch: ask once when undecided, explain when it's off.
        var off: [String] = []
        for p in needed {
            switch p {
            case .camera, .microphone:
                let media: AVMediaType = p == .camera ? .video : .audio
                switch AVCaptureDevice.authorizationStatus(for: media) {
                case .authorized: break
                case .notDetermined: if await AVCaptureDevice.requestAccess(for: media) == false { off.append(p.title) }
                default: off.append(p.title)
                }
            case .location:
                switch CLLocationManager().authorizationStatus {
                case .denied, .restricted: off.append(p.title)
                default: break  // not decided: the page's own request triggers iOS's prompt
                }
            case .notifications:
                let center = UNUserNotificationCenter.current()
                switch await center.notificationSettings().authorizationStatus {
                case .notDetermined:
                    if (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) != true { off.append(p.title) }
                case .denied: off.append(p.title)
                default: break
                }
            case .motion, .clipboard: break
            }
        }
        guard off.isEmpty else {
            JSDialogs.turnedOffInSettings(off, host: host)
            return .deny
        }
        return .grant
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

/// Safari's user agent for this iOS. WKWebView's own stops before "Safari", which many sites read as an in-app browser
/// and answer with "camera not supported" or a refused sign-in.
enum SafariUserAgent {
    private static var version: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "\(v.majorVersion).\(v.minorVersion)"
    }
    static var mobileSuffix: String { "Version/\(version) Mobile/15E148 Safari/604.1" }
    static var desktop: String {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/\(version) Safari/605.1.15"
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

    enum SiteChoice { case deny, once, always }

    /// "host would like to use your Camera and Microphone": the one prompt Melon shows (and remembers) per site.
    /// `inside` is the page's site when the request comes from another site's frame: that is allowed once or not at all.
    static func sitePermission(_ what: [SitePermission], host: String, inside: String? = nil) async -> SiteChoice {
        let names = what.map(\.title).joined(separator: " and ")
        return await withCheckedContinuation { (c: CheckedContinuation<SiteChoice, Never>) in
            let a = UIAlertController(title: "\"\(host)\" Would Like to Use Your \(names)",
                                      message: inside.map { "\(host) is a part of the page you're on, \($0)." }
                                          ?? "Always Allow remembers this for the site. You can change it later in the page's Site Settings.",
                                      preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Don't Allow", style: .cancel) { _ in c.resume(returning: .deny) })
            a.addAction(UIAlertAction(title: "Allow Once", style: .default) { _ in c.resume(returning: .once) })
            if inside == nil {
                let always = UIAlertAction(title: "Always Allow", style: .default) { _ in c.resume(returning: .always) }
                a.addAction(always)
                a.preferredAction = always
            }
            Task { @MainActor in if await !presentWhenReady(a) { c.resume(returning: .deny) } }
        }
    }

    static func openInAnotherApp(scheme: String, host: String) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let a = UIAlertController(title: "Open in Another App?",
                                      message: "\(host.isEmpty ? "This page" : host) wants to open a \(scheme) link.",
                                      preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in c.resume(returning: false) })
            a.addAction(UIAlertAction(title: "Open", style: .default) { _ in c.resume(returning: true) })
            Task { @MainActor in if await !presentWhenReady(a) { c.resume(returning: false) } }
        }
    }

    /// "Camera is blocked for host": the person said Don't Allow before (Always) and the site is asking again.
    static func blockedBySite(_ what: [SitePermission], host: String) async -> Bool {
        let names = what.map(\.title).joined(separator: " and ")
        return await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let a = UIAlertController(title: "\(names) Is Blocked for \"\(host)\"",
                                      message: "You chose Don't Allow for this site before. You can change it in the page's Site Settings.",
                                      preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Keep Blocked", style: .cancel) { _ in c.resume(returning: false) })
            a.addAction(UIAlertAction(title: "Ask Again", style: .default) { _ in c.resume(returning: true) })
            Task { @MainActor in if await !presentWhenReady(a) { c.resume(returning: false) } }
        }
    }

    /// Present on the top view controller, waiting a moment for one that is still dismissing or not up yet.
    static func presentWhenReady(_ vc: UIViewController) async -> Bool {
        for _ in 0..<15 {
            if let top = topViewController(), !top.isBeingDismissed, !top.isBeingPresented {
                top.present(vc, animated: true)
                return true
            }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return false
    }

    static func turnedOffInSettings(_ names: [String], host: String) {
        let what = names.joined(separator: " and ")
        let verb = names.count > 1 ? "are" : "is"
        let a = UIAlertController(title: "\(what) \(verb) off for Melon",
                                  message: "\(host) wants to use your \(what.lowercased()). Turn \(names.count > 1 ? "them" : "it") on for Melon in Settings, then try again.",
                                  preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Not Now", style: .cancel))
        let open = UIAlertAction(title: "Open Settings", style: .default) { _ in
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        }
        a.addAction(open)
        a.preferredAction = open
        present(a)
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
