import Foundation
import Observation
#if canImport(SwiftUI)
import SwiftUI
#endif
import MelonKit

/// What fills the screen: a web tab, or a synced Space's tool tab (mini-app). `nil` = the fresh search screen.
enum Route: Hashable {
    case web(TabRef)
    case tool(tabId: String)
    /// A synced Space's notes (docs/NOTES.md §7.3): on the phone, synced through Melon Cloud, no computer needed.
    case notes(spaceId: String)
}

enum AppSheet: Identifiable, Hashable {
    case history, favorites, downloads, archive, settings, account, pair(String?), reader, syncKey, approveDevice, pageOptions
    /// One synced Space's settings (by its id).
    case spaceSettings(String)
    var id: String {
        switch self {
        case .history: "history"
        case .favorites: "favorites"
        case .downloads: "downloads"
        case .archive: "archive"
        case .settings: "settings"
        case .account: "account"
        case .pair(let s): "pair-\(s ?? "")"
        case .reader: "reader"
        case .pageOptions: "page-options"
        case .syncKey: "sync-key"
        case .approveDevice: "approve-device"
        case .spaceSettings(let id): "space-settings-\(id)"
        }
    }
}

/// A hardware-keyboard shortcut of the app (`AppModel.perform`).
enum AppShortcut: Equatable {
    case newTab, closeTab, reload, back, forward, nextTab, previousTab, spaces, splitView, sidebar, openLocation
    /// ⌘1…⌘9.
    case tab(Int)
}

/// The app's root state: which Space and tab are showing, the live pages, and the sheets.
@Observable @MainActor
final class AppModel {
    static let phoneSpaceId = "phone"
    static let privateSpaceId = "private"
    static let freshStartAfter: TimeInterval = 5 * 60
    static let livePageLimit = 8

    let services: MelonServices?
    let directory: any SpaceDirectory
    let phone: PhoneStore
    let downloads = DownloadManager()
    let snapshots = TabSnapshots()
    /// Which drawer folders this phone shows folded (kept on the phone only; the demo Spaces keep theirs apart).
    let folds: FolderFoldStore
    let isDemo: Bool
    /// Every synced Space's notes (the demo keeps its own, apart from the real ones).
    let notes: NotesStore

    /// The Space the drawer opens on and new tabs go to.
    var selectedSpaceId: String = AppModel.phoneSpaceId {
        didSet {
            // Which way the iPad's sidebar slides: toward the Space's place in the switcher.
            let ids = spaceIds
            if let a = ids.firstIndex(of: oldValue), let b = ids.firstIndex(of: selectedSpaceId), a != b { padSlideForward = b > a }
        }
    }
    /// The next Space is to the right of the one that was showing (so the sidebar slides in from the right).
    @ObservationIgnored var padSlideForward = true
    private(set) var route: Route? {
        willSet { if route != newValue { snapshotCurrentPage() } }
        // Any switch but an address-bar swipe drops a pending swipe run (its tab isn't moved up).
        didSet {
            if route != oldValue, !isSwipeSwitching { cancelSwipeRun() }
            if let route, route != oldValue { rememberRoute(route) }
            // Opening what the other pane shows swaps them rather than showing it twice.
            if padSplitOn, route != nil, route == padOther { padOther = oldValue }
        }
    }
    /// The iPad's split view is on: two panes side by side. `route` is the focused pane; `padOther` the other one's
    /// content (nil: an empty pane waiting for a tab); `padFocusIsLeft` says which side the focused pane is on.
    var padSplitOn = false
    var padOther: Route?
    var padFocusIsLeft = true

    /// Turns the split on (beside the tab next to this one, if any) or off (the focused pane stays).
    func togglePadSplit() {
        if padSplitOn { padSplitOn = false; padOther = nil; padFocusIsLeft = true; return }
        var other: Route?
        for offset in [1, -1] {
            if let n = neighbor(by: offset), n != currentRef { other = .web(n); break }
        }
        padOther = other
        padFocusIsLeft = true
        padSplitOn = true
    }

    /// Clicking the other pane makes it the focused one (the sidebar then opens tabs into it).
    func focusOtherPane() {
        guard padSplitOn else { return }
        let r = route
        route = padOther
        padOther = r
        padFocusIsLeft.toggle()
        isAddressEntryActive = route == nil
    }

