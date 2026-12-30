import AppKit
import WebKit

/// A tab's kind: everything is a tab — a web page, a file (code editor), or a
/// programmer tool. This first pass makes `.web` first-class (browser experience first); `.file`
/// and `.tool` reuse the same hosting seam, loading the corresponding web-app surface.
enum TabKind: String, Codable {
    case web        // a real web page
    case file       // an open file in the code editor
    case tool       // a programmer tool (terminal, git, agents, …)
}

/// Immutable-ish value snapshot of a tab's chrome state, published to the SwiftUI sidebar/toolbar.
/// The live rendering object (`WebTabHosting`) owns the id and pushes updated snapshots on change.
/// The sharing bar's words while a tab is shared (engine melon_tab_sharing.h). `shareHere` is empty on a tab that
/// can't take the share over.
struct TabShare: Equatable {
    var text: String
    var stop: String
    var shareHere: String
}

struct TabInfo: Identifiable, Equatable {
    let id: UUID
    var kind: TabKind = .web
    /// For `.tool` tabs, the tool name ("terminal", "agents", …) — set at creation, never derived from
    /// the (mutable) URL, so the sidebar favicon + tool header are always correct.
    var toolKind: String?
    /// A user-set tab name (rename); when non-nil it overrides the page/tool title.
    var customTitle: String?
    var title: String = L10n.t("New Tab")
    var url: String = ""
    var faviconURL: String?
    /// The page's own declared icons worth fetching at full size, best first (FaviconRanking); nil when it declares none.
    /// `faviconURL` (what Chromium decoded, 32 px at most) stays the instant fallback.
    var faviconCandidates: [String]?
    var isLoading: Bool = false
    var progress: Double = 0
    var canGoBack: Bool = false
    var canGoForward: Bool = false
    /// Why the page's renderer died ("crashed", "oom", "killed", …), until the next load. nil while it's alive.
    var rendererGone: String?
    /// In the Favorites grid at the top of the sidebar: always loaded, never archived.
    var pinned: Bool = false
    /// In the Space's Pinned section (Arc's pinned tabs): kept above Today, loaded when opened, never archived. Tabs in
    /// folders are in that section too.
    var listPinned: Bool = false
    /// The Space this tab belongs to (tabs are scoped per Space, §1.1). nil = the default Space.
    var spaceId: String?
    /// A Favorite shown in every Space (EverywhereFavorites): one page per Chrome profile.
    var everywhere: Bool = false
    /// This is another profile's page of the favorite `mirrorOf`; it never syncs.
    var mirrorOf: UUID?
    /// The Chrome profile this page of an everywhere favorite belongs to.
    var sharedProfile: String?
    /// The Space an everywhere favorite's sync record is filed under.
    var homeSpaceId: String?
    /// Private/incognito tab — uses an off-the-record profile (no history/cookies persisted).
    var incognito: Bool = false
    /// The sidebar folder this tab is grouped under (Arc-style), or nil if ungrouped.
    var folderId: UUID?
    /// The split group this tab belongs to. Tabs sharing a non-nil `splitId` form one split view, so the
    /// split is RESTORED when you focus any member (after switching tabs/Spaces) instead of collapsing.
    var splitId: UUID?
    /// Page is currently playing audio (tab audio dot) and whether the user muted this tab.
    var audible: Bool = false
    var muted: Bool = false
    /// The page is using the camera / microphone / screen right now (engine capture indicator).
    var capturingCamera: Bool = false
    var capturingMic: Bool = false
    var capturingScreen: Bool = false
    var tabShare: TabShare?
    var isCapturing: Bool { capturingCamera || capturingMic || capturingScreen }
    /// Hide this tab's header (address bar / tool title) so the web card fills the whole pane — for a more
    /// compact, chrome-less view. Toggled from the sidebar context menu; works for web AND native-tool tabs.
    var hideHeader: Bool = false
    /// When the tab was last in front — drives auto-archive (Arc archives tabs you leave alone).
    var lastActiveAt: Date = Date()
    /// A Favorite's or Pinned-section tab's own page (Arc's pinned URL): where it was pinned, or set with Edit Pinned
    /// Page. The tab can browse away from it; the row then shows "favicon / current title" and offers the way back, and
    /// unloading the tab (⌘W, −, Memory Saver, a relaunch) puts it back there. nil for Today tabs and tool tabs.
    var pinnedURL: String?
    /// The pinned page's title, for the row once the tab goes back (or is reset asleep) to the pinned URL.
    var pinnedTitle: String?
    /// Where the pinned URL landed the last time it was opened (a site that redirects, `/` → `/inbox`): still home.
    var pinnedLanding: String?
    /// Another device moved this tab to this address while its page was loaded here but not on screen: it loads when the
    /// tab is opened (loading it right away made sites that rewrite their own address push it back, a loop).
    var syncedURL: String?
    /// That page's name, while this one is on screen (off screen the row takes it as its title).
    var syncedTitle: String?

    /// A Favorite or a Pinned-section tab: one with a page of its own (`pinnedURL`), as Arc's pinned tabs have. A tool tab
    /// has one too (the folder Files shows, the session an agents tab shows), except the tools whose page is a live
    /// process or a one-off capture.
    var keepsHomePage: Bool {
        guard !incognito, pinned || listPinned || folderId != nil else { return false }
        switch kind {
        case .web: return true
        case .tool: return !Self.toolsWithoutHome.contains(toolKind ?? URL(string: url)?.host ?? "")
        default: return false
        }
    }
    /// Tools whose tab has no pinned page: a terminal is its shell (a second tab on the same address would share it), and
    /// a screenshot or recording editor is a one-off.
    static let toolsWithoutHome: Set<String> = ["terminal", "screenshot", "videostudio"]

    /// What makes two addresses of a tool the same page: the folder Files shows, the file the editor has open, the agent
    /// session… — not the selection, cursor line or view inside it. Tools not listed compare every key but those.
    private static let toolPageKeys: [String: Set<String>] = [
        "files": ["dir"], "editor": ["path"], "agents": ["run"], "notes": ["note"], "git": ["repo"],
    ]
    private static let toolStateKeys: Set<String> = ["sel", "line", "commit", "view", "spaceId", "theme", "sid"]

    /// Whether a tool address shows a page of its own yet (an agents tab before its session starts doesn't).
    static func toolHasPage(_ s: String) -> Bool {
        guard let c = URLComponents(string: s), c.scheme == "melon" else { return false }
        let items = c.queryItems ?? []
        switch c.host {
        case "agents": return items.contains { $0.name == "run" && !($0.value ?? "").isEmpty }
        case "notes": return items.contains { $0.name == "note" && !($0.value ?? "").isEmpty }
        default: return true
        }
    }

    /// Whether this tab is a Favorite or Pinned-section tab that browsed away from its pinned URL.
    var isAwayFromPinned: Bool {
        guard let home = pinnedURL, keepsHomePage, !url.isEmpty else { return false }
        return !TabInfo.samePage(url, home) && !(pinnedLanding.map { TabInfo.samePage(url, $0) } ?? false)
    }

    /// Two addresses of the same page: scheme (http/https), a leading "www.", a trailing "/" and the fragment don't count.
    static func samePage(_ a: String, _ b: String) -> Bool {
        func norm(_ s: String) -> String {
            guard var c = URLComponents(string: s), let host = c.host else { return s }
            if c.scheme == "melon" {
                // A tool: its kind and the keys that say which page it shows, in a fixed order.
                let keep = toolPageKeys[host]
                c.queryItems = (c.queryItems ?? [])
                    .filter { i in !(i.value ?? "").isEmpty && (keep.map { $0.contains(i.name) } ?? !toolStateKeys.contains(i.name)) }
                    .sorted { $0.name < $1.name }
                if c.queryItems?.isEmpty == true { c.queryItems = nil }
                c.path = ""; c.fragment = nil
                return c.string ?? s
            }
            c.fragment = nil
            if c.scheme == "http" { c.scheme = "https" }
            if let h = c.host?.lowercased() { c.host = h.hasPrefix("www.") ? String(h.dropFirst(4)) : h }
            if c.path.hasSuffix("/") { c.path.removeLast() }
            if c.query?.isEmpty == true { c.query = nil }
            return c.string ?? s
        }
        return norm(a) == norm(b)
    }

    /// The user's name for the tab if they gave it one, else the page's own title (which may be empty).
    var shownTitle: String {
        if let c = customTitle, !c.isEmpty { return c }
        return title
    }

    /// The title to show in chrome: a user rename wins, else the page/tool title.
    var displayTitle: String {
        if let c = customTitle, !c.isEmpty { return c }
        // A mini app that hasn't named itself yet (or was saved before it did) goes by its own name, never its address.
        if kind == .tool, CloudSync.isToolAddress(title), let tool = URLComponents(string: title)?.host, !tool.isEmpty {
            return ["agents": L10n.t("Agent"), "videostudio": L10n.t("Recording")][tool] ?? tool.capitalized
        }
        return title.isEmpty ? L10n.t("New Tab") : title
    }
}

/// The axis a split view is divided along: side-by-side columns or stacked rows.
enum SplitAxis { case horizontal, vertical }

/// A split group's saved layout — its orientation + relative pane sizes — keyed by `splitId` so it
/// survives tab switches and session restore. `axisVertical` avoids depending on SplitAxis's Codable-ness.
struct SavedSplitLayout: Codable {
    var axisVertical: Bool
    var fractions: [Double]
    /// The full layout tree (grids); when present it supersedes axisVertical/fractions on restore. Optional
    /// for backward-compat with layouts saved before grids existed.
    var tree: PaneNode.Saved?
    /// A name and an icon (an emoji) the user gave the split in the sidebar (Rename… / Change Icon…).
    var name: String? = nil
    var icon: String? = nil
}

/// One entry in a tab's back/forward session history — drives the long-press history menu.
/// `offset` is relative to the current entry: negative = back, 0 = current, positive = forward.
struct HistoryNavEntry: Equatable {
    let title: String
    let url: String
    let offset: Int
}

/// An Arc-style sidebar folder: a named, collapsible group of tabs within a Space.
struct TabFolder: Identifiable, Equatable {
    let id: UUID
    var name: String
    var spaceId: String?
    var collapsed: Bool = false
    /// The folder this one sits in; nil at the top of the Pinned section.
    var parentId: UUID? = nil
}

/// One rendered tab. Behind this protocol sit two backends, chosen at runtime by `TabFactory`:
///   • `EngineWebTab` — production: a Chromium `WebContents` from the Melon engine framework, with
///     full Web-Store MV3 extensions. Selected when the framework is present.
///   • `WKWebTab`     — a WKWebView browsing surface used until the engine framework is built; it
///     renders real top-level pages (no iframe blocking), so the whole Arc chrome is exercised for
///     real. Same protocol → swapping in Chromium is a swap, not a rewrite (§18.2).
@MainActor
protocol WebTabHosting: AnyObject {
    var info: TabInfo { get }
    /// The NSView that renders this tab's content; placed into the content area by `TabHostView`.
    var view: NSView { get }
    /// The underlying WKWebView (for the Web Extension controller to target), or nil for engine tabs.
    var underlyingWebView: WKWebView? { get }
    /// Pushed whenever the tab's chrome state (title/url/favicon/loading/back-forward) changes.
    var onChange: ((TabInfo) -> Void)? { get set }
    /// Pushed with the href of the link under the cursor ("" when none) — Arc hover preview.
    var onHover: ((String) -> Void)? { get set }
    /// Pushed when the backing CONTENT VIEW changes (e.g. entering/leaving in-tab chrome:// WebUI mode,
    /// which swaps the WebContents) so the host view re-displays this tab's `view`.
    var onViewChange: (() -> Void)? { get set }

    /// Render a Browser-dependent chrome:// page (chrome://settings, …) IN this tab, backed by the host
    /// Browser. Returns true if it took over (the caller re-displays `view`); false if unsupported.
    func enterChromeWebUI(_ url: URL) -> Bool

    func load(_ url: URL)
    func loadHTML(_ html: String, baseURL: URL?)
    func loadStartPage()
    func goBack()
    func goForward()
    func reload()
    func reloadBypassingCache()
    func stop()
    /// The tab's back/forward session history (oldest→newest), for the long-press history menu.
    func historyEntries() -> [HistoryNavEntry]
    /// Navigate to a history entry `offset` steps from the current one (negative back / positive fwd).
    func goToHistoryOffset(_ offset: Int)
    /// Before anything loads: make `urls` (oldest→newest) the session history with `index` current, and load that
    /// entry. False when it can't (then the caller loads the page itself).
    func restoreHistory(urls: [String], titles: [String], index: Int) -> Bool
    /// Mute/unmute this tab's audio + the page's security/SSL info (empty if unavailable).
    func setMuted(_ muted: Bool)
    var isMuted: Bool { get }
    func securityInfo() -> [String: Any]
    /// Whether casting (media router) is available for this tab, and a request to open the Cast picker.
    func canCast() -> Bool
    func castTab()

    var zoom: Double { get }
    func setZoom(_ z: Double)
    func setIsolatedZoom(_ z: Double)
    func find(_ text: String, forward: Bool)
    func clearFind()
    /// Run JS in the page and return the stringified result (for automation/testing).
    func evaluateJS(_ js: String, _ completion: @escaping (String?) -> Void)
    /// As `evaluateJS`, but the page sees a fresh user gesture (needed for Picture-in-Picture and similar).
    func evaluateJSWithGesture(_ js: String, _ completion: @escaping (String?) -> Void)
    /// The Space this tab is in, for its page: a tool page works in it (never the Space its URL might name).
    func setPageSpace(_ spaceId: String?)
}

extension WebTabHosting {
    /// Reload skipping the cache; a backend without one reloads normally.
    func reloadBypassingCache() { reload() }
    func evaluateJSWithGesture(_ js: String, _ completion: @escaping (String?) -> Void) { evaluateJS(js, completion) }
    /// Zoom just this page, not every page on its site; 0 hands it back to the site's zoom. Engine tabs only.
    func setIsolatedZoom(_ z: Double) {}
    func setPageSpace(_ spaceId: String?) {}
}

/// Builds the right tab backend for the current build (engine when available, else WKWebView).
@MainActor
enum TabFactory {
    static func make(id: UUID = UUID(), spaceId: String?, kind: TabKind = .web, incognito: Bool = false) -> WebTabHosting {
        if EngineBridge.shared.isAvailable {
            return EngineWebTab(id: id, spaceId: spaceId, kind: kind, incognito: incognito)
        }
        return WKWebTab(id: id, spaceId: spaceId, kind: kind, incognito: incognito)
    }

    /// Wrap an EXISTING engine WebContents view (an extension-created tab the engine already built +
    /// registered) without creating a new WebContents — used to peek extension-opened tabs while keeping
    /// their chrome.tabs id valid. Engine-only (the WKWebView fallback has no such adoption path).
    static func makeAdopting(view: NSView, id: UUID = UUID(), spaceId: String?, url: String) -> WebTabHosting {
        return EngineWebTab(adopting: view, id: id, spaceId: spaceId, url: url)
    }
}

/// Owns the set of tabs and the navigation surface for the active Space. The SwiftUI
/// chrome observes this; the AppKit `TabHostView` shows the active tab's view. Live rendering
/// objects are kept in `hosts`; `tabs` holds value snapshots for SwiftUI.
@MainActor
final class BrowserModel: ObservableObject {
    private var profilesObserver: NSObjectProtocol?

