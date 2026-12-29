import Foundation
import MelonKit
import Observation

typealias WebProfile = String
/// A tab's picture, as JPEG bytes.
typealias TabImage = Data

extension WebProfile {
    /// Its cookies and storage are dropped when private browsing ends.
    static func nonPersistent() -> WebProfile { "private-\(UUID().uuidString)" }
}

extension AppModel {
    func makePage(for ref: TabRef) -> WebPage {
        let profile: String = switch ref {
        case .phone: "default"
        case .privateTab: privateStore
        // Each synced Space keeps its own cookies and storage, like its desktop profile.
        case .synced(let id): "space-\(directory.tab(id: id)?.spaceId ?? "")"
        }
        return WebPage(ref: ref, profile: profile, blocksHostLocal: ref.isSynced)
    }
}

/// One live tab: what the models and the chrome know about it. The WebView itself is Kotlin's (browser/WebViews.kt),
/// kept under `key` while this object lives; its callbacks come back through the methods below (iOS's WebPage).
@Observable
final class WebPage {
    let ref: TabRef
    let profile: String
    let blocksHostLocal: Bool
    let key: String
    /// Tells this page's WebView from an earlier one of the same tab that was dropped.
    let generation: Int

    private(set) var url: URL?
    private(set) var title = ""
    private(set) var progress: Double = 0
    private(set) var isLoading = false
    private(set) var canGoBack = false
    private(set) var canGoForward = false
    private(set) var hasLoaded = false
    /// A host-local URL this synced tab points at, shown as "Running on <computer>" instead of loading.
    var blockedHostLocalURL: URL?
    /// The toolbar shrinks to a URL pill while the page scrolls down (`ToolbarGestures.Scroll`).
    var chrome: ToolbarGestures.ChromeState = .full
    var lastError: String?
    /// The page's zoom (1 = 100%), remembered per site (`SiteSettings`).
    private(set) var zoom: Double = 1
    private(set) var desktopSite = false
    /// The page it was opened from (window.open, target=_blank): back closes this tab and returns there.
    var opener: TabRef?

    @ObservationIgnored weak var host: WebPageHost?
    @ObservationIgnored private let gate = SitePermissionGate()
    @ObservationIgnored var dialogs = PageDialogGate()
    @ObservationIgnored private var recentCrashes: [Date] = []
    @ObservationIgnored private var askingToOpenApp = false
    @ObservationIgnored private var committedOnce = false
    /// An https address the app made from a typed domain, and the http one to try if the site has no https.
    @ObservationIgnored private var upgrade: (https: URL, http: URL)?
    @ObservationIgnored private var upgradeTimeout: Task<Void, Never>?
    @ObservationIgnored private var swipeHandled = false

    private static var generations = 0

    static func key(for ref: TabRef) -> String {
        switch ref {
        case .phone(let id): "phone:\(id)"
        case .synced(let id): "synced:\(id)"
        case .privateTab(let id): "private:\(id)"
        }
    }

    static func ref(forKey key: String) -> TabRef? {
        guard let colon = key.firstIndex(of: ":") else { return nil }
        let id = String(key[key.index(after: colon)...])
        return switch key[..<colon] {
        case "phone": .phone(id)
        case "synced": .synced(id)
        case "private": .privateTab(id)
        default: nil
        }
    }

    init(ref: TabRef, profile: String, blocksHostLocal: Bool) {
        self.ref = ref
        self.profile = profile
        self.blocksHostLocal = blocksHostLocal
        key = Self.key(for: ref)
        Self.generations += 1
        generation = Self.generations
    }

    isolated deinit {
        Bridge.host("web.close", Command(key: key, gen: generation, profile: profile))
    }

    // MARK: Commands to the WebView

    struct Command: Encodable {
        var key: String
        var gen: Int
        var profile: String
        var url: String?
        var desktop: Bool?
        /// The viewport script the page starts with.
        var viewport: String?
        var script: String?
    }

    private func command(_ url: URL? = nil) -> Command {
        var c = Command(key: key, gen: generation, profile: profile, url: url?.absoluteString)
        if let url {
            c.desktop = SiteSettings.shared.desktop(for: url)
            c.viewport = Self.viewportScript(for: url)
        }
        return c
    }