    /// Closes the split, keeping the pane the person was in.
    func closePadSplit() { if padSplitOn { togglePadSplit() } }
    var isDrawerPresented = false {
        willSet {
            guard newValue && !isDrawerPresented else { return }
            // The person stopped swiping to look at the list: the tab they settled on moves up now, not 4 s later.
            finishSwipeRun()
            snapshotCurrentPage()
            // A mini app's keyboard (terminal, agent composer, a page's field) goes away with the switcher up. After
            // this change has landed: resigning inside it lets the start page's field take the open back.
            DispatchQueue.main.async { Keyboard.dismiss() }
            // Catch up with Spaces switched on (or off) for sync elsewhere since the last round, not up to a minute later.
            Task { await directory.refresh() }
        }
        // The tab left showing (a neighbour of a closed one keeps its place while the drawer is up) counts as used.
        didSet {
            guard oldValue, !isDrawerPresented else { return }
            if let ref = currentRef { touch(ref) }
        }
    }
    var isAddressEntryActive = true {
        didSet { if !isAddressEntryActive { padCommandBar = false } }
    }
    /// The iPad's command bar (the address field as a panel over the window) is open.
    var padCommandBar = false
    /// The iPad layout is on (a regular-width window on an iPad): the Spaces drawer is a sidebar beside the page, not a
    /// panel over it. Set by `RootView` from the window's size class, so a narrow Split View window keeps the phone layout.
    var padLayout = false
    /// The window is taller than wide. The sidebar's shown/hidden choice is kept separately for portrait and landscape: it
    /// can stay pinned open in landscape and out of the way in portrait. Both are remembered between launches.
    var padPortrait = false
    /// The window shares no width with the sidebar: it floats over the page.
    var padFloating = false
    /// The sidebar is showing as a popover over the page (a swipe in from the left edge), without being pinned.
    var padPeek = false
    private var padPinnedLandscape: Bool = UserDefaults.standard.object(forKey: "pad.sidebar.landscape") as? Bool ?? true {
        didSet { UserDefaults.standard.set(padPinnedLandscape, forKey: "pad.sidebar.landscape") }
    }
    private var padPinnedPortrait: Bool = UserDefaults.standard.object(forKey: "pad.sidebar.portrait") as? Bool ?? false {
        didSet { UserDefaults.standard.set(padPinnedPortrait, forKey: "pad.sidebar.portrait") }
    }
    /// The iPad sidebar is showing, for the way the window is held now.
    var padSidebarVisible: Bool {
        get { padPortrait ? padPinnedPortrait : padPinnedLandscape }
        set { if padPortrait { padPinnedPortrait = newValue } else { padPinnedLandscape = newValue } }
    }
    /// Windows narrower than this overlay the sidebar rather than sharing the width.
    static let padSideBySideWidth: CGFloat = 700
    static let padSidebarMinWidth: CGFloat = 240
    static let padSidebarMaxWidth: CGFloat = 440
    static let padSidebarDefaultWidth: CGFloat = 280
    /// The width while the sidebar's edge is dragged: a little past the narrowest, so there is something to let go of.
    static func padSidebarDragWidth(_ width: CGFloat) -> CGFloat { min(padSidebarMaxWidth, max(padSidebarMinWidth - 40, width)) }

    /// The sidebar's edge was let go: well past the narrowest width it goes away, keeping the width it had.
    /// Returns whether it is to be hidden (the caller animates that).
    func padEndSidebarResize(from start: CGFloat) -> Bool {
        if padSidebarWidth < Self.padSidebarMinWidth - 25 {
            padSidebarWidth = start
            return true
        }
        padSidebarWidth = max(Self.padSidebarMinWidth, padSidebarWidth)
        return false
    }

    /// A tap outside a sidebar that is over the page puts it away.
    func padDismissSidebarOverlay() {
        padPeek = false
        if padFloating { padSidebarVisible = false }
    }

    /// The route changed in the iPad layout. A Space switch brought its tab up: the sidebar stays, to keep moving between
    /// Spaces. Choosing a tab puts a popover or a floating sidebar away.
    func padRouteChanged() {
        if let switched = padSpaceSwitchRoute, switched == route { padSpaceSwitchRoute = nil; return }
        padPeek = false
        if padFloating, padSidebarVisible { padSidebarVisible = false }
    }

    /// The sidebar's width, dragged by its edge. Remembered between launches.
    var padSidebarWidth: CGFloat = {
        let w = UserDefaults.standard.double(forKey: "pad.sidebar.width")
        return w >= 240 ? min(w, 460) : 320
    }() {
        didSet { UserDefaults.standard.set(Double(padSidebarWidth), forKey: "pad.sidebar.width") }
    }
    /// The address field edits the current page (`false`) or opens a new tab (`true`).
    var addressOpensNewTab = true
    /// Bumped to put the keyboard in the address field (it may already be on screen).
    private(set) var addressFocusToken = 0
    var sheet: AppSheet?
    /// A split group whose views are being offered ("Select a view").
    var pendingPairURL: String?

    private(set) var privateTabs: [LocalTab] = []
    /// The tab the carousel closed last, offered back by the drawer's Undo toast for a few seconds.
    private(set) var recentlyClosed: ClosedTab?
    private(set) var isPrivateActive = false
    @ObservationIgnored private(set) var privateStore = WebProfile.nonPersistent()

    @ObservationIgnored private var pages: [TabRef: WebPage] = [:]
    /// The page a tab was opened from (target=_blank), while that tab hasn't shown a page of its own.
    @ObservationIgnored private var openers: [TabRef: TabRef] = [:]
    @ObservationIgnored private var lru: [TabRef] = []
    @ObservationIgnored private var backgroundedAt: Date?
    /// Agent sessions across the Spaces with a computer: the switcher's badges and the start page's agents.
    let agentActivity = AgentActivity()
    /// Per synced tab, the address its page showed here last: the phone writes a tab's address and title only when it
    /// navigated HERE since (as the desktop does), never because it merely loaded what another device left there (a
    /// redirect to a mobile site, a title that changes on its own), so devices don't rewrite each other's tabs.
    @ObservationIgnored private var seenSyncedURL: [String: String] = [:]
    /// Synced tabs this phone just opened: their first load names them (the record was written with the host only).
    @ObservationIgnored private var openedHere: Set<String> = []
    /// Address-bar swipes in progress: tabs passed on the way aren't moved up, only the one settled on (`TabSwipeRun`).
    @ObservationIgnored private var swipeRun = TabSwipeRun<TabRef>()
    @ObservationIgnored private var swipeSettleTask: Task<Void, Never>?
    @ObservationIgnored private var isSwipeSwitching = false

