import Foundation
import MelonKit
import Observation

/// The Swift side of the web pages, toolbar, address entry, history, favorites, downloads, archive, reader and page options: its topics and actions.
enum BrowserFeature {
    static func register() {
        BrowserPageFeature.register()
        BrowserAddressFeature.register()
        BrowserLibraryFeature.register()
    }
}

/// The web pages: what Kotlin's WebViews report, and what the browser screen and its toolbar show (`web.page`).
enum BrowserPageFeature {
    private struct Key: Decodable { var key: String }

    private struct StateReport: Decodable {
        var key: String
        var gen: Int
        var url: String?
        var title: String
        var canGoBack: Bool
        var canGoForward: Bool
        var isLoading: Bool
        var progress: Double
    }

    private struct Visit: Decodable { var key: String; var gen: Int; var url: String; var title: String }
    private struct Failed: Decodable { var key: String; var gen: Int; var url: String; var kind: WebPage.LoadFailure; var code: String }
    private struct Gen: Decodable { var key: String; var gen: Int }
    private struct Opened: Decodable { var key: String; var url: String }

    private struct Navigation: Decodable { var key: String; var url: String; var mainFrame: Bool; var tapped: Bool }
    private struct History: Decodable { var key: String; var url: String }

    private struct Scroll: Decodable { var key: String; var y: Double; var dy: Double; var maxY: Double; var isScrollable: Bool }
    private struct Swipe: Decodable { var key: String; var dx: Double; var dy: Double; var scrolled: Bool }

    private struct Origin: Decodable {
        var scheme: String
        var host: String
        var port: Int
        var value: SiteOrigin { SiteOrigin(scheme: scheme, host: host, port: port) }
    }

    private struct PageFrame: Decodable { var key: String; var frame: String }
    private struct Media: Decodable { var key: String; var kinds: [String]; var origin: Origin }

    private struct PageMessage: Decodable {
        var key: String
        var kind: String
        var origin: Origin
        var title: String?
        var body: String?
        var tag: String?
    }

    private struct DownloadStart: Decodable {
        var key: String
        var url: String
        var filename: String
        var mimeType: String
        var userAgent: String
        var length: Int64
    }

    private struct Touch: Decodable {
        var startX: Double
        var width: Double
        var dx: Double
        var dy: Double
        var restedFor: Double
        var touchCount: Int
        var canGoBack: Bool
        var canGoForward: Bool
        var pageScrollsLeft: Bool
        var pageScrollsRight: Bool
        var isZoomed: Bool
        var started: Bool
        var claimed: Bool
        var moved: Bool
        var consumed: Bool
        var waited: Double
    }

    private struct Judgement: Encodable {
        /// "undecided", "refuse", "take" or "wait".
        var kind: String
        var back = false
    }

    private struct Move: Decodable { var dx: Double; var width: Double; var back: Bool; var velocity: Double? }
    private struct Placement: Encodable { var offset: Double; var progress: Double; var armed: Bool; var commit: Bool; var parallax = PageSwipe.parallax }

    struct Ref: Decodable {
        var kind: String
        var id: String

        var tab: TabRef {
            switch kind {
            case "phone": .phone(id)
            case "private": .privateTab(id)
            default: .synced(id)
            }
        }
    }

    private struct Offset: Decodable { var offset: Int }
    private struct Chrome: Decodable { var key: String; var collapsed: Bool }
    private struct Picture: Decodable { var key: String; var id: String; var data: String; var persist: Bool }

    struct PageState: Encodable {
        var key: String
        var gen: Int
        var url: String?
        var host: String
        /// The address as the field shows it (host and path).
        var display: String
        var title: String
        var progress: Double
        var isLoading: Bool
        var canGoBack: Bool
        var canGoForward: Bool
        var hasOpener: Bool
        var collapsed: Bool
        var secure: Bool
        var isPrivate: Bool
        /// A synced tab pointing at its computer's own machine: shown instead of loading it.
        var blocked: String?
        var computer: String
        var error: String?
        var zoom: Double
        var desktop: Bool
        var isFavorite: Bool
        var hasPrevious: Bool
        var hasNext: Bool
        /// The bar's tint in a synced Space (or private); none on This Phone.
        var tint: ThemeState?
        var accent: UInt32
        var tabsLabel: String
        var padLayout: Bool
    }