    private static func viewportScript(for url: URL?) -> String {
        let s = SiteSettings.shared
        return PageScripts.call("desktop-viewport",
                                DesktopViewport.arguments(desktop: s.desktop(for: url), zoom: s.zoom(for: url), reflow: true))
    }

    func load(_ url: URL, httpFallback: URL? = nil) {
        upgradeTimeout?.cancel()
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
        self.url = url
        isLoading = true
        progress = 0.05
        Bridge.host("web.load", command(url))
        // A server that drops port 443 never answers: don't wait the full minute before trying http.
        if httpFallback != nil {
            upgradeTimeout = Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled, let self, let up = self.upgrade else { return }
                self.load(up.http)
            }
        }
    }

    /// Loads `url` the first time the page is shown (lazy restore).
    func loadIfNeeded(_ url: URL?) {
        guard !hasLoaded, let url else { return }
        load(url)
    }

    func reload() {
        if let blocked = blockedHostLocalURL { load(blocked); return }
        // Nothing was ever shown (the load failed, or its WebView is gone): load the address itself.
        if let url, !committedOnce || lastError != nil { load(url); return }
        lastError = nil
        Bridge.host("web.reload", command())
    }

    func stop() { Bridge.host("web.stop", command()) }
    func goBack() { move("web.back") }
    func goForward() { move("web.forward") }

    private func move(_ name: String) {
        upgrade = nil
        lastError = nil
        Bridge.host(name, command())
    }

    /// Kotlin is about to step through history: the version (and layout) the target page's site is opened with.
    func version(of url: URL) -> Command { command(url) }

    // MARK: Zoom and desktop site

    func setZoom(_ z: Double) {
        let v = min(3, max(0.5, z))
        zoom = v
        SiteSettings.shared.setZoom(v, for: url)
        var c = command()
        c.viewport = Self.viewportScript(for: url)
        Bridge.host("web.zoom", c)
    }

    func zoomIn() { setZoom(SiteSettings.zoomSteps.first { $0 > zoom + 0.001 } ?? zoom) }
    func zoomOut() { setZoom(SiteSettings.zoomSteps.last { $0 < zoom - 0.001 } ?? zoom) }

    func setDesktopSite(_ on: Bool) {
        SiteSettings.shared.setDesktop(on, for: url)
        desktopSite = on
        var c = command(url)
        c.url = nil
        Bridge.host("web.desktop", c)
    }

    var hasNoHistory: Bool { !committedOnce }

    var displayHost: String {
        guard let url else { return "" }
        var h = url.host(percentEncoded: false) ?? url.absoluteString
        if h.hasPrefix("www.") { h.removeFirst(4) }
        return h
    }

    var shownTitle: String { title.isEmpty ? displayHost : title }

    func evaluate(_ script: String) async -> Any? {
        struct Answer: Decodable { var json: String? }
        var c = command()
        c.script = script
        guard let answer: Answer = try? await Bridge.ask("web.eval", c), let json = answer.json else { return nil }
        return try? JSONSerialization.jsonObject(with: Data(json.utf8), options: [.fragmentsAllowed])
    }

    // MARK: What the WebView reports

    func state(url: URL?, title: String, canGoBack: Bool, canGoForward: Bool, isLoading: Bool, progress: Double) {
        if let url, url != self.url, lastError == nil, blockedHostLocalURL == nil { self.url = url }
        if title != self.title { self.title = title }
        if canGoBack != self.canGoBack { self.canGoBack = canGoBack }
        if canGoForward != self.canGoForward { self.canGoForward = canGoForward }
        if isLoading != self.isLoading { self.isLoading = isLoading }
        if progress != self.progress { self.progress = progress }
    }

    func committed(url: URL, title: String) {
        blockedHostLocalURL = nil
        lastError = nil
        upgrade = nil
        upgradeTimeout?.cancel()
        gate.navigated()
        committedOnce = true
        self.url = url
        self.title = title
        // The clipboard check is synchronous in the page (site-permissions.js), so the answer goes in as a flag.
        if SiteSettings.shared.permission(.clipboard, for: url) == false { run("window.__melonBlockClipboard && window.__melonBlockClipboard()") }
        zoom = SiteSettings.shared.zoom(for: url)
        desktopSite = SiteSettings.shared.desktop(for: url)
        chrome = .full
        host?.pageDidCommit(self)
    }

    func finished(url: URL, title: String) {
        self.url = url
        self.title = title
        isLoading = false
        if !ref.isPrivate, FaviconStore.shared.wantsLinks(for: url) {
            Task { [weak self] in
                guard let rows = await self?.evaluate(PageScripts.call("favicon-links")) as? [[String]] else { return }
                FaviconStore.shared.learn(page: url, links: rows)
            }
            FaviconStore.shared.request(url)
        }
        host?.pageDidFinish(self)
    }

    private func run(_ script: String) {
        var c = command()
        c.script = script
        Bridge.host("web.run", c)
    }

    enum LoadFailure: String, Decodable {
        /// The connection or the secure handshake failed (http may still answer).
        case connect
        /// The server's certificate is bad: shown, never worked around.
        case certificate
        case other
    }

    func failed(url: URL, kind: LoadFailure, code: String) {
        isLoading = false
        // No https there: load the typed domain over http, as browsers do. Not on a bad certificate.
        if let up = upgrade, kind == .connect, url.host() == up.https.host() {
            load(up.http)
            return
        }
        upgrade = nil
        upgradeTimeout?.cancel()
        self.url = url
        let host = url.host(percentEncoded: false) ?? url.absoluteString
        lastError = switch () {
        case _ where kind == .certificate:
            L("The certificate for this server is invalid. You might be connecting to a server that is pretending to be “{host}” which could put your confidential information at risk.", ["host": host])
        case _ where code.contains("INTERNET_DISCONNECTED"): L("The Internet connection appears to be offline.")
        case _ where code.contains("LOCAL_NETWORK_PERMISSION"):
            L("Melon isn't allowed to reach devices on your local network. Allow “Nearby devices” for Melon in Settings, then try again.")
        case _ where code.contains("NAME_NOT_RESOLVED"): L("A server with the specified hostname could not be found.")
        case _ where code.contains("TIMED_OUT"): L("The request timed out.")
        case _ where code.contains("CONNECTION_REFUSED") || code.contains("ADDRESS_UNREACHABLE"): L("Could not connect to the server.")
        case _ where code.contains("SSL"): L("A secure connection to the server cannot be made.")
        case _ where code.contains("TOO_MANY_REDIRECTS"): L("Too many redirects occurred.")
        case _ where code.contains("CONNECTION") || code.contains("EMPTY_RESPONSE") || code.contains("NETWORK_CHANGED"): L("The network connection was lost.")
        default: L("The page couldn't be loaded ({value}).", ["value": code.replacingOccurrences(of: "net::", with: "")])
        }
    }

    /// The page's process died. Reload, but a page that keeps crashing stops on an error instead of looping.
    func crashed() {
        let now = Date()
        recentCrashes = recentCrashes.filter { now.timeIntervalSince($0) < 30 } + [now]
        isLoading = false
        committedOnce = false
        if recentCrashes.count >= 3 {
            recentCrashes = []
            lastError = L("This page keeps crashing.")
        } else if let url {
            load(url)
        }
    }

    // MARK: Navigations the page starts

    struct Verdict: Encodable {
        /// "load", or "stop" (nothing loads in the page).
        var action: String
        var desktop: Bool?
        var viewport: String?
    }

    func navigate(to url: URL, mainFrame: Bool, tapped: Bool) -> Verdict {
        let scheme = url.scheme?.lowercased() ?? ""
        if !["http", "https", "about", "data", "blob", "file", "javascript"].contains(scheme) {
            // A frame's own origin isn't known here, so only the page itself can send someone to another app.
            if mainFrame, tapped { openInAnotherApp(url, scheme: scheme) }
            return Verdict(action: "stop")
        }
        if blocksHostLocal, mainFrame, HostLocalURL.isHostLocal(url) {
            blockedHostLocalURL = url
            self.url = url
            return Verdict(action: "stop")
        }
        guard mainFrame else { return Verdict(action: "load") }
        if upgrade?.https != url { upgrade = nil }
        lastError = nil
        return Verdict(action: "load", desktop: SiteSettings.shared.desktop(for: url), viewport: Self.viewportScript(for: url))
    }

    /// The address of a window the page opens: true for one that may be a tab (and so a synced record). Another app's
    /// link goes where a tapped one would; the rest (`data:`, `blob:`, `javascript:`, files) goes nowhere.
    func opensTab(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "http" || scheme == "https" || url.absoluteString == "about:blank" { return true }
        if !["about", "data", "blob", "file", "content", "javascript"].contains(scheme) { openInAnotherApp(url, scheme: scheme) }
        return false
    }

    /// Only a tapped mail, phone or message link goes without a question. A page never reaches Melon's own links.
    private func openInAnotherApp(_ url: URL, scheme: String) {
        let rule = ExternalLink.action(scheme: scheme, tapped: true)
        guard rule != .ignore else { return }
        let link = ["url": url.absoluteString, "key": key]
        if rule == .open { Bridge.host("web.openExternal", link); return }
        guard !askingToOpenApp else { return }
        askingToOpenApp = true
        Task {
            let prompt = SitePrompt.openInAnotherApp(scheme: scheme == "intent" ? "app" : scheme, host: self.url?.host() ?? "")
            if await PageDialogs.choose(prompt) != nil { Bridge.host("web.openExternal", link) }
            askingToOpenApp = false
        }
    }

    // MARK: Scrolling and the toolbar

    func scrolled(_ sample: ToolbarGestures.ScrollSample) {
        let next = ToolbarGestures.Scroll.next(chrome, sample)
        if next != chrome { chrome = next }
    }

    func touchBegan() { swipeHandled = false }

    /// A finger's travel over the page: it moves the bar even on a page that can't scroll.
    func swiped(dx: Double, dy: Double, scrolled: Bool) {
        guard !swipeHandled, let next = ToolbarGestures.Swipe.next(chrome, dx: dx, dy: dy, scrolled: scrolled) else { return }
        swipeHandled = true
        if next != chrome { chrome = next }
    }

    // MARK: Permissions

    func decide(_ needed: [SitePermission], origin: SiteOrigin) async -> Bool {
        await gate.decide(needed, page: url, origin: origin, isPrivate: ref.isPrivate, asking: self)
    }

    func siteURL(_ origin: SiteOrigin) -> URL? { SitePermissionGate.siteURL(page: url, origin: origin) }
}