    init(services: MelonServices?, directory: any SpaceDirectory, phone: PhoneStore, isDemo: Bool = false) {
        self.services = services
        self.directory = directory
        self.phone = phone
        self.isDemo = isDemo
        folds = isDemo ? FolderFoldStore(key: "melon.folderFolds.demo") : FolderFoldStore()
        notes = isDemo ? DemoNotes.store() : (services?.notes ?? NotesStore())
        phone.archiveStaleTabs(except: nil)
    }

    // MARK: - Spaces

    var isPhoneSelected: Bool { selectedSpaceId == Self.phoneSpaceId }
    var isPrivateSelected: Bool { selectedSpaceId == Self.privateSpaceId }
    /// Whose history the address field and History show: the selected Space's (This Phone's while browsing privately).
    var historyProfile: String { isPrivateSelected ? Self.phoneSpaceId : selectedSpaceId }
    var selectedSyncedSpace: SyncedSpace? { directory.space(id: selectedSpaceId) }

    /// Spaces in the selector: This Phone, the synced ones, and Private while it's open.
    var spaceIds: [String] {
        // The iPad has no This Phone Space while there are synced ones: its sidebar is where tabs live, in the Spaces.
        var ids = (padLayout && !directory.spaces.isEmpty ? [] : [Self.phoneSpaceId]) + directory.spaces.map(\.id)
        if isPrivateActive { ids.append(Self.privateSpaceId) }
        return ids
    }

    /// The iPad's selection moves to a Space it lists, except while a tab on This iPad is on screen (a link opened from
    /// another app): selecting a Space would put that Space's tab in its place.
    func padSelectListedSpace() {
        if case .web(.phone) = route, selectedSpaceId == Self.phoneSpaceId { return }
        if !spaceIds.contains(selectedSpaceId), let first = spaceIds.first { selectedSpaceId = first }
    }

    func theme(for spaceId: String) -> SpaceTheme {
        switch spaceId {
        case Self.phoneSpaceId: .phone
        case Self.privateSpaceId: .privateBrowsing
        default: directory.space(id: spaceId).map(SpaceTheme.init(space:)) ?? .phone
        }
    }

    /// This Phone follows the system appearance; synced Spaces keep their own tone.
    func theme(for spaceId: String, system: ColorScheme) -> SpaceTheme {
        spaceId == Self.phoneSpaceId && system == .light ? .phoneLight : theme(for: spaceId)
    }

    func name(for spaceId: String) -> String {
        switch spaceId {
        case Self.phoneSpaceId: ThisDevice.spaceName
        case Self.privateSpaceId: L("Private")
        default: directory.space(id: spaceId)?.name ?? L("Space")
        }
    }

    /// The Space of what's on screen (for tinting the chrome).
    var activeSpaceId: String {
        switch route {
        case .web(.phone): Self.phoneSpaceId
        case .web(.privateTab): Self.privateSpaceId
        case .web(.synced(let id)), .tool(let id): directory.tab(id: id)?.spaceId ?? selectedSpaceId
        case .notes(let spaceId): spaceId
        case nil: selectedSpaceId
        }
    }

    var activeTheme: SpaceTheme { theme(for: activeSpaceId) }

    /// Double-tapping the Spaces button: a new tab on This Phone, the address panel up over what's on screen.
    func quickPhoneTab() {
        isDrawerPresented = false
        newTabPanel()
    }

    /// The address panel for a new tab, over whatever is on screen (Arc's): the page, agent or tool stays under it, and
    /// dismissing the panel goes back to it. A new tab opens on This Phone unless a Space's own New Tab asked for that
    /// Space. With nothing on screen it is the full new-tab screen.
    func newTabPanel(in requested: String? = nil) {
        // Unasked, a new tab opens on This Phone; on the iPad, in the Space being used.
        let spaceId = requested ?? (padLayout && spaceIds.contains(activeSpaceId) ? activeSpaceId : spaceIds.first ?? Self.phoneSpaceId)
        Haptics.tap()
        selectedSpaceId = spaceId
        addressOpensNewTab = true
        isAddressEntryActive = true
        // The iPad's new tab opens its command bar at once (a second tap on the address would just be in the way).
        if padLayout { padCommandBar = true }
        if !isDrawerPresented { addressFocusToken += 1 }
    }

    /// ⌘1…⌘9: the nth tab of the Space on screen.
    func openTab(number n: Int) {
        let refs = tabOrder(spaceId: activeSpaceId)
        guard n >= 1, n <= refs.count else { return }
        open(refs[n - 1])
    }