    static var model: AppModel { AppHost.model! }

    /// The live page of a WebView's key, if it still is that one.
    private static func page(_ key: String, _ gen: Int? = nil) -> WebPage? {
        guard let ref = WebPage.ref(forKey: key), let page = model.livePage(ref), gen == nil || page.generation == gen else { return nil }
        return page
    }

    private static func state(_ ref: TabRef) -> PageState? {
        let model = model
        guard model.exists(ref) || model.livePage(ref) != nil else { return nil }
        let page = model.page(for: ref)
        let scheme: ColorScheme = AppHost.system.dark ? .dark : .light
        let active = model.theme(for: model.activeSpaceId, system: scheme)
        let tint: SpaceTheme? = ref.isPrivate ? .privateBrowsing : (model.phone.settings.tintBrowserChrome && ref.isSynced ? active : nil)
        var computer = L("your computer")
        if case .synced(let id) = ref, let tab = model.directory.tab(id: id), let space = model.directory.space(id: tab.spaceId) {
            computer = model.directory.place(of: space).subject
        }
        let count = model.tabCount(spaceId: model.spaceId(of: ref))
        return PageState(
            key: page.key, gen: page.generation, url: page.url?.absoluteString, host: page.displayHost,
            display: URLInput.display(page.url), title: page.title, progress: page.progress, isLoading: page.isLoading,
            canGoBack: page.canGoBack, canGoForward: page.canGoForward, hasOpener: page.opener != nil,
            collapsed: page.chrome == .collapsed, secure: page.url?.scheme == "https", isPrivate: ref.isPrivate,
            blocked: page.blockedHostLocalURL?.absoluteString, computer: computer, error: page.lastError, zoom: page.zoom,
            desktop: page.desktopSite, isFavorite: page.url.map { model.phone.isFavorite($0.absoluteString) } ?? false,
            hasPrevious: model.neighbor(by: -1) != nil, hasNext: model.neighbor(by: 1) != nil, tint: tint.map(ThemeState.init),
            accent: ThemeState(active).accent, tabsLabel: LN(count, "Spaces and tabs, {count} tab", "Spaces and tabs, {count} tabs"),
            padLayout: model.padLayout)
    }