extension WebPage: SitePermissionAsking {
    func ask(_ what: [SitePermission], host: String, inside: String?) async -> SiteChoice {
        let answer = await PageDialogs.choose(.permission(what, host: host, inside: inside))
        return answer == "Allow Once" ? .once : answer == "Always Allow" ? .always : .deny
    }

    func askAgain(_ what: [SitePermission], host: String) async -> Bool {
        await PageDialogs.choose(.blocked(what, host: host)) != nil
    }

    func turnedOff(_ needed: [SitePermission]) async -> [String] {
        struct Request: Encodable { var names: [String] }
        struct Answer: Decodable { var off: [String] }
        let system = needed.filter { [.camera, .microphone, .location, .notifications].contains($0) }
        guard !system.isEmpty else { return [] }
        let answer: Answer? = try? await Bridge.ask("web.systemPermissions", Request(names: system.map(\.rawValue)))
        return (answer?.off ?? system.map(\.rawValue)).compactMap { SitePermission(rawValue: $0)?.title }
    }

    func explainTurnedOff(_ titles: [String], host: String) {
        Task {
            if await PageDialogs.choose(.turnedOff(titles, host: host)) != nil { Bridge.host("web.openAppSettings") }
        }
    }
}

/// The app's own questions about a page, as Material dialogs.
enum PageDialogs {
    private struct Request: Encodable {
        var title: String
        var message: String
        var cancel: String
        var actions: [String]
        var preferred: String?
    }

    /// The button pressed, or nil for the cancel one.
    static func choose(_ prompt: SitePrompt) async -> String? {
        struct Answer: Decodable { var choice: String? }
        let request = Request(title: prompt.title, message: prompt.message, cancel: prompt.cancel, actions: prompt.actions,
                              preferred: prompt.preferred)
        let answer: Answer? = try? await Bridge.ask("web.dialog", request)
        return answer?.choice
    }
}