    /// The app's hardware-keyboard shortcuts that aren't attached to a visible control.
    func perform(_ shortcut: AppShortcut) {
        switch shortcut {
        case .newTab: isDrawerPresented = false; newTabPanel()
        case .closeTab: if let ref = currentRef { close(ref) }
        case .reload: currentPage?.reload()
        case .back: currentPage?.goBack()
        case .forward: currentPage?.goForward()
        case .nextTab: switchTab(by: 1)
        case .previousTab: switchTab(by: -1)
        case .spaces: if isDrawerPresented { isDrawerPresented = false } else { showDrawer() }
        case .splitView: togglePadSplit()
        case .sidebar: showDrawer()
        case .openLocation: showSearch(newTab: false)
        case .tab(let n): openTab(number: n)
        }
    }

    /// Opens the drawer on the Space of what's on screen (it may have been left on another one).
    func showDrawer() {
        if spaceIds.contains(activeSpaceId) { selectedSpaceId = activeSpaceId }
        // On the iPad the Spaces button shows or hides the sidebar (there is no panel to bring up).
        if padLayout {
            withAnimation(.spring(response: 0.42, dampingFraction: 0.88)) {
                if padPeek {
                    // The popover's own button pins it (beside the page when there is room).
                    padPeek = false
                    if !padFloating { padSidebarVisible = true }
                } else {
                    padSidebarVisible.toggle()
                }
            }
            return
        }
        isDrawerPresented = true
    }

    // MARK: - The tab a Space was left on (iPad)

    /// Per Space, what was on screen in it last. Synced tabs are also remembered between launches.
    @ObservationIgnored private var lastRouteBySpace: [String: Route] = [:]
    /// The route a Space switch just set, so a floating sidebar stays up while moving between Spaces.
    @ObservationIgnored var padSpaceSwitchRoute: Route??
    private static let lastTabsKey = "pad.lastTabBySpace"

    private func rememberRoute(_ route: Route) {
        let space: String?
        var syncedId: String?
        switch route {
        case .web(.phone): space = Self.phoneSpaceId
        case .web(.privateTab): space = Self.privateSpaceId
        case .web(.synced(let id)), .tool(let id): space = directory.tab(id: id)?.spaceId; syncedId = id
        case .notes(let id): space = id
        }
        guard let space else { return }
        lastRouteBySpace[space] = route
        guard let syncedId, !isDemo else { return }
        var saved = (UserDefaults.standard.dictionary(forKey: Self.lastTabsKey) as? [String: String]) ?? [:]
        saved[space] = syncedId
        UserDefaults.standard.set(saved, forKey: Self.lastTabsKey)
    }

    /// The iPad moved to another Space: its most recent tab comes on screen (its first tab if none was used here yet,
    /// its start page if it has none).
    func padShowRecentTab(of spaceId: String) {
        guard padLayout, !padCommandBar, spaceId == selectedSpaceId else { return }
        if route != nil, activeSpaceId == spaceId { return }
        let before = route
        defer { padSpaceSwitchRoute = route != before ? .some(route) : nil }
        if let last = lastRouteBySpace[spaceId] {
            switch last {
            case .web(let ref) where exists(ref): open(ref, touch: false); return
            case .tool(let id):
                if let tab = directory.tab(id: id), tab.spaceId == spaceId { open(synced: tab); return }
            case .notes where spaceHasNotes(spaceId): openNotes(in: spaceId); return
            default: break
            }
        }
        let saved = (UserDefaults.standard.dictionary(forKey: Self.lastTabsKey) as? [String: String])?[spaceId]
        if let saved, let tab = directory.tab(id: saved), tab.spaceId == spaceId { open(synced: tab); return }
        // Not a favorite that lives in another Space (shown here on its own page): opening it would select that Space and
        // send the switch straight back.
        let own = tabOrder(spaceId: spaceId).first { ref in
            guard case .synced(let id) = ref, let tab = directory.tab(id: id) else { return true }
            return tab.spaceId == spaceId
        }
        if let own { open(own, touch: false); return }
        route = nil
    }

    // MARK: - Tabs of a Space

    /// Web tabs in the order the drawer lists them. This Phone and Private are most recently used first (pinned tabs on
    /// top, in their own order); a synced Space keeps its desktop sidebar order, which the phone never rewrites.
    func tabOrder(spaceId: String) -> [TabRef] {
        switch spaceId {
        case Self.phoneSpaceId:
            return TabRecency.order(phone.tabs, id: { TabRef.phone($0.id) }, pinned: \.pinned, manualOrder: \.order, lastUsed: \.lastOpened)
        case Self.privateSpaceId:
            return TabRecency.order(privateTabs, id: { TabRef.privateTab($0.id) }, pinned: { _ in false }, manualOrder: \.order,
                                    lastUsed: \.lastOpened)
        default:
            // The drawer's order (Favorites, Pinned with folders, Today): sorting by raw `order` interleaved those groups.
            return DrawerSections.build(directory: directory, spaceId: spaceId).tabsInDisplayOrder
                .filter { $0.webURL != nil && $0.splitId == nil }.map { .synced($0.id) }
        }
    }

    func tabCount(spaceId: String) -> Int {
        switch spaceId {
        case Self.phoneSpaceId: phone.tabs.count
        case Self.privateSpaceId: privateTabs.count
        default: DrawerSections.build(directory: directory, spaceId: spaceId).rowCount
        }
    }

    func url(for ref: TabRef) -> URL? {
        switch ref {
        case .phone(let id): phone.tabs.first { $0.id == id }.flatMap { URL(string: $0.url) }
        case .privateTab(let id): privateTabs.first { $0.id == id }.flatMap { URL(string: $0.url) }
        case .synced(let id): directory.tab(id: id)?.webURL
        }
    }