    static func register() {
        Bridge.topic("web.page") { (p: Ref) in state(p.tab) }
        Bridge.action("web.show") { (p: Ref) in model.page(for: p.tab).loadIfNeeded(model.url(for: p.tab)) }

        // What the WebView reports.
        Bridge.action("web.state") { (p: StateReport) in
            page(p.key, p.gen)?.state(url: p.url.flatMap(URL.init(string:)), title: p.title, canGoBack: p.canGoBack,
                                      canGoForward: p.canGoForward, isLoading: p.isLoading, progress: p.progress)
        }
        Bridge.action("web.committed") { (p: Visit) in
            if let url = URL(string: p.url) { page(p.key, p.gen)?.committed(url: url, title: p.title) }
        }
        Bridge.action("web.finished") { (p: Visit) in
            if let url = URL(string: p.url) { page(p.key, p.gen)?.finished(url: url, title: p.title) }
        }
        Bridge.action("web.failed") { (p: Failed) in
            if let url = URL(string: p.url) { page(p.key, p.gen)?.failed(url: url, kind: p.kind, code: p.code) }
        }
        Bridge.action("web.gone") { (p: Gen) in page(p.key, p.gen)?.crashed() }
        // The picture of a tab asked for with "web.snapshot" (unless the tab has been closed since).
        Bridge.action("web.snapshot.taken") { (p: Picture) in
            guard let ref = WebPage.ref(forKey: p.key), model.exists(ref), let data = Data(base64Encoded: p.data) else { return }
            model.snapshots.put(data, for: p.id, persist: p.persist)
        }

        // Decided on the spot.
        Bridge.immediate("web.navigate") { (p: Navigation) -> WebPage.Verdict in
            guard let page = page(p.key), let url = URL(string: p.url) else { return WebPage.Verdict(action: "load") }
            return page.navigate(to: url, mainFrame: p.mainFrame, tapped: p.tapped)
        }
        Bridge.immediate("web.version") { (p: History) -> WebPage.Command? in
            guard let page = page(p.key), let url = URL(string: p.url) else { return nil }
            return page.version(of: url)
        }
        Bridge.immediate("web.swipe.judge") { (p: Touch) -> Judgement in
            let touch = PageSwipe.Touch(startX: p.startX, width: p.width, dx: p.dx, dy: p.dy, restedFor: p.restedFor,
                                        touchCount: p.touchCount, canGoBack: p.canGoBack, canGoForward: p.canGoForward,
                                        pageScrollsLeft: p.pageScrollsLeft, pageScrollsRight: p.pageScrollsRight,
                                        isZoomed: p.isZoomed, edgeSwipeEnabled: true)
            let report = PageSwipe.Report(started: p.started, claimed: p.claimed, moved: p.moved, consumed: p.consumed)
            return switch PageSwipe.judge(touch, report: report, waited: p.waited) {
            case .undecided: Judgement(kind: "undecided")
            case .refuse: Judgement(kind: "refuse")
            case .take(let step): Judgement(kind: "take", back: step == .back)
            case .wait(let step): Judgement(kind: "wait", back: step == .back)
            }
        }
        Bridge.immediate("web.swipe.move") { (p: Move) -> Placement in
            let step: PageSwipe.Step = p.back ? .back : .forward
            return Placement(offset: PageSwipe.offset(dx: p.dx, step: step), progress: PageSwipe.progress(dx: p.dx, width: p.width, step: step),
                             armed: PageSwipe.isArmed(dx: p.dx, width: p.width, step: step),
                             commit: PageSwipe.shouldCommit(dx: p.dx, velocity: p.velocity ?? 0, width: p.width, step: step))
        }

        // Scrolling moves the toolbar.
        Bridge.action("web.scroll") { (p: Scroll) in
            page(p.key)?.scrolled(.init(y: p.y, dy: p.dy, maxY: p.maxY, isScrollable: p.isScrollable))
        }
        Bridge.action("web.touch") { (p: Key) in page(p.key)?.touchBegan() }
        Bridge.action("web.swiped") { (p: Swipe) in page(p.key)?.swiped(dx: p.dx, dy: p.dy, scrolled: p.scrolled) }
        Bridge.action("web.chrome") { (p: Chrome) in
            guard let page = page(p.key) else { return }
            if p.collapsed { Haptics.tap() }
            page.chrome = p.collapsed ? .collapsed : .full
        }

        // New windows, downloads, permissions.
        // An app link that opened no app: its web address, in the page that asked.
        Bridge.action("web.fallback") { (p: History) in
            if let url = URL(string: p.url) { page(p.key)?.load(url) }
        }
        Bridge.action("web.openWindow") { (p: Opened) in
            guard let page = page(p.key), let url = URL(string: p.url), page.opensTab(url) else { return }
            page.host?.page(page, openInNewTab: url)
            if let opened = model.currentRef, opened != page.ref { model.livePage(opened)?.opener = page.ref }
        }
        Bridge.action("web.download") { (p: DownloadStart) in
            guard let page = page(p.key) else { return }
            let source = URL(string: p.url)
            let web = source?.scheme == "http" || source?.scheme == "https"
            let download = WebDownload(url: p.url, filename: p.filename, mimeType: p.mimeType, userAgent: p.userAgent,
                                       profile: page.profile, referer: page.url?.absoluteString,
                                       host: web ? source?.host() : page.url?.host(), expected: max(0, p.length))
            page.host?.page(page, didStart: download)
        }
        Bridge.query("web.permission") { (p: Media) -> Bool in
            guard let page = page(p.key) else { return false }
            return await page.decide(p.kinds.compactMap(SitePermission.init(rawValue:)), origin: p.origin.value)
        }
        /// An alert, confirm or prompt from a page: its title and, from the second on, the button that stops them. Null once stopped.
        Bridge.query("web.dialog") { (p: PageFrame) -> JSON in
            guard let page = page(p.key), let dialog = page.dialogs.next(frame: URL(string: p.frame), page: page.url)
            else { return .null }
            return .object(["title": .string(dialog.title), "stop": dialog.canStop ? .string(PageDialogGate.stopTitle) : .null])
        }
        Bridge.action("web.dialogStop") { (p: PageFrame) in page(p.key)?.dialogs.stop() }
        /// What site-permissions.js asks.
        Bridge.query("web.pageMessage") { (p: PageMessage) -> JSON in
            guard let page = page(p.key) else { return .bool(false) }
            let origin = p.origin.value
            let settings = SiteSettings.shared
            switch p.kind {
            case "geolocation":
                return .bool(await page.decide([.location], origin: origin))
            case "notificationState":
                let saved = settings.permission(.notifications, for: page.siteURL(origin))
                if saved == false { return .string("denied") }
                let allowed = saved == true && Bridge.sync("web.notificationsOn") != nil
                return .string(allowed ? "granted" : "default")
            case "notifications":
                return .string(await page.decide([.notifications], origin: origin) ? "granted" : "denied")
            case "notify":
                guard settings.permission(.notifications, for: page.siteURL(origin)) == true else { return .bool(false) }
                Bridge.host("web.notify", ["title": p.title ?? "", "body": p.body ?? "", "tag": p.tag ?? "", "host": origin.host])
                return .bool(true)
            default:
                return .bool(false)
            }
        }

        // The page's buttons.
        Bridge.action("web.back") { (p: Key) in back(p.key) }
        Bridge.action("web.forward") { (p: Key) in page(p.key)?.goForward() }
        Bridge.action("web.reload") { (p: Key) in page(p.key)?.reload() }
        Bridge.action("web.stop") { (p: Key) in page(p.key)?.stop() }
        Bridge.action("web.favorite") { (p: Key) in
            guard let page = page(p.key), let url = page.url else { return }
            model.phone.toggleFavorite(url: url.absoluteString, title: page.title)
            Haptics.success()
        }
        Bridge.action("web.copyLink") { (p: Key) in
            guard let url = page(p.key)?.url else { return }
            Clipboard.copy(url.absoluteString)
            Haptics.success()
        }
        Bridge.action("web.closeTab") { (p: Key) in if let ref = WebPage.ref(forKey: p.key) { model.close(ref) } }
        Bridge.action("web.private") { model.enterPrivate() }
        Bridge.action("web.downloads") { model.downloads.markSeen(); model.sheet = .downloads }
        Bridge.query("web.switchTab") { (p: Offset) -> Bool in
            let switched = model.switchTab(by: p.offset)
            if switched { Haptics.select() }
            return switched
        }

        watchPrivate()
    }

    /// Back in the page, or out of a tab another page opened.
    private static func back(_ key: String) {
        guard let page = page(key) else { return }
        if page.canGoBack { page.goBack(); return }
        guard let opener = page.opener else { return }
        model.close(page.ref)
        if model.exists(opener) { model.open(opener, touch: false) }
    }

    /// Private browsing ended: its cookies and storage go.
    private static func watchPrivate() {
        withObservationTracking { _ = model.isPrivateActive } onChange: {
            Task { @MainActor in
                if !model.isPrivateActive { Bridge.host("web.dropPrivateProfiles") }
                watchPrivate()
            }
        }
    }
}