    init() {
        // Spaces (and so their profiles) load after the window: favorites of every Space are placed then.
        profilesObserver = NotificationCenter.default.addObserver(forName: SpaceProfiles.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if self?.placeEverywhere() == true { self?.persistSession() } }
        }
        deletedObserver = NotificationCenter.default.addObserver(forName: SpaceProfiles.deleted, object: nil, queue: .main) { [weak self] n in
            let space = n.object as? String
            MainActor.assumeIsolated { if let space { self?.releaseSpace(space) } }
        }
        storedObserver = NotificationCenter.default.addObserver(forName: SpaceProfiles.stored, object: nil, queue: .main) { [weak self] n in
            let stored = n.object as? Set<String>
            MainActor.assumeIsolated {
                guard let self, let stored else { return }
                for space in self.orphanSpaces(stored: stored) {
                    // Only this Mac's leftovers: no deletion goes to the account.
                    CloudSync.shared.forget(spaceId: space)
                    self.releaseSpace(space)
                }
            }
        }
    }
    private var deletedObserver: NSObjectProtocol?
    private var storedObserver: NSObjectProtocol?
    deinit {
        for o in [profilesObserver, deletedObserver, storedObserver] { if let o { NotificationCenter.default.removeObserver(o) } }
    }

    @Published private(set) var tabs: [TabInfo] = [] {
        // The sidebar asks for tabs by id hundreds of times per redraw: keep the lookups O(1) instead of scanning.
        didSet { tabIndex = Dictionary(tabs.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a }); visibleCache = nil }
    }
    private var tabIndex: [UUID: Int] = [:]
    /// `visibleTabs` and each visible tab's place among its Favorites or the other tabs, until `tabs` or the Space changes.
    private var visibleCache: (tabs: [TabInfo], place: [UUID: (index: Int, count: Int)])?
    @Published var activeTabId: UUID? {
        didSet {
            guard oldValue != activeTabId, let id = activeTabId else { return }
            // Most-recently-used order (front = current) — drives ⌃Tab's history-based switching + switcher.
            mru.removeAll { $0 == id }
            mru.insert(id, at: 0)
            if mru.count > 64 { mru.removeLast(mru.count - 64) }
            scheduleThumbnailCapture(id)   // cache a preview once it settles (off the switch hot-path)
            PermissionStore.shared.scheduleRefresh()   // a request waiting for this tab (or shown for the old one)
            autoPictureInPicture(leaving: oldValue, entering: id)
        }
    }

    /// Arc's automatic Picture in Picture: switching away from a tab whose video is playing pops the video out, and
    /// coming back puts it back. Skips videos meant to stay in the page: `playsinline` ones, muted ones (decorative
    /// loops), small ones and those that opt out (`disablePictureInPicture`). Runs after the switch, once the panes
    /// have settled, and only when the old tab is no longer on screen (a split keeps it visible).
    private func autoPictureInPicture(leaving old: UUID?, entering new: UUID) {
        guard Prefs.shared.autoPictureInPicture else { return }
        hosts[new]?.evaluateJS(Self.autoPipExitJS) { _ in }
        guard let old, old != new else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.paneOrder.contains(old), let t = self.info(old), t.kind == .web else { return }
            self.hosts[old]?.evaluateJSWithGesture(Self.autoPipEnterJS) { r in NSLog("[Melon] auto PiP: %@", r ?? "nil") }
        }
    }

    private static let autoPipEnterJS = """
    (function(){
      if (document.pictureInPictureElement || !document.pictureInPictureEnabled) return {pip:false};
      var vs = Array.prototype.filter.call(document.querySelectorAll('video'), function(v){
        return !v.paused && !v.ended && v.readyState > 2 && !v.muted && v.volume > 0 && !v.hasAttribute('playsinline')
          && !v.disablePictureInPicture && v.offsetWidth * v.offsetHeight > 200 * 120;
      });
      if (!vs.length) return {pip:false};
      vs.sort(function(a,b){ return b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight; });
      vs[0].requestPictureInPicture().then(function(){ window.__melonAutoPip = true; }).catch(function(){});
      return {pip:true};
    })()
    """
    private static let autoPipExitJS = """
    (function(){
      if (window.__melonAutoPip && document.pictureInPictureElement) document.exitPictureInPicture().catch(function(){});
      window.__melonAutoPip = false;
      return {};
    })()
    """
    /// Tab activation history, most-recent first (`mru[0]` == active). ⌃Tab steps through THIS, not the
    /// sidebar order, so it returns to the tab you were just on (like ⌘Tab between apps).
    private(set) var mru: [UUID] = []
    /// Cached content thumbnails for the ⌃Tab switcher, captured ~0.6s after a tab settles (and on open).
    var tabThumbnails: [UUID: NSImage] = [:]
    private var capturingThumbnail = false
    /// When each loading tab started, for the diagnostics trail's load times.
    private var loadStarted: [UUID: Date] = [:]
    private var thumbCaptureWork: DispatchWorkItem?

    /// Capture `id`'s preview a beat after it becomes active (so it's rendered) — debounced so rapid ⌃Tab
    /// cycling doesn't snapshot every intermediate tab, and run OUTSIDE select() so the engine's run-loop
    /// pump never re-enters a tab switch.
    private func scheduleThumbnailCapture(_ id: UUID) {
        thumbCaptureWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.activeTabId == id else { return }
            self.captureThumbnail(id)
        }
        thumbCaptureWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)
    }
    /// The tabs shown in the content area, in pane order (1…N). The focused
    /// pane is `activeTabId` (always one of these). Each pane has its OWN integrated header/address bar.
    @Published var paneOrder: [UUID] = []
    /// The window's sidebar as the pane headers need it (set by MainWindowController).
    let chromeInset = ChromeInset()

    /// Which way the panes are split: horizontal = side-by-side columns, vertical = stacked rows (Arc
    /// supports both, plus 3+ panes). Only meaningful when `paneOrder.count >= 2`.
    @Published var splitAxis: SplitAxis = .horizontal
    /// Relative pane sizes along the split axis (parallel to `paneOrder`, summing to 1). Empty = equal.
    /// Updated live by dragging the dividers between panes (resizable splits, §11).
    @Published var splitFractions: [CGFloat] = []
    /// The pane LAYOUT TREE (binary-space-partition) backing flexible grids — columns, rows, AND nested
    /// combinations (e.g. `A B / C B`). When it's nil or a single leaf the content is one pane; `paneOrder`
    /// stays the flat membership list. The tree is the source of STRUCTURE; `effectivePaneTree()` reconciles
    /// it with `paneOrder` so flat ops (which only touch paneOrder) collapse to a simple row/column.
    @Published var paneTree: PaneNode?
    /// Saved layout (the structure tree + legacy sizes/orientation) PER split group, keyed by the group's
    /// `splitId`. A split keeps its grid + pane sizes across tab switches and session restore.
    @Published var splitLayouts: [UUID: SavedSplitLayout] = [:]
    /// The active Space's accent hex (e.g. "#7AC74F"), pushed from the window controller. Drives the
    /// per-pane header tint so the address bar reads as integrated chrome matching the space frame.
    @Published var accentHex: String?

    /// True when the content is split into 2+ panes.
    var isSplit: Bool { paneOrder.count >= 2 }

    /// The Space whose tabs are currently shown. Changing it re-filters the visible tab list AND
    /// re-points the content to a tab in the new Space — the content must follow the sidebar, else
    /// switching Spaces appears to "do nothing" (the sidebar list changes but the page stays put).
    @Published var currentSpaceId: String? {
        didSet {
            visibleCache = nil
            guard oldValue != currentSpaceId else { return }
            // Remember the tab that was active in the Space we're LEAVING, so returning to it restores
            // that tab instead of jumping to the list's first tab.
            if let old = oldValue, let a = activeTabId { lastActiveTabBySpace[old] = a }
            clearSidebarSelection() // a selection belongs to the Space it was made in
            // The active Space arrives ASYNC from the Core, after the launch flow already opened the
            // initial tab(s) with spaceId == nil. The first time we learn a real Space, ADOPT those
            // unscoped tabs/folders into it — otherwise they have no Space and `visibleTabs` (now
            // strict) would hide them, and Spaces would never partition the list.
            if let sid = currentSpaceId {
                for i in tabs.indices where tabs[i].spaceId == nil { tabs[i].spaceId = sid }
                for i in folders.indices where folders[i].spaceId == nil { folders[i].spaceId = sid }
            }
            placeEverywhere()      // favorites of every Space come along, on this Space's profile
            guard !tabs.isEmpty else { return }
            // Content follows the Space: prefer the tab that was last active in THIS Space, else the
            // current active if it lives here, else this Space's first tab, else the empty state.
            let pool = visibleTabs
            let remembered = currentSpaceId.flatMap { lastActiveTabBySpace[$0] }
                .flatMap { id in pool.first(where: { $0.id == id })?.id }
            if let keepId = remembered ?? pool.first(where: { $0.id == activeTabId })?.id {
                // Wake it first: shown asleep, the content area would show the empty state for a frame (each pane
                // swap is committed at once) before select() woke it — a blank flash on every switch to a sleeping tab.
                wakeIfNeeded(keepId)
                // Restore the kept tab's split (if any) when re-entering its Space, not just one pane.
                let members = splitGroupMembers(of: keepId)
                if members.count >= 2 { wakeSplitMembers(members); paneOrder = members; restoreSplitLayout(for: keepId) }
                else { paneOrder = [keepId] }
                activeTabId = keepId
                refreshContent()
            } else if let first = pool.first {
                paneOrder = []; select(first.id)
            } else {
                // An empty Space shows the start/empty state in the content area — NOT a real "New Tab"
                // tab in the sidebar (the user opens one explicitly with ⌘T).
                paneOrder = []; activeTabId = nil; refreshContent()
            }
        }
    }
    /// Arc-style sidebar folders (named, collapsible tab groups), scoped per Space.
    @Published var folders: [TabFolder] = []
    /// URL under the cursor in the active page (Arc-style hover preview); "" when none.
    @Published var hoveredLink: String = ""

    /// The tab whose engine view this is (the engine names tabs by view).
    func tabId(showing view: NSView) -> UUID? {
        hosts.first { ($0.value as? EngineWebTab)?.isEngineView(view) == true }?.key
    }

    private var hosts: [UUID: WebTabHosting] = [:] {
        didSet { let k = Set(hosts.keys); if k != awakeTabs { awakeTabs = k } }
    }
    /// The tabs whose page is loaded (`hosts`' keys), published so the sidebar redraws a row that goes to sleep or
    /// wakes (its hover button unloads a loaded Pinned tab and removes a sleeping one).
    @Published private(set) var awakeTabs: Set<UUID> = []
    /// The live host for `id` (nil while it sleeps); for test hooks.
    func lifecycleHost(_ id: UUID) -> WebTabHosting? { hosts[id] }
    /// The last active tab per Space (keyed by spaceId), so returning to a Space restores its tab.
    private var lastActiveTabBySpace: [String: UUID] = [:]
    /// Switching to `space` to show `id`: the Space opens on it directly, rather than on its last tab first.
    func rememberFrontTab(_ id: UUID, inSpace space: String) {
        if info(id)?.spaceId == space { lastActiveTabBySpace[space] = id }
    }
    weak var hostView: TabHostView?

    /// Top-right corner of the focused pane's content card, in screen coords — the anchor for the extension
    /// popup (Chrome anchors it under the toolbar icon; Melon's extension icons live at the tab's top-right).
    var activeCardTopRight: NSPoint? {
        guard let r = hostView?.activeCardScreenRect() else { return nil }
        return NSPoint(x: r.maxX, y: r.maxY)   // AppKit y is bottom-up → maxY is the top edge
    }

    /// Stores (set by the window controller) so navigation feeds history.
    var history: HistoryStore?
    var activeSpace: (() -> String?)?
    var session: SessionStore?
    /// Every tab in this window is off the record: nothing reaches history, the session file or per-site zoom, and
    /// workspace tools (which belong to a Space) aren't available. Fixed for the window's life.
    var isPrivateWindow = false
    /// Called when a private window's last tab closes; a private window has no Space to fall back to, so it closes too.
    var onPrivateWindowEmptied: (() -> Void)?
    /// Selecting a tab of another Space switches the window to that Space (the app model owns which Space is current).
    var onSwitchSpaceForTab: ((String) -> Void)?
    /// Whether the Core socket is up. Tool tabs (`melon://<tool>`) can only load once it is; ones navigated
    /// before then are remembered in `pendingCoreTabs` and reloaded by `notifyCoreReady`.
    private(set) var coreReady = BrowserModel.coreIsUp
    /// Whether the app's Core is listening, for a window opened after it came up.
    static var coreIsUp = false
    /// The Core stopped: tool tabs loaded from now on are reloaded when it's back.
    func notifyCoreDown() { coreReady = false }
    private var pendingCoreTabs: Set<UUID> = []

    /// Recently closed tabs (url) for reopen (⇧⌘T), most-recent last.
    /// Closed tabs, newest last: the page and its back/forward history, for ⌘⇧T.
    private var closed: [ClosedTab] = []
    struct ClosedTab {
        var url: URL
        var history: [HistoryNavEntry]
    }
    var canReopenClosedTab: Bool { !closed.isEmpty }
    private var recordedURL: [UUID: String] = [:]
    /// Which page changes in a tab are a link the user followed (the omnibar learns from those, lightly).
    private var navClassifier = NavigationClassifier()
    /// Tabs whose page is loading again after sleeping: their row keeps its saved title and icon until the page has its own.
    private var waking: Set<UUID> = []

    /// A Melon start page shown for empty new tabs.
    static let startPage = URL(string: "melon://start")!

    private var now: Double { Date().timeIntervalSince1970 }

    var activeTab: TabInfo? { tabs.first { $0.id == activeTabId } }

    /// Tabs belonging to the current Space — STRICT per-Space partition (Arc). Before the Space loads
    /// from the Core (currentSpaceId == nil), show everything (only the startup tab exists then); once
    /// a Space is active, the didSet has adopted any unscoped tabs so this cleanly partitions.
    var visibleTabs: [TabInfo] { visible.tabs }

    private var visible: (tabs: [TabInfo], place: [UUID: (index: Int, count: Int)]) {
        if let visibleCache { return visibleCache }
        // No active Space yet (early startup): show only UNSCOPED tabs (the startup tab), NOT every Space's
        // tabs — otherwise all spaces' restored tabs flash in the sidebar until currentSpaceId arrives.
        let sid = currentSpaceId
        let list = tabs.filter { $0.spaceId == sid }
        var place: [UUID: (index: Int, count: Int)] = [:]
        let favorites = EverywhereFavorites.gridOrder(list.filter(\.pinned), in: tabs), others = list.filter { !$0.pinned }.map(\.id)
        for (i, id) in favorites.enumerated() { place[id] = (i, favorites.count) }
        for (i, id) in others.enumerated() { place[id] = (i, others.count) }
        let byId = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let v = (tabs: favorites.compactMap { byId[$0] } + list.filter { !$0.pinned }, place: place)
        visibleCache = v
        return v
    }

    func host(for id: UUID) -> WebTabHosting? { hosts[id] }

    /// Every loaded page in this window, with its tab's title: what has to be asked (beforeunload) before the
    /// window closes or Melon quits.
    var loadedPages: [(view: NSView, title: String)] {
        tabs.compactMap { t in hosts[t.id].map { ($0.view, t.displayTitle) } }
    }

    /// Navigate a host. `melon://start|history|settings` are NATIVE internal pages
    /// served as generated HTML (the WK URL-scheme handler doesn't apply to Chromium's WebContents, so we
    /// serve the HTML directly via loadHTML). `melon://app/…` and the per-tool origins `melon://<tool>/…`
    /// are the PORTLESS web workspace — a real engine navigation handled in-process by the engine's
    /// MelonURLLoaderFactory (relayed to the Core over a unix socket, no TCP port). Everything else is a
    /// normal web load.
    /// Chrome's built-in WebUI pages that are SAFE in Mode B. Heavyweight pages (chrome://settings,
    /// history, …) deref a (null) `Browser` during render and crash the whole app, so we ALLOWLIST the
    /// Browser-independent ones we've verified and show a notice for everything else (deny-by-default,
    /// because a crash is fatal and "looks safe" pages — like settings — proved otherwise). Extend only
    /// after verifying a page renders without crashing.
    static let safeChromeHosts: Set<String> = ["version", "flags", "password-manager", "gpu"]
    /// Gate for hosting Browser-DEPENDENT chrome:// pages (settings/history/…) via the engine's host
    /// Browser. The host now has a stub BrowserWindow (engine `MelonStubBrowserWindow`) so its tab/UI
    /// machinery doesn't deref a null window. Browser-INDEPENDENT pages above always load directly.
    static let hostBrowserDependentWebUI = true

    private func navigate(_ host: WebTabHosting, to url: URL) {
        navClassifier.shellNavigation(host.info.id)   // the page this loads isn't a link the user followed
        // Passwords live in Chrome's own manager now (one source of truth): `melon://passwords` is an alias.
        if url.scheme == "melon", url.host == "passwords", let pm = URL(string: "chrome://password-manager") {
            host.load(pm); return
        }
        if url.scheme == "melon", let h = url.host, Self.nativePages.contains(h) {
            // Perform any history management action (?remove/?clear) and render the clean page.
            // A private window's tabs have no Space: these pages show the active one's profile, as its command bar does.
            let profile = SpaceProfiles.historyProfile(host.info.spaceId ?? activeSpace?())
            let clean = MelonScheme.applyAction(url, profile: profile)
            host.loadHTML(MelonScheme.html(for: clean, profile: profile), baseURL: clean)
        } else {
            // chrome:// pages (settings/history/downloads/version/flags/…) load IN this tab like any page:
            // every web tab's WebContents now lives in a per-profile host Browser, so FindBrowserWithTab +
            // the WebUI handlers resolve — no separate window / WebUI-swap needed (just like regular Chrome).
            // A `melon://<tool>/` page can only load once the Core socket is up; if it's not yet, remember
            // the tab so `notifyCoreReady` reloads it (else the first load fails with ERR_CONNECTION_FAILED).
            if !coreReady, url.scheme == "melon", Self.isToolHost(url.host) { pendingCoreTabs.insert(host.info.id) }
            host.load(url)   // http/https · chrome://… · melon://app/… · melon://<tool>/… → the engine
        }
    }

    /// An action link on an internal page (`melon://history?remove=…`): do it and show the page again.
    func runPageAction(_ id: UUID, _ url: URL) {
        if let h = hosts[id] { navigate(h, to: url) }
    }

    /// Called when the Core socket becomes available — reload tool tabs that tried to load before then.
    func notifyCoreReady() {
        guard !coreReady else { return }
        coreReady = true
        for id in pendingCoreTabs {
            guard let h = hosts[id], let t = info(id), let u = URL(string: t.url) else { continue }
            navigate(h, to: u)
        }
        pendingCoreTabs.removeAll()
    }
    func info(_ id: UUID) -> TabInfo? {
        guard let i = tabIndex[id], tabs.indices.contains(i), tabs[i].id == id else { return nil }
        return tabs[i]
    }
    func underlyingWebView(_ id: UUID) -> WKWebView? { hosts[id]?.underlyingWebView }

    /// Notify the Web Extension controller of tab events (no-op pre-15.4).
    private func extOpened(_ id: UUID)  { if #available(macOS 15.4, *) { WebExtensionsManager.shared.tabOpened(id) } }
    private func extClosed(_ id: UUID)  { if #available(macOS 15.4, *) { WebExtensionsManager.shared.tabClosed(id) } }
    private func extActivated(_ id: UUID, _ prev: UUID?) { if #available(macOS 15.4, *) { WebExtensionsManager.shared.tabActivated(id, previous: prev) } }
    private func extChanged(_ id: UUID) { if #available(macOS 15.4, *) { WebExtensionsManager.shared.tabChanged(id) } }

    // MARK: - Tab lifecycle

    /// Build a live host for `id` and wire its callbacks (shared by newTab + hibernation wake-up).
    private func makeHost(id: UUID, spaceId: String?, kind: TabKind, incognito: Bool) -> WebTabHosting {
        let host = TabFactory.make(id: id, spaceId: spaceId, kind: kind, incognito: incognito)
        host.onChange = { [weak self] info in self?.apply(info) }
        host.onHover = { [weak self] href in self?.hoveredLink = href }
        host.onViewChange = { [weak self] in self?.refreshContent() }
        return host
    }

    /// The Core's TCP origin — still used by NATIVE shell components that talk to the Core via
    /// URLSession (screenshot/clip stash, the Swift RPC client), which can't ride the portless
    /// `melon://` scheme. Web tool tabs use `toolURL` (below) instead.
    static var corePort: Int { Int(ProcessInfo.processInfo.environment["MELON_PORT"] ?? "") ?? 8787 }

    /// The melon:// hosts that are WORKSPACE TOOLS (Core-served single-pane web apps) — each tool gets its
    /// OWN ORIGIN (`melon://terminal/`, `melon://editor/`, …), which the engine relays to the Core as an
    /// UNFORGEABLE identity for capability gating (capabilities.ts). Distinct from the NATIVE internal pages
    /// (`nativePages`) served as generated HTML by MelonScheme.
    static let toolKinds: Set<String> = [
        "terminal", "agents", "editor", "files", "git", "notes", "tasks",
        "search", "activity", "screenshot", "videostudio", "preview", "docs", "logs",
    ]
    /// Internal pages served as generated HTML (NOT the Core) — see MelonScheme.
    static let nativePages: Set<String> = ["start", "history", "settings"]

    static func isToolHost(_ host: String?) -> Bool { host.map { toolKinds.contains($0) } ?? false }

    /// The tool kind a URL denotes — from the per-tool origin host (`melon://terminal/`) or the older
    /// `melon://app/?tool=`. nil if the URL is not a tool URL: only `melon:` can be one, so no website's address
    /// (`https://…/?tool=git`) is ever opened as a tool.
    static func toolKind(for string: String) -> String? {
        guard let comps = URLComponents(string: string), comps.scheme?.lowercased() == "melon", let host = comps.host else { return nil }
        if toolKinds.contains(host) { return host }
        guard host == "app", let kind = comps.queryItems?.first(where: { $0.name == "tool" })?.value, toolKinds.contains(kind) else { return nil }
        return kind
    }

    /// The agent run an agents tab shows (`melon://agents/?run=<id>`, kept in the URL by the pane), if any.
    static func agentRunId(for string: String) -> String? {
        guard toolKind(for: string) == "agents", let comps = URLComponents(string: string) else { return nil }
        return comps.queryItems?.first(where: { $0.name == "run" })?.value.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Web tool tabs load over the PORTLESS per-tool `melon://<kind>/` scheme: the engine's in-process
    /// MelonURLLoaderFactory serves them by relaying to the Core over a unix socket (no TCP port for the
    /// web workspace). `window.location.origin` inside a tool is then `melon://<kind>`, so the web client's
    /// fetch transport + `window.open(toolURL(...))` resolve back to the same portless per-tool origin, and
    /// the Core can gate that tool's capabilities by its (unforgeable) origin.
    /// Query keys of a tool URL the shell supplies itself (see `toolURL`).
    static let shellToolKeys: Set<String> = ["spaceId", "theme"]

    static func toolURL(_ kind: String, params: [String: String] = [:]) -> URL {
        var comps = URLComponents()
        comps.scheme = "melon"; comps.host = kind; comps.path = "/"
        // The Space and theme are the tab's (its page context), never the URL's: a URL can't open one Space's tool in
        // another. Older saved URLs carry them; they're dropped here.
        let items = params.filter { !Self.shellToolKeys.contains($0.key) }.sorted { $0.key < $1.key }
            .map { URLQueryItem(name: $0.key, value: $0.value) }
        comps.queryItems = items.isEmpty ? nil : items
        return comps.url!
    }

    /// Open a workspace TOOL (terminal · agent · editor · files · screenshot · git · …) as a NATIVE tab
    /// — it loads the Core-served single-pane web app,
    /// which connects back to the Core. `params` are passed through to the pane (path, command, …).
    @discardableResult
    func newToolTab(_ kind: String, params: [String: String] = [:], activate: Bool = true, id: UUID? = nil) -> UUID {
        if isPrivateWindow { return newTab(activate: activate) }
        var p = params
        // Terminals get a STABLE session id baked into the URL so their scrollback can be revived on
        // reopen (the URL is what session-restore persists). A restored terminal already carries its sid.
        if kind == "terminal", p["sid"] == nil { p["sid"] = UUID().uuidString }
        let id = newTab(url: Self.toolURL(kind, params: p), kind: .tool, activate: activate, id: id)
        if let idx = tabs.firstIndex(where: { $0.id == id }) { tabs[idx].toolKind = kind }
        return id
    }

    /// Rename a tab (user-set title). Pass nil/empty to clear back to the page/tool title.
    /// Renames an agent conversation (thread id, title); answers whether it took.
    var onRenameAgent: ((_ threadId: String, _ title: String, _ done: @escaping (Bool) -> Void) -> Void)?

    /// Agent tabs named before renaming reached the conversation (or while it couldn't: an older server, a link that was
    /// down) carry their name over now, so the session has it everywhere (its list, the phone, Claude Code), not only the
    /// tab. Each tab clears its own name once the conversation took it.
    func pushAgentTabNames() {
        for t in tabs where t.kind == .tool && (t.toolKind ?? Self.toolKind(for: t.url)) == "agents" {
            if let name = t.customTitle, !name.isEmpty, Self.agentRunId(for: t.url) != nil { renameTab(t.id, to: name) }
        }
    }

    func renameTab(_ id: UUID, to name: String) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        tabs[idx].customTitle = trimmed.isEmpty ? nil : trimmed
        shareDefinition(of: id)
        persistSession()
        // An agent tab names its conversation: the session takes the name (on every device), and the tab then follows
        // the conversation's title. If the rename doesn't take, the tab keeps its own name.
        if !trimmed.isEmpty, let thread = Self.agentRunId(for: tabs[idx].url), let rename = onRenameAgent {
            rename(thread, trimmed) { [weak self] ok in
                guard ok, let self, let i = self.tabs.firstIndex(where: { $0.id == id }), self.tabs[i].customTitle == trimmed else { return }
                self.tabs[i].customTitle = nil
                self.tabs[i].title = trimmed
                self.persistSession()
            }
        }
    }

    /// Show/hide a tab's header (address bar / tool title) — a compact, chrome-less card when hidden.
    func toggleHeader(_ id: UUID) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[idx].hideHeader.toggle()
        persistSession()
        if paneOrder.contains(id) || activeTabId == id { refreshContent() }
    }

    @discardableResult
    func newTab(url: URL? = nil, kind: TabKind = .web, activate: Bool = true, incognito: Bool = false, id preferredId: UUID? = nil,
                fromLink: Bool = false, restoring history: (urls: [String], titles: [String], index: Int)? = nil) -> UUID {
        // A per-tool origin URL (`melon://terminal/…`) — or a legacy `melon://app/?tool=X` — is ALWAYS a
        // native web-view tool tab, no matter which path opened it (window.open, context menu, session
        // restore, a plain newTab call) — never a regular web tab.
        if kind == .web, let u = url, u.scheme == "melon",
           let tool = Self.toolKind(for: u.absoluteString), !tool.isEmpty,
           let comps = URLComponents(url: u, resolvingAgainstBaseURL: false) {
            var params: [String: String] = [:]
            for it in comps.queryItems ?? [] where it.name != "tool" { if let v = it.value { params[it.name] = v } }
            return newToolTab(tool, params: params, activate: activate, id: preferredId)
        }
        // A restored tab keeps its id, so sync and anything else keyed by it survives a relaunch.
        let id = preferredId.flatMap { p in tabs.contains(where: { $0.id == p }) ? nil : p } ?? UUID()
        let host = makeHost(id: id, spaceId: currentSpaceId, kind: kind, incognito: incognito || isPrivateWindow)
        hosts[id] = host
        // Insert just after the active tab (Arc/Chrome behavior), else append. A tab opened from a link, in the background
        // or not, goes right under the tab it was opened from.
        if fromLink, let at = linkInsertIndex(for: id) {
            tabs.insert(host.info, at: at)
        } else if activate, let aid = activeTabId, let ai = tabs.firstIndex(where: { $0.id == aid }) {
            tabs.insert(host.info, at: ai + 1)
        } else {
            tabs.append(host.info)
        }
        // A reopened tab gets its old history back (the engine loads its current entry); otherwise its page loads.
        if let h = history, host.restoreHistory(urls: h.urls, titles: h.titles, index: h.index) {
            if let i = tabs.firstIndex(where: { $0.id == id }), let u = url { tabs[i].url = u.absoluteString }
        } else {
            navigate(host, to: url ?? Self.startPage)
        }
        extOpened(id)
        if activate { select(id); A11y.announce(L10n.t("New tab opened")) }
        persistSession()
        return id
    }

    /// Tabs opened from links in a row stay in the order they were opened, right under the tab they came from: (the tab in
    /// front, the ones opened from it so far).
    private var linkChain: (anchor: UUID, ids: [UUID]) = (UUID(), [])

    /// Where a tab opened from a link goes, and notes it as opened from the tab in front. Under a Favorite or Pinned tab it
    /// is the top of the Space's list; past the rest of a split the tab is in.
    private func linkInsertIndex(for id: UUID) -> Int? {
        guard let aid = activeTabId, let a = tabs.firstIndex(where: { $0.id == aid }) else { return nil }
        if linkChain.anchor != aid { linkChain = (aid, []) }
        linkChain.ids.removeAll { cid in !tabs.contains { $0.id == cid } }
        let anchor = tabs[a]
        var i = a + 1
        if anchor.pinned || anchor.listPinned {
            i = tabs.firstIndex { $0.spaceId == anchor.spaceId && !$0.pinned && !$0.listPinned } ?? tabs.count
        } else if let g = anchor.splitId {
            while i < tabs.count, tabs[i].splitId == g { i += 1 }
        }
        while i < tabs.count, linkChain.ids.contains(tabs[i].id) { i += 1 }
        linkChain.ids.append(id)
        return i
    }

    /// A tab is "hibernated" when its favorite (TabInfo) still exists but its live host was torn down
    /// (⌘W on a pinned tab — close the view, keep the favorite). Re-creates the host on demand.
    private func wakeIfNeeded(_ id: UUID) {
        // Memory Saver unloaded a Favorite or Pinned tab that had browsed away (in place: the page would come back where
        // it was). Unloading puts such a tab back on its own page, so it starts over there instead.
        if let h = hosts[id], info(id)?.isAwayFromPinned == true, EngineBridge.shared.engine?.isViewDiscarded?(h.view) == true {
            dropHost(id)
            resetToHomePage(id)
        }
        guard hosts[id] == nil, let t = info(id) else { return }
        let host = makeHost(id: id, spaceId: t.spaceId, kind: t.kind, incognito: t.incognito)
        hosts[id] = host
        if !t.url.isEmpty { waking.insert(id) }
        if let home = t.pinnedURL, TabInfo.samePage(t.url, home) { goingHome[id] = false }
        navigate(host, to: URL(string: t.url) ?? Self.startPage)
        extOpened(id)
    }

    func duplicate(_ id: UUID) {
        guard let t = tabs.first(where: { $0.id == id }), let u = URL(string: t.url) else { return }
        newTab(url: u)
    }
    /// Whether a tab has a link to copy or share: a web page does; a Melon tool doesn't (its page takes its Space from
    /// its tab, so its address means nothing elsewhere, and it isn't shown).
    func hasShareableLink(_ id: UUID) -> Bool {
        guard let t = info(id) else { return false }
        return t.kind != .tool && !t.url.isEmpty && !t.url.hasPrefix("melon:")
    }

    func copyLink(_ id: UUID) {
        guard hasShareableLink(id), let t = tabs.first(where: { $0.id == id }) else { return }
        NSPasteboard.general.copyURL(t.url)
    }
    /// Close the Space's Today tabs but this one: Favorites, Pinned tabs, folders and other Spaces stay.
    func closeOthers(_ id: UUID) {
        closeTabsFromSidebar(visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil && $0.id != id }.map(\.id))
    }

    /// Close the sidebar tab whose engine view is `view` — used when a tab's WebContents asks to close
    /// itself (a page's window.close(), or an extension's chrome.tabs.remove on a regular tab). The engine
    /// relays the view; we map it back to the owning tab and close it the normal way (which tears the
    /// WebContents down, completing the renderer/extension's close request).
    func closeTabHostingEngineView(_ view: NSView) {
        if let id = hosts.first(where: { $0.value.view === view })?.key { closeTab(id) }
    }

    /// Focus the split pane whose engine view is `view` — the engine relays this when the user clicks
    /// INSIDE a webview, so clicking page content (not just the address bar) focuses that pane. A no-op
    /// if the view isn't a currently-visible pane (focusPane self-guards when it's already active).
    /// The tab whose engine view is `view`, if it's in this window.
    func tabId(hostingEngineView view: NSView) -> UUID? { hosts.first(where: { $0.value.view === view })?.key }

    func focusPaneHostingEngineView(_ view: NSView) {
        guard let id = hosts.first(where: { $0.value.view === view })?.key, paneOrder.contains(id) else { return }
        focusPane(id)
    }

    /// Blank tabs (start page) whose Space doesn't exist join the current Space. Only blank ones: a real page with an
    /// unknown Space may be a synced tab whose Space hasn't arrived yet.
    func adoptBlankOrphans(knownSpaces: Set<String>) {
        guard let sid = currentSpaceId, knownSpaces.contains(sid) else { return }
        var changed = false
        for i in tabs.indices {
            guard let s = tabs[i].spaceId, !knownSpaces.contains(s) else { continue }
            let u = tabs[i].url
            guard u.isEmpty || u.hasPrefix(Self.startPage.absoluteString) || u.hasPrefix("data:") else { continue }
            tabs[i].spaceId = sid
            changed = true
        }
        guard changed else { return }
        if activeTabId == nil || !visibleTabs.contains(where: { $0.id == activeTabId }) { activeTabId = visibleTabs.last?.id }
        if let a = activeTabId, paneOrder.isEmpty { paneOrder = [a] }
        refreshContent()
        persistSession()
    }

    /// A tool page shown in Little Melon becoming a tool tab, live (no reload: the terminal, agent or editor keeps its
    /// state).
    @discardableResult
    func adoptToolHost(_ host: WebTabHosting, kind: String, activate: Bool = true) -> UUID {
        let id = adoptHost(host, id: host.info.id, activate: activate)
        if let i = tabs.firstIndex(where: { $0.id == id }) {
            tabs[i].kind = .tool
            tabs[i].toolKind = kind
        }
        persistSession()
        return id
    }

    /// Take a live page built outside the tab strip (a Quick Ask answer) into it as a regular tab — same WebContents,
    /// no reload. `host` must have been made with `id` (TabFactory.make(id:)) and be detached from its old superview.
    @discardableResult
    func adoptHost(_ host: WebTabHosting, id: UUID, activate: Bool = true) -> UUID {
        host.onChange = { [weak self] info in self?.apply(info) }
        host.onHover = { [weak self] href in self?.hoveredLink = href }
        host.onViewChange = { [weak self] in self?.refreshContent() }
        hosts[id] = host
        var info = host.info
        info.spaceId = info.spaceId ?? currentSpaceId
        if let aid = activeTabId, let ai = tabs.firstIndex(where: { $0.id == aid }) {
            tabs.insert(info, at: ai + 1)
        } else {
            tabs.append(info)
        }
        if activate { select(id) }
        persistSession()
        return id
    }

    /// Adopt an EXTENSION-created tab (chrome.tabs.create on an http(s) URL) as a REGULAR sidebar tab —
    /// wrapping the engine view the engine already built (so the tab id stays valid), inserted after the
    /// active tab and focused. (chrome-extension:// URLs take the Little-Melon peek path instead.)
    @discardableResult
    func adoptEngineViewAsTab(view: NSView, url: String, activate: Bool = true, fromLink: Bool = false) -> UUID {
        let id = UUID()
        let host = TabFactory.makeAdopting(view: view, id: id, spaceId: currentSpaceId, url: url)
        host.onChange = { [weak self] info in self?.apply(info) }
        host.onHover = { [weak self] href in self?.hoveredLink = href }
        host.onViewChange = { [weak self] in self?.refreshContent() }
        hosts[id] = host
        if fromLink, let at = linkInsertIndex(for: id) {
            tabs.insert(host.info, at: at)
        } else if let aid = activeTabId, let ai = tabs.firstIndex(where: { $0.id == aid }) {
            tabs.insert(host.info, at: ai + 1)
        } else {
            tabs.append(host.info)
        }
        if activate { select(id) }
        persistSession()
        return id
    }

    /// A Claude artifact (claude.ai/public/artifacts/…, claude.ai/artifacts/…, claude.site, *.claudeusercontent.com):
    /// opened beside what you're doing rather than over it.
    nonisolated static func isClaudeArtifact(_ url: String) -> Bool {
        guard let u = URL(string: url), let host = u.host?.lowercased(), u.scheme == "https" else { return false }
        if host == "claude.ai" || host == "www.claude.ai" { return u.path.contains("/artifacts/") }
        return host == "claude.site" || host.hasSuffix(".claude.site") || host.hasSuffix(".claudeusercontent.com")
    }

    /// Select a tab from the sidebar: if it's already one of the visible split panes, just focus it
    /// (keep the split); otherwise NAVIGATE to it as a single full pane, collapsing any split. Clicking
    /// a sidebar tab must NOT silently swap it into a split slot (that was the confusing split bug).
    /// Wakes a hibernated (closed-but-kept) pinned tab.
    /// Visible tabs (current Space) in MRU order — front is the active tab; never-activated tabs trail in
    /// sidebar order. Drives the ⌃Tab switcher's row.
    /// ⌃Tab's list: the recent tabs of every Space in this window, most recent first, then the rest of this Space's.
    func mruSwitcherTabs() -> [TabInfo] {
        let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var out: [TabInfo] = []
        var seen = Set<UUID>()
        for id in mru { if let t = byId[id], seen.insert(id).inserted { out.append(t) } }
        for t in visibleTabs where seen.insert(t.id).inserted { out.append(t) }
        return out
    }

    func mruVisibleTabs() -> [TabInfo] {
        let vis = visibleTabs
        let byId = Dictionary(vis.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var out: [TabInfo] = []
        var seen = Set<UUID>()
        for id in mru { if let t = byId[id], !seen.contains(id) { out.append(t); seen.insert(id) } }
        for t in vis where !seen.contains(t.id) { out.append(t) }
        return out
    }

    /// Snapshot a tab's content into the thumbnail cache (best-effort), a beat after it becomes active. The picture
    /// arrives later; nothing waits for it.
    func captureThumbnail(_ id: UUID?) {
        // Not while the page loads: there's no frame worth keeping yet, and an older engine would wait for one with the
        // window frozen meanwhile (up to 12 s after switching to a tab that was still loading).
        guard let id, !capturingThumbnail, hostView != nil, info(id)?.isLoading != true else { return }
        capturingThumbnail = true          // covers an older engine's wait, which pumps the run loop
        defer { capturingThumbnail = false }
        hostView?.snapshotPane(id) { [weak self] img in
            if let img { self?.tabThumbnails[id] = img }
        }
    }

    func select(_ id: UUID) {
        // Another device's newer address for this tab, waiting while it was in the background: load it now.
        // (A page on screen is left alone: focusing its pane isn't opening it.)
        if let i = tabIndex[id], tabs.indices.contains(i), !paneOrder.contains(id), let pending = tabs[i].syncedURL {
            let name = tabs[i].syncedTitle
            tabs[i].syncedURL = nil
            tabs[i].syncedTitle = nil
            if let h = hosts[id] { if let u = URL(string: pending), pending != tabs[i].url { navigate(h, to: u) } }
            else { tabs[i].url = pending; if let name { tabs[i].title = name } }   // unloaded meanwhile: it wakes on the new address
        }
        // Show where the tab lives: its Space, and the folders it sits in opened.
        if let t = info(id) {
            if let sid = t.spaceId, sid != currentSpaceId, !isPrivateWindow, let switchSpace = onSwitchSpaceForTab {
                lastActiveTabBySpace[sid] = id      // the Space opens on this tab, not the one it last had
                switchSpace(sid)
            }
            openFolders(containing: t.folderId)
        }
        wakeIfNeeded(id)
        guard hosts[id] != nil else { return }
        let prev = activeTabId
        if prev != id, let t = info(id) {
            Diagnostics.shared.trail("tab", "\(t.kind == .tool ? "tool:\(t.toolKind ?? "?")" : "\(t.kind)")\(t.isLoading ? " loading" : "")\(isAsleep(id) ? " asleep" : "")")
        }
        // A split member left on screen alone (its partner closed meanwhile) brings its split back, like any other.
        if paneOrder.contains(id) && (paneOrder.count >= 2 || splitGroupMembers(of: id).count < 2) {
            activeTabId = id                      // already in the split → just focus it
        } else {
            // A tab that belongs to a persisted split restores the WHOLE split; a solo tab shows full.
            let members = splitGroupMembers(of: id)
            if members.count >= 2 {
                wakeSplitMembers(members); paneOrder = members
                restoreSplitLayout(for: id)       // keep the split's saved sizes + axis (don't re-equalize)
            } else {
                paneOrder = [id]                  // a different solo tab → collapse the split
            }
            activeTabId = id
        }
        if let i = tabs.firstIndex(where: { $0.id == id }) { tabs[i].lastActiveAt = Date() }
        refreshContent()
        if prev != id {
            persistSession()                      // keep lastActiveAt current so a relaunch doesn't make a busy tab look stale
            extActivated(id, prev)
            if prev != nil, let t = info(id) { A11y.announce(L10n.t("Switched to {displayTitle}", ["displayTitle": t.displayTitle.isEmpty ? L10n.t("new tab") : t.displayTitle])) }
        }
    }

    /// Click a pane to focus it (keeps the split; just moves focus).
    func focusPane(_ id: UUID) {
        guard paneOrder.contains(id), activeTabId != id else { return }
        let prev = activeTabId
        activeTabId = id
        refreshContent()
        extActivated(id, prev)
        persistSession()                          // the focused pane is the one a relaunch opens on
    }

    // Per-pane navigation (each pane's header acts on its own tab).
    func back(_ id: UUID)    { hosts[id]?.goBack() }
    func forward(_ id: UUID) { hosts[id]?.goForward() }
    // Tool tabs reload too: their state lives in the Core (a terminal reattaches to its live shell by sid, agents and
    // notes resubscribe), and the editor's beforeunload asks before dropping unsaved changes.
    func reload(_ id: UUID)  { hosts[id]?.reload() }
    func reloadBypassingCache() {
        guard let id = activeTabId else { return }
        hosts[id]?.reloadBypassingCache()
    }
    func stop(_ id: UUID)    { hosts[id]?.stop() }
    func load(_ id: UUID, _ url: URL) { if let h = hosts[id] { navigate(h, to: url) } }
    /// A pane's back/forward history (for its header's long-press history menu).
    func historyEntries(_ id: UUID) -> [HistoryNavEntry] { hosts[id]?.historyEntries() ?? [] }

    /// The page `offset` steps through this tab's history (−1 back, +1 forward, 0 this page) in a new tab right after it,
    /// in the background: a middle-click or ⌘-click on Back / Forward / Reload, as in Chrome. This tab stays where it is.
    func openHistoryInNewTab(_ id: UUID, offset: Int) {
        let raw = offset == 0 ? info(id)?.url : historyEntries(id).first(where: { $0.offset == offset })?.url
        guard let raw, !raw.isEmpty, let url = URL(string: raw) else { return }
        _ = newTab(url: url, activate: false)
    }
    func goToHistoryOffset(_ id: UUID, _ offset: Int) { hosts[id]?.goToHistoryOffset(offset) }

    /// Audio: toggle/set mute for a tab; the page security/SSL info for the Secure modal.
    func toggleMute(_ id: UUID) { setMuted(id, !(hosts[id]?.isMuted ?? (info(id)?.muted ?? false))) }
    func setMuted(_ id: UUID, _ muted: Bool) {
        hosts[id]?.setMuted(muted)
        if let i = tabs.firstIndex(where: { $0.id == id }) { tabs[i].muted = muted }  // reflect in the UI now
    }
    func isMuted(_ id: UUID) -> Bool { hosts[id]?.isMuted ?? (info(id)?.muted ?? false) }
    func securityInfo(_ id: UUID) -> [String: Any] { hosts[id]?.securityInfo() ?? [:] }
    func canCast(_ id: UUID) -> Bool { hosts[id]?.canCast() ?? false }
    func castTab(_ id: UUID) { hosts[id]?.castTab() }

    /// Close a tab. PINNED tabs are "unclosable" the normal way: ⌘W / the regular close path HIBERNATES
    /// them (tears down the live view, KEEPS the favorite — clicking the tile wakes it) rather than
    /// User-initiated close (⌘W / the tab's ✕): an EDITOR tool tab with unsaved changes first asks to
    /// discard (the web pane exposes `window.__melonDirty`); everything else closes immediately. Internal
    /// callers keep using `closeTab` directly.
    func requestCloseTab(_ id: UUID, force: Bool = false) {
        // The page is asked first (beforeunload). A Favorite keeps its page loaded when closed, unless it's removed or it
        // browsed away (closing it then leaves that page for its own, as in Arc).
        if let t = info(id), let host = hosts[id], !t.pinned || force || t.isAwayFromPinned, t.kind != .tool {
            PageCloser.ask([(host.view, t.displayTitle)]) { [weak self] ok in if ok { self?.closeTab(id, force: force) } }
            return
        }
        if force { closeTab(id, force: true); return }
        guard info(id)?.toolKind == "editor", let host = hosts[id] else { closeTab(id); return }
        host.evaluateJS("window.__melonDirty === true") { [weak self] r in
            guard let self else { return }
            if r == "true" {
                let a = NSAlert()
                a.messageText = L10n.t("Discard unsaved changes?")
                a.informativeText = L10n.t("This file has changes that haven't been saved. Closing will lose them.")
                a.alertStyle = .warning
                a.addButton(withTitle: L10n.t("Discard")); a.addButton(withTitle: L10n.t("Cancel"))
                if a.runModal() == .alertFirstButtonReturn { self.closeTab(id) }
            } else {
                self.closeTab(id)
            }
        }
    }

    /// The tab that takes over when the active one closes: the most recently used tab left among `pool` (Arc and
    /// Chrome go back to where you were), else the last one in the list.
    /// The tab taking over from a closed one comes back as it was shown: in its split, if it's in one (A|B, then C,
    /// then C closed → A|B again, not A alone). Only when nothing else is on screen.
    private func showSplitOf(_ next: UUID) {
        guard paneOrder.isEmpty || paneOrder == [next] else { return }
        let members = splitGroupMembers(of: next)
        guard members.count >= 2 else { return }
        wakeSplitMembers(members)
        paneOrder = members
        restoreSplitLayout(for: next)
    }

    private func successor(closing id: UUID, among pool: [TabInfo]) -> UUID? {
        let ids = Set(pool.map(\.id)).subtracting([id])
        return mru.first(where: ids.contains) ?? pool.last(where: { $0.id != id })?.id
    }

    /// removing them. Pass `force: true` (right-click ▸ Remove) to actually delete a pinned favorite.
    func closeTab(_ id: UUID, force: Bool = false) {
        // Removing a favorite of every Space removes it from all of them.
        if force, let t = info(id), t.everywhere {
            let key = t.mirrorOf ?? t.id
            let group = tabs.filter { $0.id == key || $0.mirrorOf == key }.map(\.id)
            for i in tabs.indices where group.contains(tabs[i].id) { tabs[i].everywhere = false; tabs[i].mirrorOf = nil }
            for other in group where other != id { closeTab(other, force: true) }
        }
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        if tabs[idx].pinned && !force {
            // Pinned tabs are ALWAYS LOADED: ⌘W never tears down their host — it just moves focus to a
            // neighbour, leaving the pinned WebContents live in the background (right-click ▸ Remove
            // with force:true is the only thing that actually closes one).
            // One that browsed away goes back to its own page (Arc resets a closed pinned tab): a fresh page there, no
            // history of where it went, still loaded in the background.
            let reset = tabs[idx].isAwayFromPinned
            if reset, hosts[id] != nil {
                dropHost(id)
                resetToHomePage(id)
            }
            paneOrder.removeAll { $0 == id }
            if activeTabId == id {
                let pool = visibleTabs.filter { $0.id != id }
                if let next = paneOrder.first ?? successor(closing: id, among: pool) {
                    wakeIfNeeded(next)            // the tab taking over may be asleep (restored, not opened yet)
                    activeTabId = next
                    showSplitOf(next)
                } else {
                    paneOrder = []; activeTabId = nil; refreshContent(); persistSession(); return
                }
            }
            if paneOrder.isEmpty, let a = activeTabId { paneOrder = [a] }
            if reset {
                wakeIfNeeded(id)
                persistSession()
            }
            refreshContent()
            return
        }
        if (tabs[idx].listPinned || tabs[idx].folderId != nil) && !force {
            // A tab in the Pinned section stays there, as in Arc: closing it puts it to sleep (Remove deletes it).
            hibernate(id)
            persistSession()
            return
        }
        if let u = URL(string: tabs[idx].url), !tabs[idx].url.isEmpty {
            closed.append(ClosedTab(url: u, history: tabs[idx].kind == .web ? (hosts[id]?.historyEntries() ?? []) : []))
            if closed.count > 25 { closed.removeFirst(closed.count - 25) }
        }
        A11y.announce(L10n.t("Closed tab {displayTitle}", ["displayTitle": tabs[idx].displayTitle]))
        tabs.remove(at: idx)
        hosts[id] = nil
        recordedURL[id] = nil; waking.remove(id); navClassifier.closed(id)
        tabThumbnails[id] = nil
        loadStarted[id] = nil
        mru.removeAll { $0 == id }
        extClosed(id)
        paneOrder.removeAll { $0 == id }
        if activeTabId == id {
            // Focus the other pane if split, else the nearest remaining tab IN THIS SPACE. Don't fall
            // back to tabs from other Spaces (strict scoping) — if the Space is now empty, show the
            // start-state in the content area rather than auto-creating a melon://start tab.
            let pool = visibleTabs
            if let next = paneOrder.first ?? successor(closing: id, among: pool) {
                wakeIfNeeded(next)                // the tab taking over may be asleep (restored, not opened yet)
                activeTabId = next
                showSplitOf(next)
            } else {
                paneOrder = []; activeTabId = nil; refreshContent(); persistSession()
                if isPrivateWindow { onPrivateWindowEmptied?() }
                return
            }
        }
        if paneOrder.isEmpty, let a = activeTabId { paneOrder = [a] }
        refreshContent()
        persistSession()
    }

    /// The window is closing: destroy every tab's WebContents now rather than whenever the controller is released. For a
    /// private window this is what lets the engine drop the off-the-record profile and its data.
    func tearDownForWindowClose() {
        let ids = tabs.map(\.id)
        tabs = []; paneOrder = []; activeTabId = nil
        closed = []; tabThumbnails = [:]
        for id in ids {
            hosts[id] = nil
            extClosed(id)
        }
    }

    /// Tell a tool page which theme to use; idempotent, so it's safe on every load and pref change.
    func pushToolTheme(to id: UUID? = nil) {
        let theme = Prefs.shared.resolvedToolTheme
        let js = "window.__melonSetTheme&&window.__melonSetTheme('\(theme)');true"
        for t in tabs where t.kind == .tool && (id == nil || t.id == id) {
            hosts[t.id]?.setPageSpace(t.spaceId)   // the context carries the theme too, for its next load
            hosts[t.id]?.evaluateJS(js) { _ in }
        }
    }

    /// Settings ▸ Language changed. Titles Melon wrote are said again; loaded pages of its own read the language again
    /// (a tool page decides when: not over unsaved work).
    func languageChanged(previous: [String: Any]) {
        for i in tabs.indices where tabs[i].kind != .web || tabs[i].url.isEmpty {
            tabs[i].title = L10n.retranslated(tabs[i].title, from: previous)
        }
        let js = "window.__melonSetLanguage&&window.__melonSetLanguage('\(L10n.language)');true"
        for t in tabs {
            guard let host = hosts[t.id] else { continue }
            host.setPageSpace(t.spaceId)
            if t.kind == .tool {
                host.evaluateJS(js) { _ in }
            } else if t.url.isEmpty {
                navigate(host, to: Self.startPage)
            } else if let url = URL(string: t.url), url.scheme == "melon" {
                navigate(host, to: url)   // Melon's own pages are written by the shell: a reload would keep the old one
            } else if t.url.hasPrefix("chrome:") {
                host.reload()
            }
        }
    }

    /// The tab's page isn't loaded (a restored tab not opened yet, or a pinned one closed).
    func isAsleep(_ id: UUID) -> Bool { hosts[id] == nil }

    /// What the sidebar row's hover button does for `id`.
    func sidebarCloseAction(_ id: UUID) -> SidebarCloseAction {
        guard let t = info(id) else { return .close }
        return SidebarCloseAction.of(inPinnedSection: t.listPinned || t.folderId != nil, asleep: isAsleep(id), active: activeTabId == id)
    }

    /// The sidebar's hover button: a Today tab closes, a loaded Pinned-section tab goes to sleep, and one already asleep
    /// is removed.
    func closeFromSidebar(_ id: UUID) {
        guard info(id) != nil else { return }
        requestCloseTab(id, force: sidebarCloseAction(id) == .remove)
    }

    /// Hibernate a (pinned) tab: drop its live host but KEEP the favorite TabInfo. Focus moves to a
    /// neighbouring live tab; the tile stays in the sidebar and `select` wakes it on click.
    /// The tab's icon after the page reports `reported` (nil: none). See the merge in `apply`.
    nonisolated static func keptFavicon(reported: String?, previous: String?, urlChanged: Bool) -> String? {
        reported ?? (urlChanged ? nil : previous)
    }

    func hibernate(_ id: UUID) {
        guard hosts[id] != nil else { return }
        dropHost(id)
        // Unloaded, a Favorite or Pinned tab goes back to its own page (Arc): that's where it opens next time.
        if resetToHomePage(id) { persistSession() }
        paneOrder.removeAll { $0 == id }
        if activeTabId == id {
            let pool = visibleTabs.filter { $0.id != id && hosts[$0.id] != nil }
            if let next = paneOrder.first ?? successor(closing: id, among: pool) {
                activeTabId = next
            } else {
                paneOrder = []; activeTabId = nil; refreshContent(); return
            }
        }
        if paneOrder.isEmpty, let a = activeTabId { paneOrder = [a] }
        refreshContent()
    }

    /// Tear down a tab's page, keeping the tab.
    private func dropHost(_ id: UUID) {
        hosts[id] = nil
        recordedURL[id] = nil; waking.remove(id); goingHome[id] = nil
        extClosed(id)
    }

    /// A Favorite or Pinned tab whose page is unloaded goes back to its own page, as in Arc: the row shows the pinned
    /// page's title (and keeps its icon when the site is the same), and it loads the pinned URL when opened. Back and
    /// forward start over. Returns whether it was away. Only for a tab that sleeps (no host).
    @discardableResult
    private func resetToHomePage(_ id: UUID) -> Bool {
        guard hosts[id] == nil, let i = tabIndex[id], tabs.indices.contains(i), tabs[i].id == id,
              tabs[i].isAwayFromPinned, let home = tabs[i].pinnedURL else { return false }
        tabs[i] = Self.homePageReset(tabs[i], home: home)
        return true
    }

    /// `t` put back on its pinned page `home` (pure, for tests).
    nonisolated static func homePageReset(_ t: TabInfo, home: String) -> TabInfo {
        var r = t
        func hostOf(_ s: String) -> String? {
            guard let h = URL(string: s)?.host?.lowercased() else { return nil }
            return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
        }
        let sameSite = hostOf(t.url) != nil && hostOf(t.url) == hostOf(home)
        r.url = home
        if t.kind == .tool, let k = URL(string: home)?.host { r.toolKind = k }
        r.title = t.pinnedTitle ?? (URL(string: home)?.host ?? home)
        if !sameSite { r.faviconURL = nil; r.faviconCandidates = nil }
        r.canGoBack = false; r.canGoForward = false
        r.isLoading = false; r.progress = 0
        r.rendererGone = nil
        return r
    }

    /// Select the nth visible tab (1-based; 9 = last) — ⌘1…⌘9.
    func selectTab(number n: Int) {
        let pool = visibleTabs
        guard !pool.isEmpty else { return }
        let idx = (n >= 9) ? pool.count - 1 : min(n - 1, pool.count - 1)
        select(pool[idx].id)
    }

    /// Add a tab to the Favorites grid, or take it out (back to Today).
    func togglePin(_ id: UUID) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[idx].pinned.toggle()
        if tabs[idx].pinned {
            tabs[idx].listPinned = false; tabs[idx].folderId = nil
            joinFavoritesAtEnd(id)
            wakeIfNeeded(id)   // pinned ⇒ always loaded
        }
        persistSession()
    }
    /// Set a tab's pinned state explicitly (drag a tab into / out of the pinned area).
    func setPinned(_ id: UUID, _ pinned: Bool) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }), tabs[idx].pinned != pinned else { return }
        tabs[idx].pinned = pinned
        if pinned { tabs[idx].listPinned = false; tabs[idx].folderId = nil; joinFavoritesAtEnd(id) }   // a sleeping tab stays asleep until opened
        persistSession()
    }

    /// A tab that just became a Favorite goes to the end of its Space's grid, as in Arc, not wherever it happened to sit
    /// in the tab list (between two Favorites, when it was opened next to one).
    private func joinFavoritesAtEnd(_ id: UUID) {
        guard let sid = info(id).map({ $0.spaceId }) else { return }
        let members = Set(tabs.filter { $0.spaceId == sid && $0.pinned }.map(\.id))
        let ids = FavoritesOrder.appending(id, in: tabs.map(\.id), members: members)
        guard ids != tabs.map(\.id) else { return }
        let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        tabs = ids.compactMap { byId[$0] }
    }

    /// The current Space's Favorites in `order` (a drag in the grid, dropped): only the slots Favorites hold change, so
    /// Today and other Spaces keep their order; saved once. Favorites `order` leaves out keep their order after it.
    func setFavoritesOrder(_ order: [UUID]) {
        let sid = currentSpaceId
        // Favorites of every Space are ordered by their primaries, among themselves; the Space's own among theirs.
        let shared = order.compactMap { id in info(id).flatMap { $0.everywhere ? $0.mirrorOf ?? $0.id : nil } }
        let primaries = Set(tabs.filter { $0.everywhere && $0.mirrorOf == nil }.map(\.id))
        let afterShared = FavoritesOrder.placing(shared, in: tabs.map(\.id), members: primaries)
        let members = Set(tabs.filter { $0.spaceId == sid && $0.pinned && !$0.everywhere }.map(\.id))
        let ids = FavoritesOrder.placing(order.filter(members.contains), in: afterShared, members: members)
        guard ids != tabs.map(\.id) else { return }
        let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        tabs = ids.compactMap { byId[$0] }
        persistSession()
    }

    /// Reorder the sidebar tabs (drag-to-reorder): move `id` to just before `target`, or to the end
    /// of its group when `target` is nil. Operates on the master `tabs` array — since `visibleTabs`
    /// preserves insertion order, this is exactly the order the sidebar shows — and persists it.
    func moveTab(_ id: UUID, before target: UUID?) {
        guard id != target, let from = tabs.firstIndex(where: { $0.id == id }) else { return }
        let moved = tabs.remove(at: from)
        if let target, let to = tabs.firstIndex(where: { $0.id == target }) {
            tabs.insert(moved, at: to)
        } else {
            tabs.append(moved)
        }
        persistSession()
    }

    /// Move a whole split group in the sidebar (drag the pill): its tabs keep their order and land together just before
    /// `target`, or at the end when nil.
    func moveSplitGroup(_ gid: UUID, before target: UUID?) {
        guard bringSplitIntoCurrentSpace(gid) else { return }
        let members = tabs.filter { $0.splitId == gid }
        guard !members.isEmpty, target.map({ t in !members.contains { $0.id == t } }) ?? true else { return }
        tabs.removeAll { $0.splitId == gid }
        let at = target.flatMap { t in tabs.firstIndex { $0.id == t } } ?? tabs.endIndex
        tabs.insert(contentsOf: members, at: at)
        persistSession()
    }

    /// Move a tab one slot up/down within its visible group (sidebar context menu — a guaranteed,
    /// click-driven reorder that complements drag-and-drop). `dir` is -1 (up) or +1 (down).
    func moveTab(_ id: UUID, by dir: Int) {
        if isListPinned(id) {
            // Among its folders and tabs in the Pinned section.
            let parent = info(id)?.folderId
            let line = pinnedUnits(of: parent)
            guard let i = line.firstIndex(of: id), line.indices.contains(i + dir) else { return }
            if dir < 0 { placeInPinned(id, in: parent, before: line[i + dir]) } else { placeInPinned(id, in: parent, after: line[i + dir]) }
            return
        }
        let group = visibleTabs.filter { $0.pinned == (info(id)?.pinned ?? false) }
        guard let gi = group.firstIndex(where: { $0.id == id }) else { return }
        let target = gi + dir
        guard target >= 0, target < group.count else { return }   // already at an edge
        if dir < 0 {
            moveTab(id, before: group[target].id)                  // before the upper neighbour
        } else if target + 1 < group.count {
            moveTab(id, before: group[target + 1].id)              // before the one past the lower neighbour
        } else {
            moveTab(id, before: nil)                               // to the end
        }
    }
    /// Can this tab move up / down within its visible group? (for enabling the menu items)
    func canMoveTab(_ id: UUID, by dir: Int) -> Bool {
        if isListPinned(id) {
            let line = pinnedUnits(of: info(id)?.folderId)
            return line.firstIndex(of: id).map { line.indices.contains($0 + dir) } ?? false
        }
        guard let p = visible.place[id] else { return false }
        return (p.index + dir) >= 0 && (p.index + dir) < p.count
    }

    // MARK: - Tab folders (Arc-style sidebar groups)

    /// Folders in the current Space (the order the sidebar shows them).
    var visibleFolders: [TabFolder] { folders.filter { $0.spaceId == currentSpaceId } }

    /// Create a folder in the current Space and optionally move a tab into it. Returns the folder id.
    @discardableResult
    func newFolder(named name: String = L10n.t("New Folder"), containing tabId: UUID? = nil, in parent: UUID? = nil, edit: Bool = true) -> UUID {
        if let parent, let i = folders.firstIndex(where: { $0.id == parent }) { folders[i].collapsed = false }
        let f = TabFolder(id: UUID(), name: name, spaceId: currentSpaceId, parentId: parent)
        folders.append(f)
        if let tabId { setFolder(tabId, f.id) }
        persistSession()
        if edit { renamingFolderId = f.id }   // a new folder opens with its name ready to type, as in Arc
        return f.id
    }
    /// The folder whose name the sidebar is editing in place.
    @Published var renamingFolderId: UUID?
    /// Put a tab into a folder (or nil to take it out). A folder is in the Pinned section, so a tab taken out of one
    /// stays pinned.
    func setFolder(_ tabId: UUID, _ folderId: UUID?) {
        guard let i = tabs.firstIndex(where: { $0.id == tabId }) else { return }
        if folderId == nil && tabs[i].folderId != nil { tabs[i].listPinned = true }
        tabs[i].folderId = folderId
        if folderId != nil { tabs[i].pinned = false; tabs[i].listPinned = false }
        persistSession()
    }

    /// Pin a tab in the Space's Pinned section, or unpin it back to Today (out of any folder).
    func setListPinned(_ id: UUID, _ on: Bool) {
        guard let i = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[i].pinned = false
        tabs[i].listPinned = on
        tabs[i].folderId = nil
        persistSession()
    }
    /// Whether a tab is in the Pinned section (loose or in a folder).
    func isListPinned(_ id: UUID) -> Bool { info(id).map { $0.listPinned || $0.folderId != nil } ?? false }

    /// The folders directly inside `parent` (nil: the top of the Pinned section) in the current Space, in order. A
    /// folder whose parent isn't here (a sync that hasn't brought it yet) shows at the top.
    func childFolders(of parent: UUID?) -> [TabFolder] {
        let here = visibleFolders
        guard parent == nil else { return here.filter { $0.parentId == parent } }
        let ids = Set(here.map(\.id))
        return here.filter { f in f.parentId.map { !ids.contains($0) } ?? true }
    }

    /// The order of folders and tabs among their siblings in the Pinned section (see `PinnedOrder`).
    @Published var pinnedOrder: [UUID] = []

    /// What a container of the Pinned section holds (nil: its top level) in `space`, in shown order. `pool` is that
    /// Space's tabs outside the Favorites.
    func pinnedChildren(of parent: UUID?, space: String?, pool: [TabInfo], rank: [UUID: Int]? = nil) -> [PinnedOrder.Item] {
        let here = folders.filter { $0.spaceId == space }
        let fs: [TabFolder]
        if let parent { fs = here.filter { $0.parentId == parent } } else {
            let ids = Set(here.map(\.id))
            fs = here.filter { f in f.parentId.map { !ids.contains($0) } ?? true }
        }
        let ts = pool.filter { parent == nil ? ($0.folderId == nil && $0.listPinned) : $0.folderId == parent }
        return PinnedOrder.children(folders: fs.map(\.id), tabs: ts.map(\.id), rank: rank ?? PinnedOrder.rank(pinnedOrder))
    }
    /// The same for the current Space.
    func pinnedChildren(of parent: UUID?, rank: [UUID: Int]? = nil) -> [PinnedOrder.Item] {
        pinnedChildren(of: parent, space: currentSpaceId, pool: visibleTabs.filter { !$0.pinned }, rank: rank)
    }

    /// A container's line in the Pinned section with each split once, by its first tab (how the sidebar shows it).
    private func pinnedUnits(of parent: UUID?) -> [UUID] {
        var seen = Set<UUID>()
        return pinnedChildren(of: parent).map(\.id).filter { id in
            guard let gid = info(id)?.splitId else { return true }
            return seen.insert(gid).inserted
        }
    }

    func isFolder(_ id: UUID) -> Bool { folders.contains { $0.id == id } }
    /// The folder a folder or Pinned-section tab sits in (nil: the top of the section).
    func pinnedParent(of id: UUID) -> UUID? { folders.first { $0.id == id }?.parentId ?? info(id)?.folderId }
    /// Whether `folder` is `ancestor` or sits somewhere inside it.
    func folder(_ folder: UUID?, isInside ancestor: UUID) -> Bool {
        var cur = folder, hops = 0
        while let c = cur, hops < 64 { if c == ancestor { return true }; cur = folders.first { $0.id == c }?.parentId; hops += 1 }
        return false
    }

    /// Put a tab or a folder into the Pinned section: inside `parent` (nil: the top level), just before `sibling`, or
    /// last when that's nil. A tab leaves Today, the Favorites and any split; a folder can't go inside itself.
    func placeInPinned(_ id: UUID, in parent: UUID?, before sibling: UUID?) {
        guard bringIntoCurrentSpace([id]) else { return }
        if let fi = folders.firstIndex(where: { $0.id == id }) {
            guard !folder(parent, isInside: id) else { return }
            folders[fi].parentId = parent
        } else {
            guard info(id) != nil else { return }
            if info(id)?.splitId != nil { pullPaneOut(id, before: nil) }
            if let parent { setFolder(id, parent) } else { setListPinned(id, true) }
        }
        pinnedOrder = PinnedOrder.placing(id, among: pinnedChildren(of: parent).map(\.id), before: sibling, in: pinnedOrder)
        persistSession()
    }
    /// The same, just after `sibling`.
    func placeInPinned(_ id: UUID, in parent: UUID?, after sibling: UUID) {
        placeInPinned(id, in: parent, before: pinnedItem(after: sibling, in: parent, ignoring: [id]))
    }
    /// What follows `sibling` in `parent`'s line of the Pinned section, leaving out `moving`. A split there is one item:
    /// after any of its tabs means after the whole split.
    func pinnedItem(after sibling: UUID, in parent: UUID?, ignoring moving: Set<UUID>) -> UUID? {
        let line = pinnedChildren(of: parent).map(\.id).filter { !moving.contains($0) }
        guard var i = line.firstIndex(of: sibling) else { return nil }
        if let gid = info(sibling)?.splitId, let last = line.lastIndex(where: { info($0)?.splitId == gid }) { i = max(i, last) }
        return i + 1 < line.count ? line[i + 1] : nil
    }
    /// Pin / Unpin from a menu or ⌘D: pinned, a tab goes last in the Pinned section's top level; unpinned, first in
    /// Today, as in Arc. (`setListPinned` alone leaves the tab wherever its old place in the shared order puts it, which
    /// with sync on is anywhere.)
    func togglePinnedSection(_ id: UUID) {
        guard info(id) != nil else { return }
        if isListPinned(id) {
            let first = visibleTabs.first { !$0.pinned && !$0.listPinned && $0.folderId == nil && $0.id != id }?.id
            placeInToday(id, before: first)
        } else {
            placeInPinned(id, in: nil, before: nil)
        }
    }

    /// Move to Folder from a menu: last in `folder`; nil (Remove from Folder) puts it just after the folder it was in.
    func moveToFolder(_ id: UUID, _ folder: UUID?) {
        guard bringIntoCurrentSpace([id]) else { return }
        guard let t = info(id) else { return }
        if let folder {
            guard isFolder(folder), t.folderId != folder else { return }
            placeInPinned(id, in: folder, before: nil)
        } else if let old = t.folderId {
            placeInPinned(id, in: pinnedParent(of: old), after: old)
        }
    }

    /// Put a tab into Today just before `target`, or last when that's nil.
    func placeInToday(_ id: UUID, before target: UUID?) {
        guard bringIntoCurrentSpace([id]) else { return }
        guard info(id) != nil else { return }
        setListPinned(id, false)
        pullPaneOut(id, before: target)
    }

    // MARK: - Several tabs selected in the sidebar (⌘-click, ⇧-click)

    /// The sidebar's selection of several tabs (see `SidebarSelection`). Switching Space clears it.
    @Published var sidebarSelection = SidebarSelection()

    /// The sidebar's rows in the order it shows them, each as the tabs it holds: the Pinned section top to bottom (a
    /// closed folder's tabs aren't rows), then Today. A split shown as one pill is one row of all its tabs.
    func sidebarUnits() -> [[UUID]] {
        let pool = visibleTabs.filter { !$0.pinned }
        let byId = Dictionary(pool.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var units: [[UUID]] = []
        var splitsShown = Set<UUID>()
        let rank = PinnedOrder.rank(pinnedOrder)
        func walk(_ parent: UUID?, _ depth: Int) {
            for item in pinnedChildren(of: parent, rank: rank) {
                switch item {
                case .folder(let f):
                    if depth < 24, folders.first(where: { $0.id == f })?.collapsed == false { walk(f, depth + 1) }
                case .tab(let id):
                    guard let t = byId[id] else { continue }
                    if let g = t.splitId {
                        guard !splitsShown.contains(g) else { continue }
                        let members = splitGroupTabs(g).filter { m in byId[m].map { $0.folderId == t.folderId && ($0.listPinned || $0.folderId != nil) } ?? false }
                        if members.count >= 2 { splitsShown.insert(g); units.append(members); continue }
                    }
                    units.append([id])
                }
            }
        }
        walk(nil, 0)
        let today = pool.filter { $0.folderId == nil && !$0.listPinned }
        let todaySplits = Dictionary(grouping: today.filter { $0.splitId != nil }, by: { $0.splitId! }).filter { $0.value.count >= 2 }
        for t in today {
            if let g = t.splitId, let members = todaySplits[g] {
                if splitsShown.insert(g).inserted { units.append(members.map(\.id)) }
            } else {
                units.append([t.id])
            }
        }
        return units
    }

    /// A click on a sidebar row (`id`, or any tab of a split pill) with ⌘ or ⇧ held changes the selection and returns
    /// true; the row isn't opened then. A plain click clears the selection and returns false (the caller opens the row).
    @discardableResult
    func sidebarClick(_ id: UUID, _ click: SidebarSelection.Click? = nil) -> Bool {
        // ⌥-click, as in Arc: the tab opens in a split beside the one in front; on the tab in front, a copy of it does.
        if click == nil, let ev = NSApp.currentEvent,
           ev.modifierFlags.intersection([.option, .command, .shift, .control]) == .option {
            if !sidebarSelection.isEmpty { sidebarSelection.clear() }
            if id == activeTabId {
                guard let t = tabs.first(where: { $0.id == id }), let u = URL(string: t.url), !t.url.isEmpty else { return true }
                splitWithTab(newTab(url: u, activate: false))
            } else {
                splitWithTab(id)
            }
            return true
        }
        let kind = click ?? SidebarSelection.currentClick
        guard kind != .plain else {
            if !sidebarSelection.isEmpty { sidebarSelection.clear() }
            return false
        }
        var s = sidebarSelection
        s.click(id, kind, units: sidebarUnits(), active: activeTabId)
        if s != sidebarSelection { sidebarSelection = s }
        return true
    }

    /// The selected tabs in sidebar order (empty: no selection).
    var selectedTabsInOrder: [UUID] { sidebarSelection.isEmpty ? [] : sidebarSelection.ordered(units: sidebarUnits()) }

    /// The selection, in sidebar order, when it holds `id` (a right-click or drag on a selected row acts on all of
    /// it); else nil.
    func selectedTabs(including id: UUID) -> [UUID]? {
        guard sidebarSelection.contains(id) else { return nil }
        let ids = selectedTabsInOrder
        return ids.contains(id) ? ids : nil
    }

    func clearSidebarSelection() { if !sidebarSelection.isEmpty { sidebarSelection.clear() } }

    /// Drop selected tabs that aren't sidebar rows any more (closed, gone to the Favorites, another Space or a closed
    /// folder), so the selection's count stays true.
    func pruneSidebarSelection() {
        guard !sidebarSelection.isEmpty else { return }
        var s = sidebarSelection
        s.prune(units: sidebarUnits(), active: activeTabId)
        if s != sidebarSelection { sidebarSelection = s }
    }

    /// Move several tabs at once (a drag of the selection, or its menu), keeping their order, with ONE save, so sync
    /// sends one round with the new places. A split whose tabs all move stays a split (except into the Favorites, which
    /// hold no splits); a tab that leaves its split's other tabs behind leaves the split.
    func moveTabs(_ ids: [UUID], to dest: SidebarDestination) {
        guard bringIntoCurrentSpace(ids) else { return }
        var seen = Set<UUID>()
        let moving = ids.filter { info($0) != nil && seen.insert($0).inserted }
        guard !moving.isEmpty else { return }
        if case .pinned(let parent?, _) = dest, !isFolder(parent) { return }
        let set = Set(moving)
        performBatch {
            for id in moving {
                guard let g = info(id)?.splitId else { continue }
                let whole = tabs.filter { $0.splitId == g }.allSatisfy { set.contains($0.id) }
                if whole && dest != .favorites { continue }
                if paneOrder.contains(id) && paneOrder.count >= 2 { closePane(id) } else { unbindFromSplit([id]) }
            }
            for i in tabs.indices where set.contains(tabs[i].id) {
                switch dest {
                case .pinned(let parent, _):
                    tabs[i].pinned = false; tabs[i].folderId = parent; tabs[i].listPinned = parent == nil
                case .today:
                    tabs[i].pinned = false; tabs[i].folderId = nil; tabs[i].listPinned = false
                case .favorites:
                    tabs[i].pinned = true; tabs[i].folderId = nil; tabs[i].listPinned = false
                }
            }
            switch dest {
            case .pinned(let parent, let before):
                let line = pinnedChildren(of: parent).map(\.id)
                pinnedOrder = PinnedOrder.placing(moving, among: line, before: MultiMove.resolve(before, in: line, moving: set),
                                                  in: pinnedOrder)
            case .today(let before):
                // Today's order is the tab list's: put them together where the drop was.
                let all = tabs.map(\.id)
                let at = MultiMove.resolve(before, in: all, moving: set)
                let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                tabs = MultiMove.line(all, moving: moving, before: at).compactMap { byId[$0] }
            case .favorites:
                let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                tabs = MultiMove.line(tabs.map(\.id), moving: moving, before: nil).compactMap { byId[$0] }
            }
        }
    }

    /// Close several sidebar tabs (Close N Tabs): each page is asked first, once for all; Pinned-section tabs go to
    /// sleep as the ✕ does (an asleep one is removed).
    func closeTabsFromSidebar(_ ids: [UUID]) {
        let pages = ids.compactMap { id -> (view: NSView, title: String)? in
            guard let t = info(id), let h = hosts[id], t.kind != .tool else { return nil }
            return (h.view, t.displayTitle)
        }
        let go = { [weak self] in
            guard let self else { return }
            self.performBatch {
                for id in ids {
                    guard let t = self.info(id) else { continue }
                    if t.kind == .tool { self.requestCloseTab(id); continue }   // an editor with unsaved changes asks
                    self.closeTab(id, force: self.sidebarCloseAction(id) == .remove)
                }
            }
            self.clearSidebarSelection()
        }
        if pages.isEmpty { go(); return }
        PageCloser.ask(pages) { ok in if ok { go() } }
    }

    /// Move several tabs to another Space; a split whose tabs all go keeps being a split there.
    func moveTabs(_ ids: [UUID], toSpace spaceId: String, follow: Bool = false) {
        // The tools that can't go there stay (and the person is told); the rest move.
        let refused = ids.filter { !canMove($0, toSpace: spaceId) }
        if !refused.isEmpty { onMoveRefused?(refused, spaceId) }
        let ids = ids.filter { canMove($0, toSpace: spaceId) }
        let set = Set(ids)
        var splitsMoved = Set<UUID>()
        performBatch {
            for id in ids {
                guard let t = info(id) else { continue }
                if let g = t.splitId, tabs.filter({ $0.splitId == g }).allSatisfy({ set.contains($0.id) }) {
                    if splitsMoved.insert(g).inserted { moveSplitGroup(g, toSpace: spaceId, follow: follow) }
                } else {
                    moveTab(id, toSpace: spaceId, follow: follow)
                }
            }
        }
        clearSidebarSelection()
    }

    /// Open a folder and every folder above it, so a tab inside can be seen.
    func openFolders(containing folderId: UUID?) {
        var next = folderId, guardCount = 0
        var changed = false
        while let fid = next, let i = folders.firstIndex(where: { $0.id == fid }), guardCount < 32 {
            if folders[i].collapsed { folders[i].collapsed = false; changed = true }
            next = folders[i].parentId; guardCount += 1
        }
        if changed { persistSession() }
    }

    func toggleFolder(_ id: UUID) {
        guard let i = folders.firstIndex(where: { $0.id == id }) else { return }
        folders[i].collapsed.toggle()
        pruneSidebarSelection()   // a closed folder's tabs aren't rows to select
    }
    func renameFolder(_ id: UUID, to name: String) {
        guard let i = folders.firstIndex(where: { $0.id == id }), !name.isEmpty else { return }
        folders[i].name = name
        persistSession()
    }
    /// Delete a folder with everything in it: its tabs close and its folders go too, all the way down, as in Arc.
    /// `keepContents` moves what it holds up a level instead (another device's delete: that device sends the
    /// deletions of the contents itself, and an older Melon moved them up).
    func deleteFolder(_ id: UUID, keepContents: Bool = false) {
        guard !keepContents else { return liftFolderContents(id) }
        var doomed: Set<UUID> = [id]
        var grew = true
        while grew {
            let more = folders.filter { f in f.parentId.map(doomed.contains) == true && !doomed.contains(f.id) }.map(\.id)
            grew = !more.isEmpty
            doomed.formUnion(more)
        }
        performBatch {
            for t in tabs where t.folderId.map(doomed.contains) == true { closeTab(t.id, force: true) }
            folders.removeAll { doomed.contains($0.id) }
        }
    }

    private func liftFolderContents(_ id: UUID) {
        let parent = folders.first { $0.id == id }?.parentId
        for i in tabs.indices where tabs[i].folderId == id {
            tabs[i].folderId = parent
            if parent == nil { tabs[i].listPinned = true }
        }
        for i in folders.indices where folders[i].parentId == id { folders[i].parentId = parent }
        folders.removeAll { $0.id == id }
        persistSession()
    }

    // MARK: - Split-group membership (persists across tab/Space switches)

    /// Stamp exactly `ids` with a fresh shared split-group id (clearing whatever groups they were in),
    /// so focusing any of them later restores the whole split. Called whenever a split is (re)formed.
    /// The split lives where `anchor` is in the sidebar (Today, the Pinned section or a folder): the tabs joining it move
    /// there. By default that's the tab on screen, else one that was already split, else the first.
    private func bindSplitGroup(_ ids: [UUID], anchor: UUID? = nil) {
        guard ids.count >= 2 else { return }
        let gid = UUID()
        let oldGids = Set(ids.compactMap { id in tabs.first { $0.id == id }?.splitId })
        let anchor = anchor.flatMap { ids.contains($0) ? $0 : nil }
            ?? activeTabId.flatMap { ids.contains($0) ? $0 : nil }
            ?? ids.first { info($0)?.splitId != nil } ?? ids[0]
        // A name or icon given to the split stays with it as it grows or shrinks.
        if let kept = oldGids.compactMap({ splitLayouts[$0] }).first(where: { $0.name != nil || $0.icon != nil }) {
            var l = splitLayouts[gid] ?? SavedSplitLayout(axisVertical: false, fractions: [], tree: nil)
            l.name = kept.name; l.icon = kept.icon
            splitLayouts[gid] = l
        }
        for i in tabs.indices {
            if let s = tabs[i].splitId, oldGids.contains(s) { tabs[i].splitId = nil }
            if ids.contains(tabs[i].id) { tabs[i].splitId = gid }
        }
        keepSplitTogether(gid, anchor: anchor)
    }

    /// Move the tabs of split `gid` to where `anchor` sits in the sidebar, so the split shows as one item there. Tabs
    /// joining it in the Pinned section land right after the split's tabs already in that line. Favorites stay put.
    private func keepSplitTogether(_ gid: UUID, anchor: UUID) {
        guard let a = info(anchor), !a.pinned else { return }
        var moved: [UUID] = []
        for i in tabs.indices where tabs[i].splitId == gid && tabs[i].id != anchor && !tabs[i].pinned {
            guard tabs[i].listPinned != a.listPinned || tabs[i].folderId != a.folderId else { continue }
            tabs[i].listPinned = a.listPinned
            tabs[i].folderId = a.folderId
            moved.append(tabs[i].id)
        }
        guard a.listPinned || a.folderId != nil, !moved.isEmpty else { return }
        let line = pinnedChildren(of: a.folderId).map(\.id)
        pinnedOrder = PinnedOrder.placing(moved, among: line,
                                          before: pinnedItem(after: anchor, in: a.folderId, ignoring: Set(moved)), in: pinnedOrder)
    }

    /// The ordered live pane members of `id`'s split group (sidebar order), or `[id]` if it has no group
    /// or the group has decayed below 2 members.
    private func splitGroupMembers(of id: UUID) -> [UUID] {
        guard let gid = info(id)?.splitId else { return [id] }
        let members = visibleTabs.filter { $0.splitId == gid }.map { $0.id }
        return members.count >= 2 ? members : [id]
    }

    /// Drop `ids` from their split groups, then clear any group left with fewer than 2 members.
    private func unbindFromSplit(_ ids: [UUID]) {
        for i in tabs.indices where ids.contains(tabs[i].id) { tabs[i].splitId = nil }
        healSplitGroups()
    }

    /// Clear any `splitId` whose group no longer has at least 2 live tabs (e.g. after a tab closed).
    private func healSplitGroups() {
        var counts: [UUID: Int] = [:]
        for t in tabs { if let s = t.splitId { counts[s, default: 0] += 1 } }
        for i in tabs.indices { if let s = tabs[i].splitId, (counts[s] ?? 0) < 2 { tabs[i].splitId = nil } }
    }

    /// Wake (un-hibernate) every member of a pane group so `refreshContent` can lay them all out.
    private func wakeSplitMembers(_ ids: [UUID]) { for id in ids { wakeIfNeeded(id) } }

    func toggleSplit() {
        guard let active = activeTabId else { return }
        if paneOrder.count >= 2 {
            unbindFromSplit(paneOrder)
            paneOrder = [active]   // un-split → back to the focused pane only
            splitFractions = []
        } else {
            // Split ALWAYS opens a fresh blank tab beside the active one (Arc) — it must NOT pull an
            // existing tab into the split. newTab inserts right after the active tab, so the new pane
            // is adjacent to it in the sidebar.
            let id = newTab(activate: false)
            paneOrder = [active, id]
            bindSplitGroup(paneOrder)
            splitFractions = []
            activeTabId = active
        }
        refreshContent()
    }

    /// Add another pane to the current split (Arc 3+ panes): a fresh blank tab beside the others. If
    /// not currently split, this just splits with a new blank tab (same as toggleSplit's split branch).
    func addPane() {
        guard let active = activeTabId else { return }
        guard paneOrder.count < PaneNode.maxPanesPerAxis else { NSSound.beep(); return }   // ≤4 panes per row
        let id = newTab(activate: false)
        if paneOrder.contains(active) { paneOrder.append(id) } else { paneOrder = [active, id] }
        bindSplitGroup(paneOrder)
        splitFractions = []   // re-equalize when the pane count changes
        activeTabId = active
        refreshContent()
    }

    /// Close one pane of a split (Arc: each pane has a close control). The pane's TAB stays open in the
    /// sidebar — only the split slot is removed. Collapses back to a single pane when one is left.
    /// "Close Pane": close that pane's tab (asking the page first, as ⌘W does); the rest of the split stays. It used to
    /// only take the tab out of the split, leaving it open in the sidebar.
    func closePaneTab(_ id: UUID) {
        let finish = { [weak self] in
            guard let self else { return }
            if self.paneOrder.contains(id) && self.paneOrder.count >= 2 { self.closePane(id) }
            self.closeTab(id, force: true)   // the pane's X really closes the tab, even a pinned one (no hibernation)
        }
        if let t = info(id), let h = hosts[id], t.kind != .tool {
            PageCloser.ask([(h.view, t.displayTitle)]) { ok in if ok { finish() } }
            return
        }
        if info(id)?.toolKind == "editor" {       // an editor with unsaved changes asks
            if paneOrder.contains(id) && paneOrder.count >= 2 { closePane(id) }
            requestCloseTab(id, force: true)
            return
        }
        finish()
    }

    func closePane(_ id: UUID) {
        guard let i = paneOrder.firstIndex(of: id), paneOrder.count >= 2 else { return }
        paneTree = effectivePaneTree()?.removing(id)   // collapse the grid around the removed pane
        paneOrder.remove(at: i)
        unbindFromSplit([id])              // the removed tab leaves the group; heal a now-singleton split
        if paneOrder.count < 2 { unbindFromSplit(paneOrder); paneTree = nil }
        splitFractions = []
        if activeTabId == id { activeTabId = paneOrder.first }
        refreshContent()
        saveSplitLayout()
    }

    /// Remove `id` from its split AND switch to it as a standalone full tab (Separate Tab from Split):
    /// the tab leaves the split, the split continues with the rest, and the separated tab becomes active.
    func separateFromSplit(_ id: UUID) {
        guard paneOrder.contains(id), paneOrder.count >= 2 else { return }
        var rest = paneOrder
        rest.removeAll { $0 == id }
        unbindFromSplit([id])           // it leaves the group
        if rest.count < 2 { unbindFromSplit(rest) }  // a now-singleton split collapses
        splitFractions = []
        paneOrder = [id]                // show the separated tab full…
        activeTabId = id                // …and focused
        refreshContent()
    }

    /// Switch the split orientation (columns ⇄ rows) — Arc lets you flip a split between left/right and
    /// top/bottom.
    /// "Side by Side" / "Stacked" — FLATTEN any grid into a simple row/column along `axis`.
    func setSplitAxis(_ axis: SplitAxis) {
        splitAxis = axis
        paneTree = PaneNode.flat(paneOrder, axis: axis)
        saveSplitLayout()
        refreshContent()
    }

    /// The split group currently shown (its shared splitId), or nil if not in a 2+ pane split.
    private var currentSplitGid: UUID? {
        guard paneOrder.count >= 2, let a = activeTabId else { return nil }
        return info(a)?.splitId
    }

    /// Persist the current split group's STRUCTURE (the grid tree) + legacy axis/fractions.
    private func saveSplitLayout() {
        guard let gid = currentSplitGid else { return }
        let fracs = splitFractions.count == paneOrder.count ? splitFractions.map(Double.init) : []
        var l = splitLayouts[gid] ?? SavedSplitLayout(axisVertical: false, fractions: [], tree: nil)
        l.axisVertical = splitAxis == .vertical; l.fractions = fracs; l.tree = paneTree?.saved
        splitLayouts[gid] = l
        persistSession()
    }

    /// Restore a split group's saved layout when it's re-shown (or after session restore): prefer the
    /// structure tree (grids), falling back to legacy flat axis+fractions, else an equal split.
    private func restoreSplitLayout(for id: UUID) {
        guard let gid = info(id)?.splitId, let l = splitLayouts[gid] else {
            splitFractions = []; paneTree = nil; return
        }
        if let st = l.tree, let t = PaneNode.from(st, live: Set(paneOrder)), Set(t.leaves) == Set(paneOrder) {
            paneTree = t
            if !t.isLeaf { splitAxis = t.axis }
            splitFractions = []
        } else {
            paneTree = nil
            splitAxis = l.axisVertical ? .vertical : .horizontal
            splitFractions = l.fractions.count == paneOrder.count ? l.fractions.map { CGFloat($0) } : []
        }
    }

    /// Split the content by dropping a sidebar tab onto the page (Arc): add the dragged tab as a NEW
    /// pane. `at` is the insertion index among the existing panes (so you can drop left/right/between).
    func splitWithTab(_ id: UUID, at index: Int? = nil) {
        guard hosts[id] != nil else { return }
        // Start from the current panes (or the active tab if not yet split), excluding the dragged tab.
        var panes = (paneOrder.isEmpty ? [activeTabId].compactMap { $0 } : paneOrder).filter { $0 != id }
        if panes.isEmpty, let other = visibleTabs.first(where: { $0.id != id })?.id { panes = [other] }
        guard panes.count < PaneNode.maxPanesPerAxis else { NSSound.beep(); return }   // ≤4 panes per row
        let at = max(0, min(index ?? panes.count, panes.count))
        panes.insert(id, at: at)
        for p in panes { wakeIfNeeded(p) }   // a pane can't show a tab that's asleep
        paneOrder = panes
        bindSplitGroup(paneOrder)
        splitFractions = []
        activeTabId = id
        refreshContent()
    }

    /// Back-compat shim for the older two-pane drop API (left/right half).
    func splitWithTab(_ id: UUID, onLeft: Bool) { splitWithTab(id, at: onLeft ? 0 : nil) }

    /// Build the candidate grid for dropping `id` on `target`'s `edge` — `id` is removed from its old slot
    /// first when it's already a pane (a rearrange), then inserted FLAT where the axes line up. Returns nil
    /// for an unknown tab or a self-drop. Pure (no mutation) so the drag hint can preview legality.
    private func paneTreeInserting(_ id: UUID, onEdgeOf target: UUID, edge: PaneEdge) -> PaneNode? {
        guard info(id) != nil, info(target) != nil, id != target else { return nil }
        var base = effectivePaneTree()
        if let b = base, b.contains(id) { base = b.removing(id) }   // rearranging an existing pane
        if let b = base, b.contains(target) { return b.splitInserting(target, with: id, edge: edge).flattened() }
        let ax: SplitAxis = (edge == .left || edge == .right) ? .horizontal : .vertical
        let kids = (edge == .left || edge == .top)
            ? [PaneNode(leaf: id), PaneNode(leaf: target)] : [PaneNode(leaf: target), PaneNode(leaf: id)]
        return PaneNode(axis: ax, children: kids, fractions: [0.5, 0.5])
    }

    /// Would dropping `id` on `target`'s `edge` stay within the 4-per-axis / depth-3 limits? Gates the
    /// drop highlight during a drag so the user never sees an illegal target light up.
    func canPlacePane(_ id: UUID, onEdgeOf target: UUID, edge: PaneEdge) -> Bool {
        paneTreeInserting(id, onEdgeOf: target, edge: edge)?.withinLimits ?? false
    }

    /// Drop a tab onto a pane EDGE — split THAT pane on that side, building/extending an arbitrary grid
    /// (the flexible columns/rows/combination layout, e.g. `A B / C B`). `id` may be a fresh tab or an
    /// existing pane being rearranged. Refused (with a beep) if it would exceed 4 columns/rows or 3 levels.
    func splitWithTab(_ id: UUID, onEdgeOf target: UUID, edge: PaneEdge) {
        wakeIfNeeded(id)
        guard let newTree = paneTreeInserting(id, onEdgeOf: target, edge: edge) else { return }
        guard newTree.withinLimits else { NSSound.beep(); return }
        applyPaneTree(newTree, focus: id)
    }

    /// Can a fresh pane be added on `edge` of pane `id` without breaking the 4-per-axis / depth-3 limits?
    /// Drives the directional split menu's enablement (a grayed-out "Split Down" when the column is full).
    func canSplitPane(_ id: UUID, on edge: PaneEdge) -> Bool {
        guard let base = effectivePaneTree(), base.contains(id) else { return true }   // single pane → always ok
        return base.splitInserting(id, with: UUID(), edge: edge).flattened().withinLimits
    }

    /// Add a fresh blank pane on `edge` of pane `id` — the directional "Split Left/Right/Up/Down" menu
    /// actions, building the grid through the same edge-split path as drag-to-split (limit-checked).
    func addPaneOnEdge(_ id: UUID, edge: PaneEdge) {
        guard canSplitPane(id, on: edge) else { NSSound.beep(); return }
        splitWithTab(newTab(activate: false), onEdgeOf: id, edge: edge)
    }

    /// Pull a pane OUT of its split and reposition it in the sidebar as a standalone tab (drag a pane's
    /// address bar onto the tab list). The remaining panes stay split; a detached pane from the CURRENT
    /// split is shown full + focused (you grabbed it, so you land on it).
    func pullPaneOut(_ id: UUID, before target: UUID?) {
        if paneOrder.contains(id) && paneOrder.count >= 2 { separateFromSplit(id) }
        else if info(id)?.splitId != nil { unbindFromSplit([id]) }
        moveTab(id, before: target)
    }

    /// Adopt a new structure tree: sync membership/group/axis, focus a pane, persist + relayout.
    private func applyPaneTree(_ tree: PaneNode, focus: UUID?) {
        paneTree = tree.flattened()   // keep stored grids normalized (no redundant same-axis nesting)
        paneOrder = tree.leaves
        if paneOrder.count >= 2 { bindSplitGroup(paneOrder) } else { unbindFromSplit(paneOrder); paneTree = nil }
        if let t = paneTree, !t.isLeaf { splitAxis = t.axis }
        if let f = focus, paneOrder.contains(f) { activeTabId = f }
        else if let a = activeTabId, !paneOrder.contains(a) { activeTabId = paneOrder.first }
        refreshContent()
        saveSplitLayout()
    }

    /// Persist the current grid after a live divider drag (the host view calls this on mouse-up; the tree's
    /// fractions were mutated in place during the drag).
    func persistSplitLayout() { saveSplitLayout() }

    /// The layout tree for a split GROUP — the live tree for the active group, else the saved structure,
    /// else a flat row. Lets the sidebar render a mini-map that mirrors the actual grid.
    func paneTreeForGroup(_ gid: UUID, members: [UUID]) -> PaneNode? {
        let want = Set(members)
        if let a = activeTabId, info(a)?.splitId == gid, let t = paneTree, Set(t.leaves) == want { return t }
        if let st = splitLayouts[gid]?.tree, let t = PaneNode.from(st, live: want), Set(t.leaves) == want { return t }
        return PaneNode.flat(members, axis: (splitLayouts[gid]?.axisVertical ?? false) ? .vertical : .horizontal)
    }

    /// Open a URL as a NEW pane split beside the current content (omnibar ⌥⏎). Creates the tab without
    /// switching the sidebar selection, then adds it as a pane to the current split/active tab.
    func openInSplitWithCurrent(_ url: URL) {
        let id = newTab(url: url, activate: false)
        splitWithTab(id)
    }

    /// Split two specific tabs side by side (drag tab `dragged` onto tab `target` in the sidebar): the dragged tab
    /// joins on the target's left when `leading` (dropped on the row's left half), else on its right; both are woken
    /// if hibernated.
    func splitTabs(_ dragged: UUID, with target: UUID, leading: Bool = false) {
        guard bringIntoCurrentSpace([dragged]) else { return }
        guard dragged != target, info(dragged) != nil, info(target) != nil else { return }
        wakeIfNeeded(target); wakeIfNeeded(dragged)
        paneOrder = leading ? [dragged, target] : [target, dragged]
        bindSplitGroup(paneOrder, anchor: target)
        splitFractions = []
        splitAxis = .horizontal
        activeTabId = dragged
        refreshContent()
        // Keep the sides as dropped once another tab is shown (else the split falls back to sidebar order).
        if paneTree?.leaves != paneOrder { paneTree = PaneNode.flat(paneOrder, axis: .horizontal) }
        saveSplitLayout()
    }

    // MARK: - A split as one sidebar item (Arc's split view menu; splits in the Pinned section and folders)

    /// The tabs of split `gid`, in the order the sidebar lists them.
    func splitGroupTabs(_ gid: UUID) -> [UUID] {
        let members = tabs.filter { $0.splitId == gid }
        guard let first = members.first, first.listPinned || first.folderId != nil else { return members.map(\.id) }
        let rank = PinnedOrder.rank(pinnedOrder)
        return members.enumerated().sorted { a, b in
            switch (rank[a.element.id], rank[b.element.id]) {
            case let (x?, y?): return x < y
            case (.some, nil): return true
            case (nil, .some): return false
            case (nil, nil): return a.offset < b.offset
            }
        }.map(\.element.id)
    }

    /// The split's saved layout, made from what it shows now when it has none yet.
    private func splitLayoutEntry(_ gid: UUID) -> SavedSplitLayout {
        if let l = splitLayouts[gid] { return l }
        let tree = paneTreeForGroup(gid, members: splitGroupTabs(gid))
        return SavedSplitLayout(axisVertical: tree.map { !$0.isLeaf && $0.axis == .vertical } ?? false, fractions: [], tree: tree?.saved)
    }

    func splitGroupName(_ gid: UUID) -> String? { splitLayouts[gid]?.name }
    func splitGroupIcon(_ gid: UUID) -> String? { splitLayouts[gid]?.icon }

    /// Rename the split in the sidebar (an empty name gives it back its tabs' titles).
    func renameSplitGroup(_ gid: UUID, to name: String) {
        var l = splitLayoutEntry(gid)
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        l.name = trimmed.isEmpty ? nil : trimmed
        splitLayouts[gid] = l
        persistSession()
    }

    /// Give the split an icon (an emoji) in the sidebar, or take it away with nil.
    func setSplitGroupIcon(_ gid: UUID, _ icon: String?) {
        var l = splitLayoutEntry(gid)
        let trimmed = icon?.trimmingCharacters(in: .whitespacesAndNewlines)
        l.icon = trimmed?.isEmpty == false ? trimmed : nil
        splitLayouts[gid] = l
        persistSession()
    }

    /// Put a whole split into the Pinned section: inside `parent` (nil: its top level), just before `sibling`, or last.
    /// The split stays a split.
    func placeSplitGroupInPinned(_ gid: UUID, in parent: UUID?, before sibling: UUID?) {
        guard bringSplitIntoCurrentSpace(gid) else { return }
        let members = splitGroupTabs(gid)
        guard members.count >= 2, sibling.map({ !members.contains($0) }) ?? true, parent.map(isFolder) ?? true else { return }
        for i in tabs.indices where tabs[i].splitId == gid {
            tabs[i].pinned = false
            tabs[i].folderId = parent
            tabs[i].listPinned = parent == nil
        }
        pinnedOrder = PinnedOrder.placing(members, among: pinnedChildren(of: parent).map(\.id), before: sibling, in: pinnedOrder)
        persistSession()
    }
    /// The same, just after `sibling` (after the whole split when `sibling` is one of a split's tabs).
    func placeSplitGroupInPinned(_ gid: UUID, in parent: UUID?, after sibling: UUID) {
        let members = splitGroupTabs(gid)
        guard !members.contains(sibling) else { return }
        placeSplitGroupInPinned(gid, in: parent, before: pinnedItem(after: sibling, in: parent, ignoring: Set(members)))
    }
    /// Put a whole split into Today just before `target`, or last when that's nil.
    func placeSplitGroupInToday(_ gid: UUID, before target: UUID?) {
        guard bringSplitIntoCurrentSpace(gid) else { return }
        guard splitGroupTabs(gid).count >= 2 else { return }
        for i in tabs.indices where tabs[i].splitId == gid {
            tabs[i].pinned = false; tabs[i].listPinned = false; tabs[i].folderId = nil
        }
        moveSplitGroup(gid, before: target)
        persistSession()
    }

    /// Separate All Tabs: the split's tabs become separate tabs where the split was. On screen, the focused one stays.
    func separateSplitGroup(_ gid: UUID) {
        let members = splitGroupTabs(gid)
        guard !members.isEmpty else { return }
        unbindFromSplit(members)
        splitLayouts[gid] = nil
        if paneOrder.contains(where: members.contains) {
            let keep = activeTabId.flatMap { members.contains($0) ? $0 : nil } ?? paneOrder.first(where: members.contains)!
            paneOrder = [keep]; paneTree = nil; splitFractions = []
            activeTabId = keep
            refreshContent()
        }
        persistSession()
    }

    /// Separate from Split View: one tab leaves its split and sits just after it; the rest stay split (on screen too).
    func separateTabFromSplitView(_ id: UUID) {
        guard let gid = info(id)?.splitId else { return }
        let rest = splitGroupTabs(gid).filter { $0 != id }
        if paneOrder.contains(id) && paneOrder.count >= 2 { closePane(id) } else { unbindFromSplit([id]) }
        // The saved grid of what's left loses the pane.
        if rest.count >= 2, var l = splitLayouts[gid], let st = l.tree, let t = PaneNode.from(st, live: Set(rest)) {
            l.tree = t.flattened().saved
            splitLayouts[gid] = l
        }
        if let t = info(id), t.listPinned || t.folderId != nil {
            if let last = rest.last { placeInPinned(id, in: t.folderId, after: last) }
        } else if let lastIdx = tabs.lastIndex(where: { rest.contains($0.id) }) {
            let next = tabs[(lastIdx + 1)...].first { $0.id != id && $0.spaceId == info(id)?.spaceId }?.id
            moveTab(id, before: next)
        }
        persistSession()
    }

    /// Convert to Vertical / Horizontal Split View: the grid turned a quarter (columns become rows), sizes kept.
    func transposeSplitGroup(_ gid: UUID) {
        let members = splitGroupTabs(gid)
        guard members.count >= 2, let tree = paneTreeForGroup(gid, members: members), !tree.isLeaf else { return }
        let turned = tree.transposed()
        if paneOrder.count >= 2, let a = activeTabId, info(a)?.splitId == gid {
            paneTree = turned; splitAxis = turned.axis; splitFractions = []
            refreshContent()
            saveSplitLayout()
        } else {
            var l = splitLayoutEntry(gid)
            l.tree = turned.saved; l.axisVertical = turned.axis == .vertical; l.fractions = []
            splitLayouts[gid] = l
            persistSession()
        }
    }

    /// The axis the split's outer division runs along (nil: not a split).
    func splitGroupAxis(_ gid: UUID) -> SplitAxis? {
        guard let t = paneTreeForGroup(gid, members: splitGroupTabs(gid)), !t.isLeaf else { return nil }
        return t.axis
    }

    /// The grid split `gid` would have with one more pane `id` at its end: along its outer axis, or, when that line is
    /// full, under (or beside) everything. nil when neither stays within the grid's limits.
    private func splitGroupTreeAdding(_ id: UUID, to tree: PaneNode) -> PaneNode? {
        let n = tree.children.count
        var fr = tree.fractions.map { $0 * CGFloat(n) / CGFloat(n + 1) }
        fr.append(1 / CGFloat(n + 1))
        let along = PaneNode(axis: tree.axis, children: tree.children.map { $0.deepCopy() } + [PaneNode(leaf: id)], fractions: fr)
        if along.withinLimits { return along }
        let across = PaneNode(axis: tree.axis == .horizontal ? .vertical : .horizontal,
                              children: [tree.deepCopy(), PaneNode(leaf: id)], fractions: [0.75, 0.25])
        return across.withinLimits ? across : nil
    }

    /// Whether Add Tab… has room in split `gid`.
    func canAddTabToSplitGroup(_ gid: UUID) -> Bool {
        guard let tree = paneTreeForGroup(gid, members: splitGroupTabs(gid)), !tree.isLeaf else { return false }
        return splitGroupTreeAdding(UUID(), to: tree) != nil
    }

    /// Add Tab…: show split `gid` and give it a new blank pane at its end, focused (the caller opens the address bar on
    /// it). Returns the new tab, or nil when the grid is full.
    @discardableResult
    func addTabToSplitGroup(_ gid: UUID) -> UUID? {
        let members = splitGroupTabs(gid)
        guard members.count >= 2 else { return nil }
        if !(paneOrder.count >= 2 && activeTabId.map(members.contains) == true) {
            select(mru.first(where: members.contains) ?? members[0])
        }
        guard let tree = effectivePaneTree(), !tree.isLeaf, splitGroupTreeAdding(UUID(), to: tree) != nil else { NSSound.beep(); return nil }
        let id = newTab(activate: false)
        guard let grown = splitGroupTreeAdding(id, to: tree) else { return nil }
        applyPaneTree(grown, focus: id)
        return id
    }

    /// Duplicate: a copy of the whole split (same pages, same grid, same name) right after it, shown.
    func duplicateSplitGroup(_ gid: UUID) {
        let members = splitGroupTabs(gid)
        guard members.count >= 2, let first = info(members[0]),
              let tree = paneTreeForGroup(gid, members: members) else { return }
        var map: [UUID: UUID] = [:]
        for m in members {
            guard let t = info(m) else { continue }
            map[m] = newTab(url: Self.duplicateURL(t), activate: false)
        }
        let copies = members.compactMap { map[$0] }
        let ngid = UUID()
        for i in tabs.indices {
            guard let src = map.first(where: { $0.value == tabs[i].id })?.key, let s = info(src) else { continue }
            tabs[i].splitId = ngid
            tabs[i].listPinned = s.listPinned; tabs[i].folderId = s.folderId
            tabs[i].customTitle = s.customTitle; tabs[i].hideHeader = s.hideHeader
        }
        if first.listPinned || first.folderId != nil {
            pinnedOrder = PinnedOrder.placing(copies, among: pinnedChildren(of: first.folderId).map(\.id),
                                              before: pinnedItem(after: members[0], in: first.folderId, ignoring: Set(copies)),
                                              in: pinnedOrder)
        } else if let lastIdx = tabs.lastIndex(where: { members.contains($0.id) }) {
            let moved = tabs.filter { copies.contains($0.id) }
            tabs.removeAll { copies.contains($0.id) }
            tabs.insert(contentsOf: moved, at: min(lastIdx + 1, tabs.endIndex))
        }
        var l = splitLayoutEntry(gid)
        l.tree = tree.remapped(map)?.saved
        splitLayouts[ngid] = l
        persistSession()
        let focus = mru.first(where: members.contains).flatMap { map[$0] } ?? copies.first
        if let focus { select(focus) }
    }

    /// The address a duplicate of `t` opens: the same page; a tool of the same kind without the live session it shows
    /// (a terminal gets its own shell).
    private static func duplicateURL(_ t: TabInfo) -> URL? {
        guard !t.url.isEmpty, var c = URLComponents(string: t.url) else { return nil }
        if t.kind == .tool { c.queryItems = c.queryItems?.filter { !["sid", "run", "theme", "spaceId"].contains($0.name) } }
        return c.url
    }

    /// Move to ▸ Space: the whole split moves, still a split. It leaves a folder for the other Space's Today, as a tab does.
    func moveSplitGroup(_ gid: UUID, toSpace spaceId: String, follow: Bool = false) {
        let members = splitGroupTabs(gid)
        guard !members.isEmpty, members.contains(where: { info($0)?.spaceId != spaceId }) else { return }
        // A split moves whole or not at all: a tool in it can only go to a Space on its computer.
        let refused = members.filter { !canMove($0, toSpace: spaceId) }
        guard refused.isEmpty else { onMoveRefused?(refused, spaceId); return }
        let wasShown = members.contains { paneOrder.contains($0) || activeTabId == $0 }
        let focused = activeTabId.flatMap { members.contains($0) ? $0 : nil }
        let from = members.first.flatMap { info($0)?.spaceId }
        for i in tabs.indices where tabs[i].splitId == gid {
            tabs[i].spaceId = spaceId
            tabs[i].folderId = nil
        }
        for id in members { carryToSpace(id, spaceId, announce: true) }
        if wasShown {
            paneOrder.removeAll(where: members.contains)
            if follow, let focused { goWithMoved(focused, leaving: from, moved: members) }
            else if let next = visibleTabs.first(where: { !members.contains($0.id) }) { select(next.id) }
            else { activeTabId = nil; paneOrder = []; refreshContent(); newTab() }
        }
        persistSession()
    }

    /// Archive Item: the split's pages go to the archive (its tools close).
    func archiveSplitGroup(_ gid: UUID) {
        let members = splitGroupTabs(gid)
        performBatch {
            for id in members {
                if let t = info(id), !t.incognito, t.kind == .web, t.url.hasPrefix("http") { archiveTab(id) } else { closeTab(id, force: true) }
            }
        }
    }

    /// The Today tabs listed under split `gid`.
    func todayTabs(belowSplit gid: UUID) -> [TabInfo] {
        let today = visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }
        guard let i = today.firstIndex(where: { $0.splitId == gid }) else { return [] }
        return today[(i + 1)...].filter { $0.splitId != gid }
    }

    /// Archive Tabs Below: every Today page under the split goes to the archive (tools stay, as with Clear).
    func archiveTabs(belowSplit gid: UUID) {
        let below = todayTabs(belowSplit: gid)
        performBatch { for t in below { archiveTab(t.id) } }
    }

    /// Copy Link as Markdown: `[title](url)`.
    func copyLinkAsMarkdown(_ id: UUID) {
        guard hasShareableLink(id), let t = info(id) else { return }
        let title = t.displayTitle.replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]")
        let url = LinkCleaner.clean(t.url).replacingOccurrences(of: "(", with: "%28").replacingOccurrences(of: ")", with: "%29")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("[\(title)](\(url))", forType: .string)
    }

    // MARK: - Navigation (acts on the active tab)

    /// Route an omnibar entry: a URL navigates, anything else becomes a web search.
    func go(_ entry: String, newTab: Bool = false) {
        let url = Self.resolve(entry)
        if newTab || activeTabId == nil {
            self.newTab(url: url)
        } else if let id = activeTabId, let h = hosts[id] {
            navigate(h, to: url)
        }
    }

    /// The address bar (⌘L) of tab `id` was given `url`. A Favorite or Pinned tab keeps its place, as in Arc: another
    /// page opens in a new tab, while the page it already shows (Enter on the same address) just loads again there.
    /// Links clicked in the page still navigate in place. Returns the tab that loads it.
    @discardableResult
    func openFromAddressBar(_ id: UUID, _ url: URL) -> UUID? {
        if let t = info(id), Self.addressBarOpensNewTab(t, url) { return newTab(url: url) }
        load(id, url)
        return id
    }

    /// Whether typing `url` in `t`'s address bar opens a new tab rather than navigating `t` (pure, for tests).
    nonisolated static func addressBarOpensNewTab(_ t: TabInfo, _ url: URL) -> Bool {
        t.kind == .web && t.keepsHomePage && !t.url.isEmpty && !TabInfo.samePage(t.url, url.absoluteString)
    }

    func goBack()    { activeTabId.flatMap { hosts[$0] }?.goBack() }
    func goForward() { activeTabId.flatMap { hosts[$0] }?.goForward() }
    func reload()    { if let id = activeTabId { reload(id) } }
    func stop()      { activeTabId.flatMap { hosts[$0] }?.stop() }

    // MARK: - Internals

    private func apply(_ info: TabInfo) {
        guard let idx = tabs.firstIndex(where: { $0.id == info.id }) else { return }
        var info = info
        // Friendly display for internal pages (the engine reports the melon:// baseURL).
        if let u = URL(string: info.url), u.scheme == "melon" {
            switch u.host {
            case "start":     info.url = ""; info.title = L10n.t("New Tab")
            case "history":   info.title = L10n.t("History")
            case "settings":  info.title = L10n.t("Settings")
            default: break
            }
        }
        // Favicons come from the page (the engine reports its icon URL) or from FaviconStore, which fetches the site's own
        // icon. Never from a third-party favicon service: that would tell it every site visited.
        let urlChanged = tabs[idx].url != info.url
        let toolFinishedLoading = info.kind == .tool && tabs[idx].isLoading && !info.isLoading
        let webFinishedLoading = info.kind == .web && tabs[idx].isLoading && !info.isLoading
        if !tabs[idx].isLoading && info.isLoading {
            loadStarted[info.id] = Date()
        } else if tabs[idx].isLoading && !info.isLoading, let began = loadStarted.removeValue(forKey: info.id) {
            Diagnostics.shared.trail("loaded", "\(info.kind == .tool ? "tool" : "page") in \(String(format: "%.1f", Date().timeIntervalSince(began))) s")
        }
        // MERGE, don't overwrite: the engine owns url/title/favicon/loading/nav; the MODEL owns
        // spaceId / pinned / folderId / incognito (sidebar-managed). A wholesale `tabs[idx] = info`
        // reset those on every navigation+title update — which silently un-scoped tabs (so Spaces
        // never partitioned the list) and un-pinned them. Keep the model fields, take the rest.
        var merged = tabs[idx]
        if waking.contains(info.id) {
            // A woken tab's page starts out blank and untitled: keep what the row showed until the page says otherwise.
            if info.url.isEmpty || info.url == "about:blank" {
                info.url = merged.url; info.title = merged.title; info.faviconURL = merged.faviconURL
                info.faviconCandidates = merged.faviconCandidates
            } else {
                if info.title.isEmpty || info.title == info.url { info.title = merged.title }
                if info.faviconURL == nil { info.faviconURL = merged.faviconURL }
                if info.faviconCandidates == nil { info.faviconCandidates = merged.faviconCandidates }
                if !info.isLoading { waking.remove(info.id) }
            }
        }
        merged.kind = info.kind
        // A tool tab that moved to another tool in place (the editor's breadcrumb into Files, Files opening a file) takes
        // on that tool: its icon, title, header and session restore follow the page it now shows.
        if info.kind == .tool, urlChanged, let tk = Self.toolKind(for: info.url), !tk.isEmpty, tk != merged.toolKind {
            merged.toolKind = tk
        }
        if merged.syncedURL != nil, !paneOrder.contains(info.id), info.kind == .web {
            // Another device moved this tab on: what the hidden page still reports about itself no longer names it.
        } else {
            // Navigated here meanwhile (the page on screen): this Mac's page is the newer one.
            if merged.syncedURL != nil, urlChanged { merged.syncedURL = nil; merged.syncedTitle = nil }
            merged.url = info.url
            // A tool's page calls itself "Agent" or "Terminal" while it loads: the tab keeps the name it has until then.
            // Its address, reported before even that, doesn't replace a name either.
            let onlyAddress = !urlChanged && CloudSync.isToolAddress(info.title) && !merged.title.isEmpty && !CloudSync.isToolAddress(merged.title)
            if info.kind != .tool || urlChanged || !CloudSync.isToolName(info.title) || (CloudSync.isToolName(merged.title) && !onlyAddress) {
                merged.title = info.title
            }
        }
        // The page reporting no icon only clears the tab's icon once it is on another page: unloading or discarding the
        // tab, or reloading the same page, keeps the icon it had (one the page set from script included).
        merged.faviconURL = Self.keptFavicon(reported: info.faviconURL, previous: merged.faviconURL, urlChanged: urlChanged)
        // Its sharper candidates follow the same rule (the newest list from the page always replaces the old one).
        merged.faviconCandidates = info.faviconCandidates ?? (urlChanged ? nil : merged.faviconCandidates)
        merged.isLoading = info.isLoading
        merged.progress = info.progress
        merged.canGoBack = info.canGoBack
        merged.canGoForward = info.canGoForward
        merged.audible = info.audible          // engine owns audible; model keeps `muted`
        merged.capturingCamera = info.capturingCamera
        merged.capturingMic = info.capturingMic
        merged.capturingScreen = info.capturingScreen
        merged.tabShare = info.tabShare
        noteHomeLanding(info, into: &merged)
        // Only a real change reaches the published list: the engine reports often (progress, the same state again),
        // and every write to `tabs` redraws the sidebar.
        if merged != tabs[idx] { tabs[idx] = merged }
        if toolFinishedLoading { pushToolTheme(to: info.id) }
        // A link clicked in a page is a weak sign of where the user goes (never in a private tab; redirects, reloads,
        // back/forward and restored sessions don't count).
        if info.kind == .web, !info.incognito, !isPrivateWindow, !waking.contains(info.id),
           let link = navClassifier.report(info.id, url: info.url, loading: info.isLoading) {
            OmniIntentStore.shared.record(input: "", url: link, source: .link, space: merged.spaceId,
                                          profile: SpaceProfiles.historyProfile(merged.spaceId))
        }
        if info.kind == .web, webFinishedLoading || urlChanged {
            PageTranslator.shared.pageChanged(info.id, in: self, finished: webFinishedLoading)
        }
        // Record a history visit; re-record when the title finally resolves (so entries don't get
        // stuck on the placeholder "New Tab"). history.record upserts by URL.
        let key = info.url + "\u{1}" + info.title
        if !info.incognito, !info.isLoading, !info.url.isEmpty, !info.url.hasPrefix("melon://"), recordedURL[info.id] != key {
            // A tab briefly reports the typed URL with the placeholder title before it settles on the real one
            // (example.com → example.com/); drop that placeholder visit so History doesn't keep a stray "New Tab".
            if let prev = recordedURL[info.id], let sep = prev.firstIndex(of: "\u{1}") {
                let prevURL = String(prev[..<sep]), prevTitle = String(prev[prev.index(after: sep)...])
                if prevURL != info.url, prevTitle.isEmpty || L10n.isNewTab(prevTitle),
                   let e = history?.items.first(where: { $0.url == prevURL && $0.profile == SpaceProfiles.historyProfile(info.spaceId) }),
                   now - e.date < 10 {
                    history?.remove(e, forgetIntent: false)
                }
            }
            let renamed = recordedURL[info.id]?.hasPrefix(info.url + "\u{1}") == true
            recordedURL[info.id] = key
            history?.record(url: info.url, title: info.title, favicon: info.faviconURL, now: now, visit: !renamed,
                            profile: SpaceProfiles.historyProfile(info.spaceId))
            FaviconCache.shared.warm(for: info.url)   // so the back/forward history menu has its favicon
            FaviconStore.shared.warm(pageURL: info.url) // the site's own icon, for the start page's recent tiles
        }
        if !urlChanged, webFinishedLoading, merged.pinnedURL == nil, merged.keepsHomePage {
            persistSession()      // a pinned tab's (or Favorite's) first page has settled: it becomes its pinned URL
        }
        if urlChanged {
            persistSession()
            // Per-domain zoom: restore the remembered factor for this site (or 1.0 when leaving a zoomed one).
            if info.kind != .tool, !info.incognito, let h = hosts[info.id], ZoomStore.key(for: info.url) != nil {
                let z = ZoomStore.shared.zoom(for: info.url)
                if abs(h.zoom - z) > 0.001 { h.setZoom(z) }
            }
        }
        extChanged(info.id)
    }

    // MARK: - Pinned URL (Arc: a pinned tab remembers its own page)

    /// A Favorite or Pinned-section web tab keeps a pinned URL: the page it had when it was pinned or made a Favorite
    /// (the first real page, for one pinned blank). A Today tab has none. While it's home, the home title follows the
    /// page's. Moving between Favorites and the Pinned section keeps it.
    private func keepPinnedURLs() {
        for i in tabs.indices {
            let t = tabs[i]
            if t.keepsHomePage {
                if t.pinnedURL == nil {
                    // Once the page has settled, so a redirect on the way (gmail.com → mail.google.com/…) isn't taken.
                    guard !t.isLoading, let u = URL(string: t.url),
                          u.scheme == "http" || u.scheme == "https" || (t.kind == .tool && TabInfo.toolHasPage(t.url)) else { continue }
                    tabs[i].pinnedURL = t.url
                    tabs[i].pinnedTitle = t.title.isEmpty || L10n.isNewTab(t.title) ? nil : t.title
                } else if !t.isAwayFromPinned, !t.isLoading, !t.title.isEmpty, t.title != t.url, !L10n.isNewTab(t.title),
                          t.title != t.pinnedTitle {
                    // (Not the placeholder a page that hasn't named itself yet reports.)
                    tabs[i].pinnedTitle = t.title
                }
            } else if t.pinnedURL != nil || t.pinnedLanding != nil {
                tabs[i].pinnedURL = nil; tabs[i].pinnedTitle = nil; tabs[i].pinnedLanding = nil
            }
        }
    }

    /// Tabs just sent to their pinned URL, until that load ends: where it ends is home too (a redirect).
    private var goingHome: [UUID: Bool] = [:]   // false: sent, true: loading

    /// The load of a tab sent home ended on `url`: remember it as home, so a site that redirects doesn't read as away.
    private func noteHomeLanding(_ info: TabInfo, into merged: inout TabInfo) {
        guard let state = goingHome[info.id] else { return }
        if info.isLoading { goingHome[info.id] = true; return }
        guard state, !info.url.isEmpty, info.url != "about:blank" else { return }
        goingHome[info.id] = nil
        if let home = merged.pinnedURL, !TabInfo.samePage(info.url, home) { merged.pinnedLanding = info.url } else { merged.pinnedLanding = nil }
    }

    /// Back to Pinned URL: the tab goes back to its own page, and comes to the front.
    func backToPinnedURL(_ id: UUID) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), let home = tabs[i].pinnedURL, let u = URL(string: home) else { return }
        if let h = hosts[id] {
            goingHome[id] = false
            navigate(h, to: u)
        } else {
            // Asleep: it wakes on its pinned page.
            tabs[i].url = home
            if tabs[i].kind == .tool, let k = u.host { tabs[i].toolKind = k }
            tabs[i].title = tabs[i].pinnedTitle ?? (u.host ?? home)
            tabs[i].faviconURL = nil
            tabs[i].faviconCandidates = nil
            tabs[i].pinnedLanding = nil
        }
        if activeTabId != id { select(id) }
        persistSession()
    }

    /// Separate From Pinned Tab: the page the pinned tab browsed to goes on as its own tab at the top of Today (the same
    /// page, nothing reloads), and the pinned tab is back in its place, asleep on its pinned URL.
    func separateFromPinned(_ id: UUID) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), tabs[i].isAwayFromPinned, tabs[i].splitId == nil,
              let home = tabs[i].pinnedURL else { return }
        let page = tabs[i]
        var pin = TabInfo(id: UUID())
        pin.kind = page.kind
        if page.kind == .tool { pin.toolKind = URL(string: home)?.host ?? page.toolKind }
        pin.pinned = page.pinned                      // a Favorite's tile stays in its place in the grid
        pin.url = home
        pin.title = page.pinnedTitle ?? (URL(string: home)?.host ?? home)
        pin.spaceId = page.spaceId
        pin.listPinned = page.listPinned
        pin.folderId = page.folderId
        pin.customTitle = page.customTitle
        pin.hideHeader = page.hideHeader
        pin.pinnedURL = home
        pin.pinnedTitle = page.pinnedTitle
        pin.pinnedLanding = page.pinnedLanding
        pin.lastActiveAt = page.lastActiveAt
        performBatch {
            tabs[i].pinned = false
            tabs[i].listPinned = false
            tabs[i].folderId = nil
            tabs[i].customTitle = nil                 // the name was the pinned tab's
            tabs[i].pinnedURL = nil; tabs[i].pinnedTitle = nil; tabs[i].pinnedLanding = nil
            tabs.insert(pin, at: i)
            pinnedOrder = pinnedOrder.map { $0 == id ? pin.id : $0 }
            let firstToday = tabs.first { $0.spaceId == page.spaceId && !$0.pinned && !$0.listPinned && $0.folderId == nil && $0.id != id }
            moveTab(id, before: firstToday?.id)
        }
    }

    /// Edit Pinned Page: a new pinned URL (typed: a URL or a host, as in the address bar) and, when given, the tab's name
    /// (empty: the page's own title).
    func setPinnedURL(_ id: UUID, to entry: String, name: String? = nil) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), tabs[i].keepsHomePage else { return }
        let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            let u = Self.resolve(trimmed)
            // A page, not a web search for what was typed.
            if u.scheme == "http" || u.scheme == "https", u != Prefs.shared.searchURL(trimmed) {
                if tabs[i].pinnedURL.map({ !TabInfo.samePage($0, u.absoluteString) }) ?? true {
                    tabs[i].pinnedURL = u.absoluteString
                    tabs[i].pinnedLanding = nil
                    tabs[i].pinnedTitle = TabInfo.samePage(tabs[i].url, u.absoluteString) ? tabs[i].title : nil
                }
            }
        }
        if let name {
            let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
            tabs[i].customTitle = n.isEmpty ? nil : n
        }
        shareDefinition(of: id)
        persistSession()
    }

    /// Replace Pinned URL with Current: the page the tab shows becomes its pinned page.
    func replacePinnedURLWithCurrent(_ id: UUID) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), tabs[i].keepsHomePage,
              let u = URL(string: tabs[i].url),
              u.scheme == "http" || u.scheme == "https" || (tabs[i].kind == .tool && TabInfo.toolHasPage(tabs[i].url)) else { return }
        tabs[i].pinnedURL = tabs[i].url
        tabs[i].pinnedTitle = tabs[i].title.isEmpty ? nil : tabs[i].title
        tabs[i].pinnedLanding = nil
        shareDefinition(of: id)
        persistSession()
    }

    // MARK: - Favorites of every Space (EverywhereFavorites)

    /// A Space's Chrome profile.
    var spaceProfile: (String) -> String = { sid in SpaceProfiles.map[sid].flatMap { $0.isEmpty ? nil : $0 } ?? sid }
    var knownSpaces: () -> Set<String> = { Set(SpaceProfiles.map.keys) }

    /// Puts each favorite of every Space where it belongs for the Space on screen.
    @discardableResult
    func placeEverywhere() -> Bool {
        guard !isPrivateWindow, !restoring else { return false }
        let next = EverywhereFavorites.arrange(tabs, space: currentSpaceId, known: knownSpaces().subtracting(releasedSpaces),
                                               profile: spaceProfile, removed: releasedSpaces)
        guard next != tabs else { return false }
        let gone = Set(tabs.map(\.id)).subtracting(next.map(\.id))
        for id in gone { dropHost(id); tabThumbnails[id] = nil; mru.removeAll { $0 == id } }
        paneOrder.removeAll { gone.contains($0) }
        if let a = activeTabId, gone.contains(a) { activeTabId = paneOrder.first }
        tabs = next
        return true
    }

    /// "Show in All Spaces" (`on`), or back to a Favorite of the Space it is in.
    func setEverywhere(_ id: UUID, _ on: Bool) {
        guard !isPrivateWindow, let t = info(id), t.kind == .web, !t.incognito, t.everywhere != on else { return }
        if on {
            setPinned(id, true)
            guard let i = tabs.firstIndex(where: { $0.id == id }), let home = tabs[i].spaceId else { return }
            tabs[i].everywhere = true
            tabs[i].homeSpaceId = home
            tabs[i].sharedProfile = spaceProfile(home)
            tabs[i].splitId = nil
            if tabs[i].pinnedURL == nil, tabs[i].url.hasPrefix("http") {
                tabs[i].pinnedURL = tabs[i].url
                tabs[i].pinnedTitle = tabs[i].title
            }
        } else if let i = tabs.firstIndex(where: { $0.id == id }) {
            tabs[i].everywhere = false
        }
        persistSession()
    }

    /// Name and pinned page are the favorite's, not one page's.
    private func shareDefinition(of id: UUID) {
        guard let from = info(id), from.everywhere else { return }
        let key = from.mirrorOf ?? from.id
        for i in tabs.indices where tabs[i].id != id && (tabs[i].id == key || tabs[i].mirrorOf == key) {
            tabs[i].copyDefinition(from: from)
        }
    }

    /// A deleted Space takes its tabs and folders with it (the dialog says they close). Favorites of every Space move
    /// out of it first. Left behind, they stayed in the session: the command bar found them and switched to the gone Space.
    func releaseSpace(_ space: String) {
        releasedSpaces.insert(space)
        let moved = placeEverywhere()
        let gone = Set(tabs.filter { $0.spaceId == space }.map(\.id))
        lastActiveTabBySpace[space] = nil
        guard !gone.isEmpty || folders.contains(where: { $0.spaceId == space }) else {
            if moved { persistSession() }
            return
        }
        // Not through closeTab: nothing here is to be reopened with ⇧⌘T, and Pinned tabs go too.
        for id in gone { dropHost(id); tabThumbnails[id] = nil; loadStarted[id] = nil; navClassifier.closed(id) }
        mru.removeAll { gone.contains($0) }
        paneOrder.removeAll { gone.contains($0) }
        if let a = activeTabId, gone.contains(a) { activeTabId = paneOrder.first }
        tabs.removeAll { gone.contains($0.id) }
        folders.removeAll { $0.spaceId == space }
        refreshContent()
        persistSession()
    }

    /// Spaces that tabs or folders still name but that no longer exist: `stored` is every Space this Mac holds.
    func orphanSpaces(stored: Set<String>) -> Set<String> {
        guard !isPrivateWindow, !stored.isEmpty else { return [] }
        return Set(tabs.compactMap(\.spaceId) + folders.compactMap(\.spaceId)).subtracting(stored)
    }
    /// Spaces being deleted: nothing is placed in them again, though they may still be listed for a moment.
    private var releasedSpaces: Set<String> = []

    // MARK: - Session restore

    /// Tool tabs that DON'T make sense to restore (they reference a transient captured image/clip).
    private static let nonRestorableTools: Set<String> = ["screenshot", "videostudio"]

    /// Set while restoreSession() rebuilds tabs, so the many newTab()/newToolTab() calls don't each persist
    /// mid-restore. Crucially, healSplitGroups() would otherwise run while a split group has only ONE of its
    /// members re-created (splitIds are reassigned one tab at a time during restore) and PERMANENTLY clear
    /// the group — so splits never came back. We persist once, at the end of restore, instead.
    private var restoring = false

    func persistSession() {
        pruneSidebarSelection()
        guard !restoring else { return }
        placeEverywhere()
        healSplitGroups()   // drop any split-group id whose partner tab is gone before saving
        keepPinnedURLs()
        let fronts = activeTabsBySpace()
        let saved = tabs.compactMap { t -> SavedTab? in
            guard !t.incognito, let u = URL(string: t.url) else { return nil }   // private tabs never persist
            let isWeb = u.scheme == "http" || u.scheme == "https"
            // Restore web tabs AND workspace TOOL tabs (terminal/editor/files/git/… so the workspace comes
            // back like VSCode), but skip the transient capture studios. Tool identity comes from the
            // authoritative `toolKind` (set at creation), falling back to the per-tool origin host / legacy
            // `?tool=` query for older sessions.
            let tool = t.toolKind ?? Self.toolKind(for: t.url)
            let isTool = tool != nil && !Self.nonRestorableTools.contains(tool!)
            guard isWeb || isTool else { return nil }
            // A page another device moved this tab to, not opened yet: where it is to be after a relaunch.
            return SavedTab(id: t.id.uuidString, url: t.syncedURL ?? t.url, pinned: t.pinned, folderId: t.folderId?.uuidString, spaceId: t.spaceId,
                            toolKind: isTool ? tool : nil, splitId: t.splitId?.uuidString,
                            hideHeader: t.hideHeader ? true : nil, lastActive: t.lastActiveAt.timeIntervalSince1970,
                            listPinned: t.listPinned ? true : nil,
                            title: t.syncedURL == nil ? t.title : t.syncedTitle ?? t.title, customTitle: t.customTitle,
                            active: fronts.contains(t.id) ? true : nil,
                            pinnedURL: t.pinnedURL, pinnedTitle: t.pinnedTitle,
                            favicon: t.faviconURL.flatMap { $0.utf8.count <= SavedTab.maxFaviconBytes ? $0 : nil },
                            everywhere: t.everywhere ? true : nil, mirrorOf: t.mirrorOf?.uuidString,
                            sharedProfile: t.sharedProfile, homeSpaceId: t.homeSpaceId,
                            faviconCandidates: SavedTab.keptCandidates(t.faviconCandidates))
        }
        session?.save(saved)
        session?.saveFolders(folders.map {
            SavedFolder(id: $0.id.uuidString, name: $0.name, spaceId: $0.spaceId, collapsed: $0.collapsed, parentId: $0.parentId?.uuidString)
        })
        let live = Set(tabs.map(\.id)).union(folders.map(\.id))
        session?.savePinnedOrder(pinnedOrder.filter(live.contains))
        // Persist split layouts only for groups that still have a live partner (healSplitGroups ran above).
        let liveGids = Set(tabs.compactMap { $0.splitId })
        session?.saveSplits(Dictionary(uniqueKeysWithValues:
            splitLayouts.filter { liveGids.contains($0.key) }.map { ($0.key.uuidString, $0.value) }))
    }

    /// The tab in front in each Space: the active one in the current Space, the remembered one in the others.
    private func activeTabsBySpace() -> Set<UUID> {
        var out = Set<UUID>()
        for (sid, id) in lastActiveTabBySpace where sid != currentSpaceId && info(id)?.spaceId == sid { out.insert(id) }
        if let a = activeTabId { out.insert(a) }
        return out
    }

    /// The tab a Space opens on after a relaunch: the one saved as in front there, else the one used most recently,
    /// else its first. Pure, for tests.
    static func launchTab(in space: String?, saved: [(id: UUID, spaceId: String?, active: Bool, lastActive: Double?)]) -> UUID? {
        let here = saved.filter { $0.spaceId == space }
        if let a = here.last(where: \.active) { return a.id }
        if let recent = here.filter({ $0.lastActive != nil }).max(by: { $0.lastActive! < $1.lastActive! }) { return recent.id }
        return here.first?.id
    }

    /// A new window starts with every Space's Favorites, Pinned tabs and folders, as in Arc (each window shows the same
    /// ones; Today's tabs are the window's own). Copies of `other`'s, under new ids and asleep: nothing loads until it's
    /// opened, and each opens on its pinned page.
    func adoptPinned(from other: BrowserModel) {
        var ids: [UUID: UUID] = [:]
        for f in other.folders { ids[f.id] = UUID() }
        folders = other.folders.map {
            TabFolder(id: ids[$0.id]!, name: $0.name, spaceId: $0.spaceId, collapsed: $0.collapsed, parentId: $0.parentId.flatMap { ids[$0] })
        }
        var adopted: [TabInfo] = []
        for t in other.tabs where !t.incognito && (t.pinned || t.listPinned || t.folderId != nil) {
            var n = TabInfo(id: UUID())
            n.kind = t.kind; n.toolKind = t.toolKind
            n.spaceId = t.spaceId
            n.pinned = t.pinned; n.listPinned = t.listPinned
            n.folderId = t.folderId.flatMap { ids[$0] }
            n.customTitle = t.customTitle
            n.pinnedURL = t.pinnedURL; n.pinnedTitle = t.pinnedTitle; n.pinnedLanding = t.pinnedLanding
            n.url = t.keepsHomePage ? (t.pinnedURL ?? t.url) : t.url
            n.title = t.keepsHomePage ? (t.pinnedTitle ?? t.title) : t.title
            n.faviconURL = t.faviconURL; n.faviconCandidates = t.faviconCandidates
            n.hideHeader = t.hideHeader
            n.everywhere = t.everywhere; n.sharedProfile = t.sharedProfile; n.homeSpaceId = t.homeSpaceId
            n.mirrorOf = t.mirrorOf
            ids[t.id] = n.id
            adopted.append(n)
        }
        for i in adopted.indices { adopted[i].mirrorOf = adopted[i].mirrorOf.flatMap { ids[$0] } }
        tabs.append(contentsOf: adopted)
        pinnedOrder = other.pinnedOrder.compactMap { ids[$0] }
    }

    /// Restore the previous session's tabs + folders. Returns true if any tabs were reopened. `activeSpace`: the Space to
    /// open on (default: the last one, as AppModel saved it).
    @discardableResult
    func restoreSession(activeSpace: String? = nil) -> Bool {
        startAutoArchive()
        restoring = true                      // suppress per-tab persistence until every splitId is restored
        let lastSpace = activeSpace ?? AppDefaults.store.string(forKey: "melon.lastActiveSpaceId")
        // Set the active Space UP FRONT (from the cached last space) so the sidebar partitions tabs from the
        // very first render. Otherwise currentSpaceId is nil while tabs are recreated, and visibleTabs
        // briefly returns EVERY Space's tabs → all tabs flash in the sidebar before snapping to their Space.
        if let lastSpace { currentSpaceId = lastSpace }
        // Folders first, so restored tabs can be re-assigned into them.
        folders = (session?.loadFolders() ?? []).compactMap { sf in
            guard let id = UUID(uuidString: sf.id) else { return nil }
            return TabFolder(id: id, name: sf.name, spaceId: sf.spaceId, collapsed: sf.collapsed,
                             parentId: sf.parentId.flatMap(UUID.init(uuidString:)))
        }
        pinnedOrder = session?.loadPinnedOrder() ?? []
        // Saved split layouts (sizes + axis), keyed by splitId — applied when a split is re-shown.
        splitLayouts = Dictionary(uniqueKeysWithValues: (session?.loadSplits() ?? [:]).compactMap { k, v in
            UUID(uuidString: k).map { ($0, v) }
        })
        let saved = session?.load() ?? []
        guard !saved.isEmpty else { restoring = false; return false }
        // Fallback when there's no cached active Space (first run / cleared prefs): adopt the first restored
        // tab's Space up front, so visibleTabs partitions from the first render instead of showing all Spaces.
        if currentSpaceId == nil { currentSpaceId = saved.first(where: { $0.spaceId != nil })?.spaceId }
        var firstId: UUID?
        var restored: [(id: UUID, spaceId: String?, active: Bool, lastActive: Double?)] = []
        for s in saved {
            guard let u = URL(string: s.url) else { continue }
            // A TOOL tab is recreated as a native tool tab (NOT a regular web tab) — restore its kind
            // explicitly from the saved toolKind, parsing the URL's params (sid/path/dir/command/…).
            // Everything comes back ASLEEP's lazy session restore: no page or tool loads until it's opened
            // (the one selected below), Favorites included. A Space can hold hundreds of tabs.
            let savedId = s.id.flatMap(UUID.init(uuidString:)).flatMap { sid in tabs.contains { $0.id == sid } ? nil : sid } ?? UUID()
            let id: UUID
            // The page the tab was on names its tool (Files that opened a file is the editor now), then the saved kind.
            if let tk = s.toolKind.map({ Self.toolKind(for: s.url) ?? $0 }), Self.toolKinds.contains(tk), !isPrivateWindow, let comps = URLComponents(url: u, resolvingAgainstBaseURL: false) {
                // A tool keeps its params (a terminal's session id revives its scrollback); its Space and theme come from its tab.
                var params: [String: String] = [:]
                for it in comps.queryItems ?? [] where it.name != "tool" { if let v = it.value { params[it.name] = v } }
                var t = TabInfo(id: savedId)
                t.kind = .tool; t.toolKind = tk
                t.url = Self.toolURL(tk, params: params).absoluteString
                // A tool that never loaded was saved with the "New Tab" placeholder; name it after the tool instead.
                let saved = s.title.flatMap { $0.isEmpty || L10n.isNewTab($0) ? nil : $0 }
                t.title = saved ?? PaneHeader.toolName(for: t.url) ?? tk.capitalized
                tabs.append(t)
                id = savedId
            } else if u.scheme == "http" || u.scheme == "https" {
                var t = TabInfo(id: savedId)
                t.url = s.url; t.title = s.title ?? (u.host ?? s.url)
                tabs.append(t)
                id = savedId
            } else {
                id = newTab(url: u, activate: false, id: s.id.flatMap(UUID.init(uuidString:)))
            }
            if firstId == nil { firstId = id }
            if let i = tabs.firstIndex(where: { $0.id == id }) {
                // Restore the tab's ORIGINAL Space (it was saved) — otherwise the tab is unscoped and gets
                // adopted into whichever Space activates first, scrambling which tabs belong where.
                tabs[i].spaceId = s.spaceId
                if s.pinned { tabs[i].pinned = true }
                if s.listPinned == true { tabs[i].listPinned = true }
                if s.everywhere == true {
                    tabs[i].everywhere = true
                    tabs[i].mirrorOf = s.mirrorOf.flatMap(UUID.init(uuidString:))
                    tabs[i].sharedProfile = s.sharedProfile; tabs[i].homeSpaceId = s.homeSpaceId
                }
                if let c = s.customTitle, !c.isEmpty { tabs[i].customTitle = c }
                if let f = s.favicon, !f.isEmpty, tabs[i].faviconURL == nil { tabs[i].faviconURL = f }
                if let c = s.faviconCandidates, !c.isEmpty, tabs[i].faviconCandidates == nil { tabs[i].faviconCandidates = c }
                if s.hideHeader == true { tabs[i].hideHeader = true }
                if let la = s.lastActive { tabs[i].lastActiveAt = Date(timeIntervalSince1970: la) }
                if let fid = s.folderId, let fuid = UUID(uuidString: fid),
                   folders.contains(where: { $0.id == fuid }) {
                    tabs[i].folderId = fuid
                }
                // Tabs that shared a split-group id keep it (same string → same UUID), so the split is
                // rebuilt the moment one of its members is focused.
                if let sid = s.splitId, let suid = UUID(uuidString: sid) { tabs[i].splitId = suid }
                if let pu = s.pinnedURL, !pu.isEmpty, tabs[i].keepsHomePage {
                    tabs[i].pinnedURL = pu
                    tabs[i].pinnedTitle = s.pinnedTitle
                }
                restored.append((id, s.spaceId, s.active == true, s.lastActive))
            }
        }
        // Reopen in the LAST active Space (persisted by AppModel), on the tab that was in front there — not its first
        // tab. The Core's activeSpaceId arrives async with the same value, so there's no extra switch/flash. Every other
        // Space remembers its own front tab, for when it's switched to.
        if let lastSpace { currentSpaceId = lastSpace }
        for sid in Set(restored.compactMap(\.spaceId)) where sid != currentSpaceId {
            if let id = Self.launchTab(in: sid, saved: restored) { lastActiveTabBySpace[sid] = id }
        }
        let pick = Self.launchTab(in: currentSpaceId, saved: restored) ?? firstId
        // Quitting unloaded every page: Favorites and Pinned tabs that had browsed away come back on their own page, as
        // in Arc. The tab the window opens on stays where it was, as it's on screen again right away.
        for r in restored where r.id != pick { resetToHomePage(r.id) }
        restoring = false                     // re-enable persistence; the split groups are now complete
        placeEverywhere()
        if let pick { select(pick) }          // reforms the active split (all members kept their splitId)
        persistSession()                      // save the fully-restored state once
        return firstId != nil
    }

    // MARK: - Extended browser actions

    /// Reload every live tab — used after an extension loads so content scripts inject.
    func reloadAllTabs() { for (_, host) in hosts { host.reload() } }

    /// Which computer a Space's tools run on ("local", a Melon Server's id, an SSH host), set by the window.
    var spaceMachine: (String) -> String = { _ in "local" }
    /// A move a person asked for that can't be made (a tool to a Space on another computer), to say why.
    var onMoveRefused: ((_ tabs: [UUID], _ spaceId: String) -> Void)?

    /// Whether a tab may go to `spaceId`: a web page anywhere; a tool (an agent, a terminal, files, the editor, Git) only
    /// to a Space on the same computer, since it runs there (an agent on server A can't become one on server B). Notes
    /// live on this Mac whatever the Space.
    func canMove(_ id: UUID, toSpace spaceId: String) -> Bool {
        guard let t = info(id), t.kind == .tool else { return true }
        if (t.toolKind ?? Self.toolKind(for: t.url)) == "notes" { return true }
        return spaceMachine(t.spaceId ?? "") == spaceMachine(spaceId)
    }

    /// Tells the conversation of an agent tab that moved (`announce`: this device moved it; one another device moved
    /// was already moved there), so its Space's badge and lists follow it.
    var onMoveAgent: ((_ threadId: String, _ spaceId: String) -> Void)?
    /// The moves `pushAgentTabSpaces` last asked for, per conversation.
    private var askedMoves: [String: (space: String, at: Date)] = [:]

    /// What goes with a tab that moved to another Space: a tool works in its tab's Space, so it opens again in the new
    /// one, and an agent's conversation moves there too.
    private func carryToSpace(_ id: UUID, _ spaceId: String, announce: Bool) {
        guard let t = info(id) else { return }
        if let h = hosts[id] {
            h.setPageSpace(spaceId)
            if t.kind == .tool { h.reload() }
        }
        if announce, t.kind == .tool, let thread = Self.agentRunId(for: t.url) { onMoveAgent?(thread, spaceId) }
    }

    /// Agent tabs whose conversation is in another Space (moved before conversations went along, or the move didn't
    /// reach it): the conversation goes to its tab's Space, so that Space's badge and lists follow it. `runSpace` is the
    /// Space each conversation is in as far as this Mac has heard (nil: not heard of yet). `all`: also ask for the ones
    /// not heard of yet (the Core leaves one that's already there as it is) — an idle conversation isn't reported until
    /// it runs, so a check that waited for it never moved it. A conversation shown by tabs in two Spaces is left alone.
    func pushAgentTabSpaces(all: Bool = false, runSpace: (String) -> String?) {
        var spaces: [String: Set<String>] = [:]
        for t in tabs where t.kind == .tool {
            if let thread = Self.agentRunId(for: t.url), let sid = t.spaceId { spaces[thread, default: []].insert(sid) }
        }
        let now = Date()
        for (thread, sids) in spaces where sids.count == 1 {
            let sid = sids.first!
            let known = runSpace(thread)
            guard known.map({ $0 != sid }) ?? all else { continue }
            // Asked a moment ago: not again on every update (a move the Core refuses would be asked forever).
            if let last = askedMoves[thread], last.space == sid, now.timeIntervalSince(last.at) < 60 { continue }
            askedMoves[thread] = (sid, now)
            onMoveAgent?(thread, sid)
        }
    }

    /// A tab dragged here from another Space (held over this Space's icon, the sidebar switched Spaces under the drag)
    /// joins this Space before it's placed. False when one of them can't come (a tool on another computer): the person
    /// is told why and nothing moves.
    func bringIntoCurrentSpace(_ ids: [UUID]) -> Bool {
        guard let sid = currentSpaceId else { return true }
        let foreign = ids.filter { id in info(id).map { $0.spaceId != nil && $0.spaceId != sid } ?? false }
        guard !foreign.isEmpty else { return true }
        let refused = foreign.filter { !canMove($0, toSpace: sid) }
        if !refused.isEmpty { onMoveRefused?(refused, sid); return false }
        for id in foreign {
            guard let i = tabs.firstIndex(where: { $0.id == id }) else { continue }
            tabs[i].spaceId = sid
            tabs[i].folderId = nil
            if let g = tabs[i].splitId, !ids.contains(where: { o in o != id && info(o)?.splitId == g }) { tabs[i].splitId = nil }
            carryToSpace(id, sid, announce: true)
        }
        return true
    }
    /// The same for a whole split dragged here from another Space: it comes as a split, or not at all.
    func bringSplitIntoCurrentSpace(_ gid: UUID) -> Bool {
        guard let sid = currentSpaceId else { return true }
        let members = splitGroupTabs(gid)
        guard members.contains(where: { info($0)?.spaceId.map { $0 != sid } ?? false }) else { return true }
        let refused = members.filter { !canMove($0, toSpace: sid) }
        if !refused.isEmpty { onMoveRefused?(refused, sid); return false }
        moveSplitGroup(gid, toSpace: sid)
        return true
    }

    /// Move a tab to another Space (Arc's "Move to Space"). It leaves any folder or split it was in; if it was in
    /// front, focus moves to another tab of this Space, or, with `follow` (the person moved the tab they're on), the
    /// window goes with it to the other Space. A tool only goes to a Space on its computer (`canMove`) unless `force`
    /// (another device already moved it).
    func moveTab(_ id: UUID, toSpace spaceId: String, force: Bool = false, follow: Bool = false) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), tabs[i].spaceId != spaceId, !tabs[i].everywhere else { return }
        guard force || canMove(id, toSpace: spaceId) else { onMoveRefused?([id], spaceId); return }
        let wasShown = paneOrder.contains(id) || activeTabId == id
        let focused = activeTabId == id
        let from = tabs[i].spaceId
        tabs[i].spaceId = spaceId
        tabs[i].folderId = nil
        tabs[i].splitId = nil
        carryToSpace(id, spaceId, announce: !force)
        if wasShown {
            paneOrder.removeAll { $0 == id }
            if follow && focused { goWithMoved(id, leaving: from, moved: [id]) }
            else if let next = visibleTabs.first(where: { $0.id != id }) { select(next.id) }
            else { activeTabId = nil; paneOrder = []; refreshContent(); newTab() }
        }
        persistSession()
    }

    /// The window follows a tab the person moved to another Space: the Space it left opens later on one of its own
    /// tabs, and `id` is shown in its new Space (select switches Space for a tab that lives elsewhere).
    private func goWithMoved(_ id: UUID, leaving from: String?, moved: [UUID]) {
        if let from {
            if let stay = visibleTabs.first(where: { !moved.contains($0.id) && $0.spaceId == from }) { lastActiveTabBySpace[from] = stay.id }
            else { lastActiveTabBySpace[from] = nil }
        }
        activeTabId = nil
        select(id)
    }

    // MARK: - Archive (Arc: tabs you leave alone are put away, and can be reopened)

    /// Archive a web tab by hand: remember it in the Archive list, then close it.
    func archiveTab(_ id: UUID) {
        guard let t = info(id), !t.incognito, t.kind == .web, t.url.hasPrefix("http") else { return }
        ArchiveStore.shared.add(ArchivedTab(
            title: t.displayTitle, url: t.url, spaceId: t.spaceId, archivedAt: Date(),
            folderName: t.folderId.flatMap { fid in folders.first { $0.id == fid }?.name }))
        closeTab(id, force: true)
    }

    /// Reopen an archived tab in the current Space and drop it from the list.
    func restoreArchived(_ a: ArchivedTab) {
        guard let u = URL(string: a.url) else { return }
        newTab(url: u)
        ArchiveStore.shared.remove(a.id)
    }

    /// Hours of inactivity after which an unpinned tab is archived; 0 = never. Arc's default is 12.
    nonisolated static var autoArchiveHours: Int { UserDefaults.standard.object(forKey: "autoArchiveHours") as? Int ?? 168 }

    /// Archive every tab that has been left alone long enough. Pinned tabs, folder tabs, the visible panes, tabs
    /// playing audio or capturing, private tabs and tools are never touched. Returns how many were archived.
    @discardableResult
    func archiveStaleTabs(now: Date = Date(), hours: Int = BrowserModel.autoArchiveHours) -> Int {
        let visible = Set(paneOrder).union(activeTabId.map { [$0] } ?? [])
        let stale = tabs.filter { t in
            !t.pinned && !t.listPinned && t.folderId == nil && !t.incognito && t.kind == .web && t.url.hasPrefix("http")
                && !t.audible && !t.isCapturing && !visible.contains(t.id)
                && ArchiveStore.isStale(lastActive: t.lastActiveAt, now: now, hours: hours)
        }
        for t in stale { archiveTab(t.id) }
        return stale.count
    }

    private var archiveTimer: Timer?
    /// Check every few minutes (and once shortly after launch). Idempotent.
    func startAutoArchive() {
        guard archiveTimer == nil else { return }
        archiveTimer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.archiveStaleTabs() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.archiveStaleTabs() }
    }

    /// ⌘⇧T: the last closed tab, with its back/forward history when the engine kept one.
    func reopenClosedTab() {
        guard let c = closed.popLast() else { return }
        let back = c.history.filter { $0.offset < 0 }.count
        guard c.history.count > 1, c.history.contains(where: { $0.offset == 0 }) else { newTab(url: c.url); return }
        newTab(url: c.url, restoring: (c.history.map(\.url), c.history.map(\.title), back))
    }

    func selectNextTab() { cycle(+1) }
    func selectPrevTab() { cycle(-1) }
    private func cycle(_ dir: Int) {
        let pool = visibleTabs
        guard !pool.isEmpty, let cur = activeTabId,
              let i = pool.firstIndex(where: { $0.id == cur }) else {
            if let first = pool.first { select(first.id) }; return
        }
        let n = (i + dir + pool.count) % pool.count
        select(pool[n].id)
    }

    var activeURLString: String? {
        guard let u = activeTab?.url, !u.isEmpty else { return nil }
        return u
    }

    /// ⌘D: pin the current tab in the Space's Pinned section, or unpin it back to Today (as in Arc).
    func togglePinActive() {
        guard let id = activeTabId, !isPrivateWindow else { return }
        togglePinnedSection(id)
    }

    private func applyZoom(_ z: Double) {
        guard let h = activeHost else { return }
        h.setZoom(z)
        if !isPrivateWindow, let url = activeTab?.url { ZoomStore.shared.set(z, for: url) }   // remembered per domain
        objectWillChange.send()
    }
    func zoomIn()    { if let h = activeHost { applyZoom(min(3.0, h.zoom + 0.1)) } }
    func zoomOut()   { if let h = activeHost { applyZoom(max(0.4, h.zoom - 0.1)) } }
    func zoomReset() { applyZoom(1.0) }
    /// Current page zoom as a percentage (for the controls Zoom row).
    var activeZoomPercent: Int { Int((activeTabId.flatMap { hosts[$0]?.zoom } ?? 1.0) * 100 + 0.5) }

    func find(_ text: String, forward: Bool = true) { activeHost?.find(text, forward: forward) }
    func clearFind() { activeHost?.clearFind() }

    /// Run JS in the active tab (automation/testing). completion gets the stringified result.
    func evalActive(_ js: String, _ completion: @escaping (String?) -> Void) {
        if let h = activeHost { h.evaluateJS(js, completion) } else { completion(nil) }
    }

    private var activeHost: WebTabHosting? { activeTabId.flatMap { hosts[$0] } }

    /// Reconcile the structure tree with the flat `paneOrder`: keep the tree when its members match (so a
    /// resize / grid edit survives), else collapse to a simple flat row/column (so any flat membership op
    /// stays consistent). A single pane has no tree.
    private func effectivePaneTree() -> PaneNode? {
        if paneOrder.count <= 1 { return paneOrder.first.map { PaneNode(leaf: $0) } }
        if let t = paneTree {
            let treeSet = Set(t.leaves), orderSet = Set(paneOrder)
            if treeSet == orderSet { return t }                       // unchanged → keep the grid
            if orderSet.isSubset(of: treeSet) {                       // some panes closed → prune, keep grid
                var pruned: PaneNode? = t
                for gone in treeSet.subtracting(orderSet) { pruned = pruned?.removing(gone) }
                if let p = pruned, Set(p.leaves) == orderSet { return p }
            }
        }
        return PaneNode.flat(paneOrder, axis: splitAxis, fractions: splitFractions)   // added pane / mismatch → flat
    }

    /// Pages made in the background (a ⌘-clicked link, a woken Favorite) never get a pane, so nothing would tell the
    /// engine they're hidden: they'd keep rendering and running timers at full speed, and Chrome's freezing and
    /// Memory Saver (which only touch hidden pages) would skip them. Panes that leave the screen are hidden by
    /// TabHostView; this covers the rest, once each.
    private var markedHidden = Set<UUID>()
    private func hideUnmountedHosts(shown: Set<UUID>) {
        markedHidden.subtract(shown)
        markedHidden.formIntersection(hosts.keys)
        guard let engine = EngineBridge.shared.engine else { return }
        for (id, host) in hosts where !shown.contains(id) && !markedHidden.contains(id) && hostView?.hasPane(id) != true {
            engine.setVisible?(false, forView: host.view)
            markedHidden.insert(id)
        }
    }

    private func refreshContent() {
        if paneOrder.isEmpty, let a = activeTabId { paneOrder = [a] }
        let tree = effectivePaneTree()
        paneTree = tree
        let leaves = tree?.leaves ?? paneOrder        // the tree's visual order (== paneOrder for flat splits)
        let panes: [(UUID, NSView)] = leaves.compactMap { id in hosts[id].map { (id, $0.view) } }
        hostView?.show(panes: panes, focused: activeTabId, tree: tree)
        hideUnmountedHosts(shown: Set(leaves))
        // Mark the focused tab ACTIVE in its host Browser (the "one focused" among visible panes) so
        // chrome.tabs.onActivated + tab.active stay correct. Other panes keep rendering (capture_lock).
        syncEngineActiveTab()
    }

    /// Make the focused tab the active one of its Chromium tab strip.
    func syncEngineActiveTab() {
        if let aid = activeTabId, let h = hosts[aid] {
            EngineBridge.shared.engine?.setActiveContentView?(h.view)
        }
    }

    /// Turn an omnibar string into a URL: explicit scheme → as-is; looks like a host → https://;
    /// otherwise a web search. (Mirrors the web omnibar's `looksLikeUrl`, §6B.)
    static func resolve(_ entry: String) -> URL {
        let q = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        if let u = URL(string: q), let scheme = u.scheme, !scheme.isEmpty,
           scheme == "http" || scheme == "https" || scheme == "melon" || scheme == "file" ||
           scheme == "data" || scheme == "view-source" || scheme == "chrome" || scheme == "about" {
            return u
        }
        // localhost, a .localhost name, an IP address, or any host with a port ("localhost:8931", "nas:5000/x") → a URL.
        // Local addresses use http, as Chrome does (dev servers rarely have TLS).
        if !q.contains(" "), let (host, hasPort) = Self.hostAndPort(q.lowercased()) {
            let local = host == "localhost" || host.hasSuffix(".localhost") || host.hasPrefix("[")
                || host.range(of: #"^\d{1,3}(\.\d{1,3}){3}$"#, options: .regularExpression) != nil
            if local || hasPort, let u = URL(string: (local ? "http://" : "https://") + q) { return u }
        }
        // host.tld or host.tld/path with no spaces → treat as a URL.
        if !q.contains(" "), q.contains("."), let u = URL(string: "https://\(q)") {
            return u
        }
        return Prefs.shared.searchURL(q)
    }

    /// "host", "host:port", "[ipv6]:port", each optionally followed by a path, query or fragment.
    private static func hostAndPort(_ q: String) -> (String, Bool)? {
        let re = try? NSRegularExpression(pattern: #"^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?(?:[/?#].*)?$"#)
        guard let m = re?.firstMatch(in: q, range: NSRange(q.startIndex..., in: q)),
              let h = Range(m.range(at: 1), in: q) else { return nil }
        return (String(q[h]), m.range(at: 2).location != NSNotFound)
    }
}

// MARK: - Sync (records from other devices)

extension BrowserModel {
    /// A tab that arrived from another device: added hibernated (no page loads until it's opened), like a
    /// restored pinned tab.
    func insertSyncedTab(id: UUID, url: String, title: String, spaceId: String?, pinned: Bool, folderId: UUID?,
                         listPinned: Bool = false, customTitle: String? = nil, pinnedURL: String? = nil, pinnedTitle: String? = nil,
                         everywhere: Bool = false) {
        guard !isPrivateWindow, !tabs.contains(where: { $0.id == id }) else { return }
        var t = TabInfo(id: id)
        t.url = url; t.title = title; t.spaceId = spaceId; t.pinned = pinned; t.customTitle = customTitle
        t.folderId = folderId.flatMap { f in folders.contains(where: { $0.id == f }) ? f : nil }
        t.listPinned = listPinned && t.folderId == nil && !pinned
        if let pinnedURL, !pinnedURL.isEmpty { t.pinnedURL = pinnedURL; t.pinnedTitle = pinnedTitle }
        if everywhere && pinned { t.everywhere = true; t.homeSpaceId = spaceId }
        tabs.append(t)
        persistSession()
    }

    /// Many asleep tabs at once (an imported bookmarks file): the list changes once, not once per tab.
    /// Ids already here are left out; returns how many were added.
    func insertImportedTabs(_ list: [(id: UUID, url: String, title: String, folderId: UUID)], spaceId: String) -> Int {
        guard !isPrivateWindow else { return 0 }
        var seen = Set(tabs.map(\.id))
        let known = Set(folders.map(\.id))
        let fresh: [TabInfo] = list.compactMap { item in
            guard seen.insert(item.id).inserted else { return nil }
            var t = TabInfo(id: item.id)
            t.url = item.url; t.title = item.title; t.spaceId = spaceId
            t.folderId = known.contains(item.folderId) ? item.folderId : nil
            return t
        }
        guard !fresh.isEmpty else { return 0 }
        tabs.append(contentsOf: fresh)
        persistSession()
        return fresh.count
    }

    /// A tool tab another device opened for this Mac (the phone's terminal, agent, Files…): added asleep like a restored
    /// tool tab, its URL carrying the session it shows (`sid`, `run`, `path`) so it opens on the same one.
    func insertSyncedToolTab(id: UUID, kind: String, params: [String: String], title: String, spaceId: String?, folderId: UUID?,
                             listPinned: Bool = false, customTitle: String? = nil, pinned: Bool = false) {
        guard !isPrivateWindow, !tabs.contains(where: { $0.id == id }), Self.toolKinds.contains(kind) else { return }
        var p = params
        var t = TabInfo(id: id)
        t.kind = .tool; t.toolKind = kind
        t.url = Self.toolURL(kind, params: p).absoluteString
        t.title = title; t.spaceId = spaceId; t.customTitle = customTitle
        t.folderId = folderId.flatMap { f in folders.contains(where: { $0.id == f }) ? f : nil }
        t.pinned = pinned
        t.listPinned = listPinned && t.folderId == nil && !pinned
        tabs.append(t)
        persistSession()
    }

    /// Another device's edit to a tool tab this Mac has too: where it sits (folder, Pinned section) and its name.
    /// `params`/`title` nil: the other device didn't take it elsewhere or rename its page.
    func updateSyncedToolTab(id: UUID, spaceId: String?, folderId: UUID?, listPinned: Bool, customTitle: String?,
                             params: [String: String]? = nil, title: String? = nil, pinned: Bool? = nil) {
        guard let i = tabs.firstIndex(where: { $0.id == id && $0.kind == .tool }) else { return }
        if tabs[i].spaceId != spaceId, let sid = spaceId { moveTab(id, toSpace: sid, force: true) }
        guard let j = tabs.firstIndex(where: { $0.id == id }) else { return }
        let f = folderId.flatMap { f in folders.contains(where: { $0.id == f }) ? f : nil }
        // A record from an older build says nothing about Favorites: this Mac's stays.
        let fav = pinned ?? tabs[j].pinned
        let lp = listPinned && f == nil && !fav
        var t = tabs[j]
        t.pinned = fav
        t.folderId = f
        t.listPinned = lp
        t.customTitle = customTitle
        // The synced name is for a tab not loaded here: an open tool names its own.
        if let title, !title.isEmpty, hosts[id] == nil || CloudSync.isToolName(t.title),
           !CloudSync.isToolName(title) || CloudSync.isToolName(t.title) { t.title = title }
        if let params, let kind = t.toolKind ?? Self.toolKind(for: t.url) {
            // Compared as queries: the same place can be spelled in another order.
            let here = Dictionary((URLComponents(string: t.url)?.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
            let same = CloudSync.toolTabParams(["sid": here["sid"] ?? "", "runId": here["run"] ?? "", "path": here["path"] ?? "",
                                                "params": here]) == params
            if !same {
                let url = Self.toolURL(kind, params: params).absoluteString
                if hosts[id] != nil { t.syncedURL = url } else { t.url = url }
            }
        }
        guard t != tabs[j] else { return }
        tabs[j] = t
        persistSession()
    }

    /// Splits as other devices' records have them: `wanted` is each tab's split (nil = none), `layouts` their layouts.
    /// A split with fewer than two of its tabs here doesn't show (its records keep it whole for the other devices).
    func applySyncedSplits(_ wanted: [UUID: UUID?], layouts: [UUID: SavedSplitLayout]) {
        var changed = false
        for (id, g) in wanted {
            guard let i = tabs.firstIndex(where: { $0.id == id }), tabs[i].splitId != g, !tabs[i].incognito else { continue }
            tabs[i].splitId = g
            changed = true
        }
        for (gid, l) in layouts {
            var n = l
            if let old = splitLayouts[gid] { n.name = n.name ?? old.name; n.icon = n.icon ?? old.icon }
            if splitLayouts[gid].map({ $0.tree != n.tree || $0.axisVertical != n.axisVertical || $0.fractions != n.fractions }) ?? true {
                splitLayouts[gid] = n
                changed = true
            }
        }
        guard changed else { return }
        healSplitGroups()
        persistSession()
    }

    /// Run many tab and folder changes (an import) and save the session once at the end, not after each one.
    func performBatch(_ body: () -> Void) {
        let was = restoring
        restoring = true
        body()
        restoring = was
        persistSession()
    }

    /// Apply another device's edit to a tab. The page itself is only navigated when it isn't on screen here.
    /// `url`/`title` nil: the other device didn't change them.
    func updateSyncedTab(id: UUID, url: String?, title: String?, spaceId: String?, pinned: Bool, folderId: UUID?,
                         listPinned: Bool = false, customTitle: String? = nil, pinnedURL: String? = nil, pinnedTitle: String? = nil,
                         everywhere: Bool? = nil) {
        guard let i = tabs.firstIndex(where: { $0.id == id }) else { return }
        // A Favorite of every Space follows the screen here: another device's Space for it is where its record is filed.
        if everywhere ?? tabs[i].everywhere, let sid = spaceId {
            if tabs[i].everywhere { tabs[i].homeSpaceId = sid }
        } else if tabs[i].spaceId != spaceId, let sid = spaceId { moveTab(id, toSpace: sid, force: true) }
        guard let j = tabs.firstIndex(where: { $0.id == id }) else { return }
        // Worked on a copy and written back only when something differs: every write publishes the tab list (a
        // sidebar redraw in every window) and saves the session, and records arrive every few seconds.
        var t = tabs[j]
        t.pinned = pinned
        t.folderId = folderId.flatMap { f in folders.contains(where: { $0.id == f }) ? f : nil }
        t.listPinned = listPinned && t.folderId == nil && !pinned
        // A rename on another device (else this Mac's next push would put the old name back).
        t.customTitle = customTitle
        // Another device's pinned URL (Edit Pinned Page there). A record without one (an older Melon) keeps this Mac's.
        if let pinnedURL, !pinnedURL.isEmpty, pinnedURL != t.pinnedURL {
            t.pinnedURL = pinnedURL; t.pinnedTitle = pinnedTitle; t.pinnedLanding = nil
        } else if let pinnedURL, pinnedURL == t.pinnedURL, let pinnedTitle, !pinnedTitle.isEmpty {
            // The same pinned page under its newer title (else the two Macs swapped titles back and forth).
            t.pinnedTitle = pinnedTitle
        }
        Self.takeSynced(&t, url: url, title: title, loaded: hosts[id] != nil, onScreen: paneOrder.contains(id))
        if let everywhere {
            if everywhere, !t.everywhere, t.pinned { t.everywhere = true; t.homeSpaceId = spaceId ?? t.spaceId }
            else if !everywhere { t.everywhere = false }
        }
        guard t != tabs[j] else { return }
        tabs[j] = t
        shareDefinition(of: id)
        persistSession()
    }

    /// Another device's address and title for a tab (nil: it didn't change there). A loaded page isn't moved under
    /// anyone: the address is remembered and loaded when the tab is next opened (see `syncedURL`); off screen, the row
    /// already says where it will be, also when that page's name arrives after its address.
    static func takeSynced(_ t: inout TabInfo, url: String?, title: String?, loaded: Bool, onScreen: Bool) {
        if let url, t.url != url, URL(string: url) != nil {
            if loaded {
                t.syncedURL = url
                t.syncedTitle = onScreen ? title : nil
                if !onScreen, let title, !title.isEmpty { t.title = title }
            } else {
                t.url = url; t.title = title ?? url
            }
            return
        }
        if url != nil { t.syncedURL = nil; t.syncedTitle = nil }
        // A name that arrived after its page (a slow page, an app renaming itself).
        guard let title, !title.isEmpty else { return }
        if !loaded || (t.syncedURL != nil && !onScreen) { t.title = title }
        else if t.syncedURL != nil { t.syncedTitle = title }
    }

    /// The pinned URL a synced record gives a tab that just went back into its folder (it waited in Today, where a tab
    /// has none).
    func adoptSyncedPinnedURL(_ id: UUID, _ url: String, title: String?) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), !url.isEmpty, tabs[i].keepsHomePage,
              tabs[i].pinnedURL != url else { return }
        tabs[i].pinnedURL = url; tabs[i].pinnedTitle = title; tabs[i].pinnedLanding = nil
        persistSession()
    }

    /// Create or update a folder with a given id (from another device).
    func upsertSyncedFolder(id: UUID, name: String, spaceId: String?, collapsed: Bool, parentId: UUID? = nil) {
        // A folder can't sit inside itself, or inside one of its own folders.
        var parent = parentId
        var cur = parentId, hops = 0
        while let c = cur {
            if c == id || hops > 64 { parent = nil; break }
            cur = folders.first { $0.id == c }?.parentId; hops += 1
        }
        if let i = folders.firstIndex(where: { $0.id == id }) {
            folders[i].name = name; folders[i].spaceId = spaceId; folders[i].collapsed = collapsed; folders[i].parentId = parent
        } else {
            folders.append(TabFolder(id: id, name: name, spaceId: spaceId, collapsed: collapsed, parentId: parent))
        }
        persistSession()
    }

    /// Lay out one container of a Space's Pinned section (nil: its top level) as `source` lists it: folder and tab ids
    /// mixed, in another browser's order (an import). Folders and tabs live in separate lists, so without this the
    /// container would show its folders first. Only items the person hasn't placed yet move (ids not in `pinnedOrder`),
    /// so importing again keeps what they arranged since; ids `source` doesn't list keep their order. `moving` are ids
    /// that move anyway (tabs just put back into this container).
    func adoptPinnedOrder(_ source: [UUID], in parent: UUID?, space: String, moving: Set<UUID> = []) {
        let shown = pinnedChildren(of: parent, space: space, pool: tabs.filter { $0.spaceId == space && !$0.pinned }).map(\.id)
        let placed = Set(pinnedOrder)
        let fresh = Set(source.filter { !placed.contains($0) || moving.contains($0) })
        guard !fresh.isEmpty, !shown.isEmpty else { return }
        let line = PinnedOrder.adopting(source, fresh: fresh, in: shown)
        pinnedOrder = PinnedOrder.placing(line, among: line, before: nil, in: pinnedOrder)
        persistSession()
    }

    /// What a tab's page reports (address and title), as the engine would: for tests of what sync does with it.
    func setPageForTesting(_ id: UUID, url: String, title: String) {
        guard let i = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[i].url = url; tabs[i].title = title
    }

    /// The synced name, for a tool tab that isn't loaded here and only has its tool's own.
    func adoptSyncedToolTitle(_ title: String, for id: UUID) {
        guard let i = tabs.firstIndex(where: { $0.id == id && $0.kind == .tool }), hosts[id] == nil,
              tabs[i].title != title, !CloudSync.isToolName(title) else { return }
        tabs[i].title = title
        persistSession()
    }

    /// A page's title, for a sleeping tab that was saved without one (an imported bookmark named from its page).
    func setTitle(_ title: String, forUntitled id: UUID) {
        guard let i = tabs.firstIndex(where: { $0.id == id }), hosts[id] == nil,
              tabs[i].title.isEmpty || tabs[i].title == tabs[i].url else { return }
        tabs[i].title = title
    }

    /// Reorder tabs and folders by the synced `order` values, within each sidebar group (a Space's Favorites, its Today,
    /// one container of its Pinned section) only: the values of different groups aren't comparable, and sorting the
    /// whole tab list by them moved a Favorite without a value past others whenever other tabs sat between them. Ties go
    /// by id, as on Melon Mobile; anything without a value keeps its place.
    func applySyncedOrder(tabOrder: [UUID: Double], folderOrder: [UUID: Double]) {
        let tabById = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let tabIds = FavoritesOrder.sortedInGroups(tabs.map(\.id), group: { id in
            let t = tabById[id]!
            let section = t.pinned ? "favorites" : t.folderId.map { "folder:\($0.uuidString)" } ?? (t.listPinned ? "pinned" : "today")
            return AnyHashable([t.recordSpaceId ?? "", section])
        }, value: { tabOrder[$0] }, tie: { $0.uuidString })
        if tabIds != tabs.map(\.id) { tabs = tabIds.compactMap { tabById[$0] } }
        let folderById = Dictionary(folders.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let folderIds = FavoritesOrder.sortedInGroups(folders.map(\.id), group: { id in
            let f = folderById[id]!
            return AnyHashable([f.spaceId ?? "", f.parentId?.uuidString ?? ""])
        }, value: { folderOrder[$0] }, tie: { $0.uuidString })
        if folderIds != folders.map(\.id) { folders = folderIds.compactMap { folderById[$0] } }
        // Folders and tabs share one sequence of positions, which is how they mix in the Pinned section.
        let mixed = PinnedOrder.merging(synced: tabOrder.merging(folderOrder) { a, _ in a }, into: pinnedOrder)
        if mixed != pinnedOrder { pinnedOrder = mixed }
        persistSession()
    }
}

extension NSPasteboard {
    /// Put a URL on the clipboard as one clean line: no surrounding whitespace, no line breaks or tabs anywhere (a URL
    /// pasted from a wrapped page or a terminal can carry them), and any space left inside percent-encoded.
    func copyURL(_ raw: String) {
        let clean = raw.unicodeScalars.filter { !CharacterSet.newlines.contains($0) && $0 != "\t" }
        let s = String(String.UnicodeScalarView(clean)).trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: " ", with: "%20")
        guard !s.isEmpty else { return }
        clearContents()
        setString(LinkCleaner.clean(s), forType: .string)
    }

    /// Several links, one per line, each cleaned as `copyURL` does.
    func copyURLs(_ raws: [String]) {
        let lines = raws.compactMap { raw -> String? in
            let clean = raw.unicodeScalars.filter { !CharacterSet.newlines.contains($0) && $0 != "\t" }
            let s = String(String.UnicodeScalarView(clean)).trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: " ", with: "%20")
            return s.isEmpty ? nil : LinkCleaner.clean(s)
        }
        guard !lines.isEmpty else { return }
        clearContents()
        setString(lines.joined(separator: "\n"), forType: .string)
    }
}