    func title(for ref: TabRef) -> String {
        if let p = pages[ref], !p.shownTitle.isEmpty { return p.shownTitle }
        switch ref {
        case .phone(let id): return phone.tabs.first { $0.id == id }?.title ?? ""
        case .privateTab(let id): return privateTabs.first { $0.id == id }?.title ?? ""
        case .synced(let id): return directory.tab(id: id).map(shownTitle) ?? ""
        }
    }

    /// A synced tab's name: the person's rename, else for an agent tab its conversation's current title (the tab record
    /// keeps the name it had when it was opened, e.g. "Agent", while the desktop follows the conversation), else the record's.
    func shownTitle(_ tab: SyncedTab) -> String {
        if let c = tab.customTitle, !c.isEmpty { return c }
        if case .tool(.agents, _, let runId?, _) = tab.content, let t = agentActivity.title(forThread: runId) { return t }
        // A notes tab is named after the note it is on (an older computer saved it as "Notes").
        if tab.toolKind == .notes, let id = tab.toolParam("note"), let note = notes.node(id: id) { return note.shownTitle }
        return tab.shownTitle
    }

    func exists(_ ref: TabRef) -> Bool {
        switch ref {
        case .phone(let id): phone.tabs.contains { $0.id == id }
        case .privateTab(let id): privateTabs.contains { $0.id == id }
        case .synced(let id): directory.tab(id: id) != nil
        }
    }

    // MARK: - Pages

    var currentRef: TabRef? { if case .web(let ref) = route { ref } else { nil } }
    var currentPage: WebPage? { currentRef.map(page(for:)) }

    func page(for ref: TabRef) -> WebPage {
        if let p = pages[ref] { touchLRU(ref); return p }
        let p = makePage(for: ref)
        p.host = self
        pages[ref] = p
        touchLRU(ref)
        return p
    }

    func livePage(_ ref: TabRef) -> WebPage? { pages[ref] }

    /// Photographs the This Phone or private page on screen for the tab carousel.
    func snapshotCurrentPage() {
        guard case .web(let ref) = route, !ref.isSynced, let page = pages[ref] else { return }
        snapshots.capture(page)
    }

    private func touchLRU(_ ref: TabRef) {
        lru.removeAll { $0 == ref }
        lru.append(ref)
        while lru.count > Self.livePageLimit, let old = lru.first(where: { $0 != currentRef }) {
            lru.removeAll { $0 == old }
            pages.removeValue(forKey: old)
        }
    }

    // MARK: - Navigation

    /// Shows a tab. `touch` marks it as just used, which moves it to the front of the drawer's newest-first carousel;
    /// a tab shown only because its neighbour closed (or brought back by Undo) keeps its place.
    func open(_ ref: TabRef, touch: Bool = true) {
        guard exists(ref) || pages[ref] != nil else { return }
        route = .web(ref)
        isAddressEntryActive = false
        switch ref {
        case .phone(let id): selectedSpaceId = Self.phoneSpaceId; if touch { phone.updateTab(id: id, touched: true) }
        case .privateTab(let id):
            selectedSpaceId = Self.privateSpaceId
            if touch, let i = privateTabs.firstIndex(where: { $0.id == id }) { privateTabs[i].lastOpened = .now }
        case .synced(let id): if let s = directory.tab(id: id)?.spaceId { selectedSpaceId = s }
        }
        page(for: ref).loadIfNeeded(url(for: ref))
    }

    /// Opens a synced tab: web tabs in the phone's browser, tool tabs as mini-apps.
    func open(synced tab: SyncedTab) {
        // A favorite shown in every Space (another Space's own page) stays in the Space it was opened from.
        let staying = tab.foreign == true && spaceIds.contains(selectedSpaceId) ? selectedSpaceId : nil
        selectedSpaceId = tab.spaceId
        if tab.webURL != nil {
            open(.synced(tab.id))
            if let staying { selectedSpaceId = staying }
        } else {
            route = .tool(tabId: tab.id)
            isAddressEntryActive = false
            // Opening an agent tab reads its news, as on the desktop: its badge's "finished" goes.
            if tab.toolKind == .agents, let run = AgentTabRuns.run(for: tab.id) ?? tab.content.agentRunId {
                agentActivity.markSeen(threadId: run)
            }
        }
        isDrawerPresented = false
    }

    /// Opens a synced Space's notes full screen.
    func openNotes(in spaceId: String) {
        guard spaceHasNotes(spaceId) else { return }
        selectedSpaceId = spaceId
        route = .notes(spaceId: spaceId)
        isAddressEntryActive = false
        isDrawerPresented = false
    }

    func showSearch(newTab: Bool) {
        addressOpensNewTab = newTab || currentPage == nil
        isAddressEntryActive = true
        if padLayout { padCommandBar = true }
        addressFocusToken += 1
    }

    /// The fresh search screen (Arc Search's launch state): no page, a focused field. Tabs are kept.
    func goHome() {
        route = nil
        addressOpensNewTab = true
        isAddressEntryActive = true
        // Under the drawer (its last tab just closed) the keyboard would come up over it; the field takes focus when
        // the drawer goes away.
        if !isDrawerPresented { addressFocusToken += 1 }
    }

