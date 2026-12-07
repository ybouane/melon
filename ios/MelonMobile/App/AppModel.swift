import Foundation
import Observation
import SwiftUI
import WebKit
import CryptoKit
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
    var selectedSpaceId: String = AppModel.phoneSpaceId
    private(set) var route: Route? {
        willSet { if route != newValue { snapshotCurrentPage() } }
        // Any switch but an address-bar swipe drops a pending swipe run (its tab isn't moved up).
        didSet { if route != oldValue, !isSwipeSwitching { cancelSwipeRun() } }
    }
    var isDrawerPresented = false {
        willSet {
            guard newValue && !isDrawerPresented else { return }
            // The person stopped swiping to look at the list: the tab they settled on moves up now, not 4 s later.
            finishSwipeRun()
            snapshotCurrentPage()
            // A mini app's keyboard (terminal, agent composer, a page's field) goes away with the switcher up. After
            // this change has landed: resigning inside it lets the start page's field take the open back.
            DispatchQueue.main.async {
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
            // Catch up with Spaces switched on (or off) for sync elsewhere since the last round, not up to a minute later.
            Task { await directory.refresh() }
        }
        // The tab left showing (a neighbour of a closed one keeps its place while the drawer is up) counts as used.
        didSet {
            guard oldValue, !isDrawerPresented else { return }
            if let ref = currentRef { touch(ref) }
        }
    }
    var isAddressEntryActive = true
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
    @ObservationIgnored private var privateStore = WKWebsiteDataStore.nonPersistent()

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
    var selectedSyncedSpace: SyncedSpace? { directory.space(id: selectedSpaceId) }

    /// Spaces in the selector: This Phone, the synced ones, and Private while it's open.
    var spaceIds: [String] {
        var ids = [Self.phoneSpaceId] + directory.spaces.map(\.id)
        if isPrivateActive { ids.append(Self.privateSpaceId) }
        return ids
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
        case Self.phoneSpaceId: "This Phone"
        case Self.privateSpaceId: "Private"
        default: directory.space(id: spaceId)?.name ?? "Space"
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
    func newTabPanel(in spaceId: String = AppModel.phoneSpaceId) {
        selectedSpaceId = spaceId
        addressOpensNewTab = true
        isAddressEntryActive = true
        if !isDrawerPresented { addressFocusToken += 1 }
    }

    /// Opens the drawer on the Space of what's on screen (it may have been left on another one).
    func showDrawer() {
        selectedSpaceId = activeSpaceId
        isDrawerPresented = true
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
        let store: WKWebsiteDataStore
        switch ref {
        case .phone: store = .default()
        case .privateTab: store = privateStore
        case .synced(let id): store = Self.dataStore(forSpace: directory.tab(id: id)?.spaceId ?? "")
        }
        let p = WebPage(ref: ref, dataStore: store, blocksHostLocal: ref.isSynced)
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

    /// Each synced Space keeps its own cookies and storage, like its desktop profile.
    static func dataStore(forSpace spaceId: String) -> WKWebsiteDataStore {
        let uuid = UUID(uuidString: spaceId) ?? {
            let d = Array(Insecure.MD5.hash(data: Data("melon-space:\(spaceId)".utf8)))
            return UUID(uuid: (d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13], d[14], d[15]))
        }()
        return WKWebsiteDataStore(forIdentifier: uuid)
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
        selectedSpaceId = tab.spaceId
        if tab.webURL != nil {
            open(.synced(tab.id))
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
        go(to: url)
    }

    func go(to url: URL) {
        if !addressOpensNewTab, let page = currentPage {
            page.load(url)
            isAddressEntryActive = false
        } else {
            newTab(url: url, in: selectedSpaceId)
        }
    }

    func newTab(url: URL, in spaceId: String, title: String = "") {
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
        page(for: ref).load(url)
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
            openNewTool(.agents, in: s.spaceId, runId: s.threadId, title: s.title.isEmpty ? "Agent" : s.title)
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
            phone.recordVisit(url: url, title: page.title)
        case .synced:
            phone.recordVisit(url: url, title: page.title)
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
            phone.updateHistoryTitle(url: url, title: title)
            // Give the page a moment to paint (web fonts, first images) before it's photographed.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, self.currentRef == .phone(id), !self.isDrawerPresented else { return }
                self.snapshots.capture(page)
            }
        case .synced(let id):
            phone.updateHistoryTitle(url: url, title: title)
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

    func page(_ page: WebPage, didStart download: WKDownload) {
        downloads.track(download)
        // A link opened in a new tab that turns out to be a file leaves no empty tab behind: back to the page it came from.
        let ref = page.ref
        guard page.webView.backForwardList.currentItem == nil, let opener = openers.removeValue(forKey: ref) else { return }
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
    var snapshot: UIImage?
    var wasCurrent: Bool
}