extension BrowserModel {
    /// Test hook (--melon-test-lifecycle): load every tab of the Space, return to the first, discard the hidden
    /// ones through the engine (Chrome's Memory Saver path), then reopen one and check it reloaded in place.
    func runLifecycleTest() {
        func at(_ t: Double, _ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: body) }
        func report(_ tag: String, _ ids: [UUID]) {
            let e = EngineBridge.shared.engine
            let live = ids.compactMap { self.lifecycleHost($0) }
            let gone = live.filter { e?.isViewDiscarded?($0.view) == true }.count
            let loading = live.filter { $0.info.isLoading }.count
            NSLog("[Melon] lifecycle-test: %@: %d loaded, %d of them discarded, %d loading", tag, live.count, gone, loading)
        }
        at(6) {
            let ids = self.visibleTabs.map(\.id)
            let opened = Double(ids.count) * 2.5 + 2
            for t in [5.0, 10, 15, 20] { at(opened + t) { report("after opening +\(Int(t))s", ids) } }
            for t in [0.3, 1, 2, 4, 8, 12] { at(opened + 23 + t) { report("after discarding +\(t)s", ids) } }
            NSLog("[Melon] lifecycle-test: %d tabs, %d loaded at launch", ids.count, ids.filter { self.lifecycleHost($0) != nil }.count)
            for (i, id) in ids.enumerated() { at(Double(i) * 2.5) { self.select(id) } }
            at(Double(ids.count) * 2.5 + 2) {
                if let first = ids.first { self.select(first) }
                NSLog("[Melon] lifecycle-test: all opened; %d loaded", ids.filter { self.lifecycleHost($0) != nil }.count)
            }
            at(Double(ids.count) * 2.5 + 25) {
                guard let engine = EngineBridge.shared.engine, ProcessInfo.processInfo.environment["MELON_TEST_NO_DISCARD"] == nil else { return }
                var n = 0
                for id in ids.dropFirst() { if let h = self.lifecycleHost(id), engine.unloadView?(h.view, trigger: UnloadTrigger.user.rawValue) == true { n += 1 } }
                NSLog("[Melon] lifecycle-test: discarded %d of %d hidden tabs", n, ids.count - 1)
            }
            for t in [18.0, 22, 26, 30, 34, 38] { at(opened + 23 + t) { report("after discarding +\(t)s", ids) } }
            at(Double(ids.count) * 2.5 + 40) {
                guard ids.count > 1, ProcessInfo.processInfo.environment["MELON_TEST_NO_REOPEN"] == nil else { return }
                NSLog("[Melon] lifecycle-test: reopening %@", self.info(ids[1])?.url ?? "")
                self.select(ids[1])
            }
            at(Double(ids.count) * 2.5 + 52) {
                guard ids.count > 1, let h = self.lifecycleHost(ids[1]) else { return }
                let gone = EngineBridge.shared.engine?.isViewDiscarded?(h.view) ?? true
                NSLog("[Melon] lifecycle-test: reopened tab discarded=%@ title=%@", gone ? "yes" : "no", h.info.title)
            }
        }
    }
}

/// The sidebar row's hover button. A Pinned-section tab is kept when it's closed, so its button only puts the page to
/// sleep (−); once it's asleep the button removes it from the sidebar (✕), like closing a Today tab.
enum SidebarCloseAction: Equatable {
    /// A Today tab: closed (it can be archived or reopened).
    case close
    /// A loaded Pinned-section tab: its page is unloaded, the row stays.
    case unload
    /// A sleeping Pinned-section tab: removed from the sidebar.
    case remove

    static func of(inPinnedSection: Bool, asleep: Bool, active: Bool) -> SidebarCloseAction {
        guard inPinnedSection else { return .close }
        return asleep && !active ? .remove : .unload
    }

    var symbol: String { self == .unload ? "minus" : "xmark" }
    var title: String {
        switch self {
        case .close: return L10n.t("Close Tab")
        case .unload: return L10n.t("Unload Tab")
        case .remove: return L10n.t("Remove from Sidebar")
        }
    }
    var help: String {
        switch self {
        case .close: return L10n.t("Close Tab")
        case .unload: return L10n.t("Unload Tab (it stays in the sidebar)")
        case .remove: return L10n.t("Remove from Sidebar")
        }
    }
}