    func submit(_ text: String) {
        guard let resolved = URLInput.resolve(text) else { return }
        let url: URL = switch resolved {
        case .url(let u): u
        case .search(let q): phone.settings.searchEngine.url(for: q)
        }
        go(to: url, httpFallback: URLInput.httpFallback(for: text, url: url))
    }

    func go(to url: URL, httpFallback: URL? = nil) {
        if !addressOpensNewTab, let page = currentPage {
            page.load(url, httpFallback: httpFallback)
            isAddressEntryActive = false
        } else {
            newTab(url: url, in: selectedSpaceId, httpFallback: httpFallback)
        }
    }

    func newTab(url: URL, in spaceId: String, title: String = "", httpFallback: URL? = nil) {
        let ref: TabRef
        switch spaceId {
        case Self.privateSpaceId:
            let t = LocalTab(url: url.absoluteString, title: title)
            privateTabs.append(t)
            ref = .privateTab(t.id)
        case Self.phoneSpaceId:
            ref = .phone(phone.addTab(url: url.absoluteString, title: title).id)
        default:
            if let t = directory.openWebTab(spaceId: spaceId, url: url.absoluteString, title: title.isEmpty ? (url.host() ?? "") : title) {
                ref = .synced(t.id)
                openedHere.insert(t.id)
            } else {
                // Sync is unavailable right now: keep the page on the phone instead of losing it.
                ref = .phone(phone.addTab(url: url.absoluteString, title: title).id)
            }
        }
        route = .web(ref)
        isAddressEntryActive = false
        page(for: ref).load(url, httpFallback: httpFallback)
        if case .phone = ref { selectedSpaceId = Self.phoneSpaceId }
    }

    func close(_ ref: TabRef) {
        let order = tabOrder(spaceId: spaceId(of: ref))
        switch ref {
        case .phone(let id): phone.closeTab(id: id); snapshots.remove(id)
        case .privateTab(let id): privateTabs.removeAll { $0.id == id }; snapshots.remove(id)
        case .synced(let id): directory.closeTab(id: id)
        }
        pages.removeValue(forKey: ref)
        openers.removeValue(forKey: ref)
        lru.removeAll { $0 == ref }
        if padOther == .web(ref) { padOther = nil }
        if currentRef == ref {
            // Arc Search: closing a tab shows its neighbour, or the fresh search when it was the last.
            let rest = order.filter { $0 != ref }
            if let i = order.firstIndex(of: ref), !rest.isEmpty {
                open(rest[min(i, rest.count - 1)], touch: false)
            } else {
                goHome()
            }
        }
    }

    /// The synced Spaces a tab of this device can move into (not kept copies, which take no edits).
    var moveTargets: [SyncedSpace] { directory.spaces.filter { !$0.isDetached } }

    /// A This Phone tab becomes a synced tab of a Space (every device gets it; a pinned one lands in its Pinned section)
    /// and leaves this device's list. It loads there with the Space's own cookies, so its back history doesn't follow.
    func movePhoneTab(id: String, to spaceId: String) {
        guard let tab = phone.tabs.first(where: { $0.id == id }), let url = URL(string: tab.url),
              url.scheme == "http" || url.scheme == "https" else { return }
        let old = TabRef.phone(id)
        let title = self.title(for: old)
        // Sync unavailable: the tab stays where it is.
        guard let moved = directory.openWebTab(spaceId: spaceId, url: tab.url, title: title.isEmpty ? (url.host() ?? "") : title,
                                               listPinned: tab.pinned) else { return }
        let new = TabRef.synced(moved.id)
        // The page on screen stays the same address, now as the Space's tab (the drawer stays where it is).
        if currentRef == old {
            route = .web(new)
            page(for: new).loadIfNeeded(url)
        }
        if padOther == .web(old) { padOther = .web(new) }
        phone.closeTab(id: id)
        snapshots.remove(id)
        pages.removeValue(forKey: old)
        openers.removeValue(forKey: old)
        lru.removeAll { $0 == old }
        Haptics.success()
    }

    /// Closes a This Phone or private tab and keeps it (with its picture) so the drawer can offer Undo.
    func closeWithUndo(_ ref: TabRef) {
        let tab: LocalTab?
        switch ref {
        case .phone(let id): tab = phone.tabs.first { $0.id == id }
        case .privateTab(let id): tab = privateTabs.first { $0.id == id }
        case .synced: tab = nil
        }
        guard var tab else { close(ref); return }
        // Private tabs keep their title only on the live page; carry it over so Undo shows the same card.
        let title = self.title(for: ref)
        if !title.isEmpty { tab.title = title }
        let closed = ClosedTab(tab: tab, isPrivate: ref.isPrivate, snapshot: snapshots.image(for: tab.id), wasCurrent: currentRef == ref)
        close(ref)
        recentlyClosed = closed
    }

    /// Puts the last closed tab back where it was (same id, order and recency), showing it again if it was current.
    func undoClose() {
        guard let c = recentlyClosed else { return }
        recentlyClosed = nil
        if c.isPrivate {
            guard isPrivateActive, !privateTabs.contains(where: { $0.id == c.tab.id }) else { return }
            privateTabs.append(c.tab)
        } else {
            phone.reinsert(c.tab)
        }
        if let img = c.snapshot { snapshots.put(img, for: c.tab.id, persist: !c.isPrivate) }
        if c.wasCurrent { open(c.isPrivate ? .privateTab(c.tab.id) : .phone(c.tab.id), touch: false) }
    }

    func dismissUndo(_ id: UUID? = nil) {
        if id == nil || recentlyClosed?.id == id { recentlyClosed = nil }
    }

    private func touch(_ ref: TabRef) {
        switch ref {
        case .phone(let id): phone.updateTab(id: id, touched: true)
        case .privateTab(let id): if let i = privateTabs.firstIndex(where: { $0.id == id }) { privateTabs[i].lastOpened = .now }
        case .synced: break
        }
    }

    func closeTool(tabId: String) {
        if route == .tool(tabId: tabId) { goHome() }
    }

    func spaceId(of ref: TabRef) -> String {
        switch ref {
        case .phone: Self.phoneSpaceId
        case .privateTab: Self.privateSpaceId
        case .synced(let id): directory.tab(id: id)?.spaceId ?? selectedSpaceId
        }
    }

    /// Swipe on the address bar: the next (+1, further down the list) or previous (-1) tab of the current Space.
    /// The tabs stay where they are while the person keeps swiping; the one they settle on moves up
    /// `TabSwipeRun.settleDelay` seconds after the last swipe (or as soon as the drawer opens).
    @discardableResult
    func switchTab(by offset: Int) -> Bool {
        guard let ref = currentRef else { return false }
        let live = tabOrder(spaceId: spaceId(of: ref))
        guard let target = swipeRun.swipe(from: ref, by: offset, live: live, now: .now) else {
            scheduleSwipeSettle()
            return false
        }
        isSwipeSwitching = true
        open(target, touch: false)
        isSwipeSwitching = false
        scheduleSwipeSettle()
        return true
    }

    func neighbor(by offset: Int) -> TabRef? {
        guard let ref = currentRef else { return nil }
        return swipeRun.neighbor(of: ref, by: offset, live: tabOrder(spaceId: spaceId(of: ref)))
    }

    private func scheduleSwipeSettle() {
        swipeSettleTask?.cancel()
        guard let deadline = swipeRun.run?.deadline else { return }
        swipeSettleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)))
            guard !Task.isCancelled, let self else { return }
            if let ref = self.swipeRun.settle(now: .now) {
                if self.exists(ref) { withAnimation(.snappy) { self.touch(ref) } }
            } else if self.swipeRun.isActive {
                self.scheduleSwipeSettle()  // woke a hair early
            }
        }
    }

    private func finishSwipeRun() {
        swipeSettleTask?.cancel()
        swipeSettleTask = nil
        if let ref = swipeRun.finish(), exists(ref) { touch(ref) }
    }

    private func cancelSwipeRun() {
        guard swipeRun.isActive else { return }
        swipeSettleTask?.cancel()
        swipeSettleTask = nil
        swipeRun.cancel()
    }

    // MARK: - Private browsing

    func enterPrivate() {
        if !isPrivateActive {
            privateStore = .nonPersistent()
            isPrivateActive = true
        }
        selectedSpaceId = Self.privateSpaceId
        if let last = privateTabs.last { open(.privateTab(last.id)) } else { goHome() }
        // The drawer's paged TabView gains the Private page in this same update and writes its old selection back
        // through its binding; select Private again once it exists.
        Task { @MainActor in
            if self.isPrivateActive, self.currentRef?.isPrivate != false { self.selectedSpaceId = Self.privateSpaceId }
        }
    }

    /// Closes every private tab and drops its website data.
    func exitPrivate() {
        for t in privateTabs { pages.removeValue(forKey: .privateTab(t.id)); lru.removeAll { $0 == .privateTab(t.id) } }
        privateTabs.removeAll()
        if case .web(let r)? = padOther, r.isPrivate { padOther = nil }
        if recentlyClosed?.isPrivate == true { recentlyClosed = nil }
        snapshots.removePrivate()
        isPrivateActive = false
        if currentRef?.isPrivate == true { route = nil }
        selectedSpaceId = Self.phoneSpaceId
        if route == nil { goHome() }
    }

    // MARK: - Agents

    /// Follow the agent sessions of every Space whose computer the phone can reach (once each; reconnects resubscribe).
    func watchAgents() {
        // Spaces that left the list (signed out, removed, no longer shared) stop being followed, and their servers'
        // connections close unless another listed Space runs there.
        let listed = Set(directory.spaces.map(\.id))
        for id in agentActivity.watchedSpaceIds where !listed.contains(id) { agentActivity.stopWatching(spaceId: id) }
        services?.environments.retain(spaceIds: listed)
        for space in directory.spaces where spaceHasTools(space.id) {
            let id = space.id
            Task {
                guard let session = try? await directory.session(for: id) else { return }
                agentActivity.watch(spaceId: id, session: session)
            }
        }
    }

    /// Open an agent session: the tab already showing it, else a new agent tab in its Space.
    func openAgent(_ s: AgentThreadSummary) {
        agentActivity.markSeen(threadId: s.threadId)
        selectedSpaceId = s.spaceId
        if let tab = directory.tabs(in: s.spaceId).first(where: { $0.toolKind == .agents && ($0.content.agentRunId == s.threadId || AgentTabRuns.run(for: $0.id) == s.threadId) }) {
            open(synced: tab)
        } else {
            openNewTool(.agents, in: s.spaceId, runId: s.threadId, title: s.title.isEmpty ? L("Agent") : s.title)
        }
    }

    // MARK: - Lifecycle

    func didEnterBackground() {
        // No looking for servers on the network or checking for better routes while away.
        services?.environments.setForeground(false)
        finishSwipeRun()
        backgroundedAt = .now
        phone.flush()
        notes.flush()
    }

    /// Short interruptions resume where you were; after ~5 minutes away the address panel comes up with the keyboard
    /// over what was open (Arc's), from a page or a tool tab alike, for a new tab on This Phone. Tabs are kept, and a sheet that's
    /// asking something (pairing, a permission) stays.
    func didBecomeActive() {
        defer { backgroundedAt = nil }
        let current: String? = if case .web(.phone(let id)) = route { id } else { nil }
        phone.archiveStaleTabs(except: current)
        if let ref = currentRef, !exists(ref) { goHome() }
        if let at = backgroundedAt, Date.now.timeIntervalSince(at) > Self.freshStartAfter, sheet == nil {
            // Back after a while: the address panel, ready to type, over what was left open (still there under it).
            isDrawerPresented = false
            newTabPanel()
        }
        // The live sync socket doesn't survive the app being suspended: pull what changed while away right now.
        Task { await directory.refresh() }
        Task { await notes.refresh() }
        watchAgents()
        AppIconBadge.shared.follow(agentActivity)
        services?.environments.setForeground(true)
        Task { await directory.reconnectAll() }
    }

    func handle(url: URL) {
        if url.scheme == "melon-pair" || (url.scheme == "melon" && url.host() == "pair") {
            pendingPairURL = url.absoluteString
            isDrawerPresented = false
            sheet = .pair(url.absoluteString)
        } else if url.scheme == "http" || url.scheme == "https" {
            // A link from another app (Melon as the default browser): show the page, over whatever was open.
            isDrawerPresented = false
            sheet = nil
            newTab(url: url, in: Self.phoneSpaceId)
        }
    }
}

extension AppModel: WebPageHost {
    func pageDidCommit(_ page: WebPage) {
        guard let url = page.url else { return }
        switch page.ref {
        case .phone(let id):
            phone.updateTab(id: id, url: url.absoluteString, title: page.title)
            phone.recordVisit(url: url, title: page.title, profile: Self.phoneSpaceId)
        case .synced(let id):
            phone.recordVisit(url: url, title: page.title, profile: directory.tab(id: id)?.spaceId)
        case .privateTab(let id):
            if let i = privateTabs.firstIndex(where: { $0.id == id }) { privateTabs[i].url = url.absoluteString }
        }
    }

    func pageDidFinish(_ page: WebPage) {
        guard let url = page.url else { return }
        let title = page.title
        switch page.ref {
        case .phone(let id):
            phone.updateTab(id: id, url: url.absoluteString, title: title)
            phone.updateHistoryTitle(url: url, title: title, profile: Self.phoneSpaceId)
            // Give the page a moment to paint (web fonts, first images) before it's photographed.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, self.currentRef == .phone(id), !self.isDrawerPresented else { return }
                self.snapshots.capture(page)
            }
        case .synced(let id):
            phone.updateHistoryTitle(url: url, title: title, profile: directory.tab(id: id)?.spaceId)
            let s = url.absoluteString
            let record = directory.tab(id: id)
            let fresh = openedHere.remove(id) != nil
            let navigatedHere = seenSyncedURL[id].map { $0 != s } ?? false
            seenSyncedURL[id] = s
            if fresh {
                // Opened on this phone: its first page names it on every device.
                if record?.webURL?.absoluteString != s || record?.title != title { directory.updateWebTab(id: id, url: s, title: title) }
            } else if navigatedHere, record?.webURL?.absoluteString != s {
                directory.updateWebTab(id: id, url: s, title: title)
            }
        case .privateTab(let id):
            if let i = privateTabs.firstIndex(where: { $0.id == id }) { privateTabs[i].url = url.absoluteString; privateTabs[i].title = title }
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, self.currentRef == .privateTab(id), !self.isDrawerPresented else { return }
                self.snapshots.capture(page)
            }
        }
    }

    func page(_ page: WebPage, openInNewTab url: URL) {
        newTab(url: url, in: spaceId(of: page.ref))
        if let opened = currentRef, opened != page.ref { openers[opened] = page.ref }
    }

    func page(_ page: WebPage, didStart download: WebDownload) {
        downloads.track(download)
        // A link opened in a new tab that turns out to be a file leaves no empty tab behind: back to the page it came from.
        let ref = page.ref
        guard page.hasNoHistory, let opener = openers.removeValue(forKey: ref) else { return }
        let wasShown = currentRef == ref
        close(ref)
        if wasShown, tabOrder(spaceId: spaceId(of: opener)).contains(opener) { open(opener, touch: false) }
    }
}

/// A tab closed from the carousel, kept until the Undo toast goes away.
struct ClosedTab: Identifiable {
    var id = UUID()
    var tab: LocalTab
    var isPrivate: Bool
    var snapshot: TabImage?
    var wasCurrent: Bool
}
