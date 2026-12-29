import Foundation
import MelonKit

/// The Swift side of the Spaces drawer, tab carousel, synced sidebars, folders and reordering: its topics and actions.
/// The drawer's rules are the iOS app's own (Shared/DrawerLogic.swift, AppModel); this only turns them into JSON.
enum DrawerFeature {
    struct Badge: Encodable {
        /// "none", "done", "failed" or "needsYou".
        var attention: String
        var running: Bool
        var label: String?

        init?(_ b: AgentBadge) {
            guard !b.isEmpty else { return nil }
            attention = "\(b.attention)"
            running = b.running
            label = b.label
        }
    }

    struct SpaceChip: Encodable {
        var id: String
        var name: String
        var icon: String?
        var image: String?
        var badge: Badge?
    }

    struct Undo: Encodable {
        var id: String
        var title: String
        var url: String
        var isPrivate: Bool
    }

    struct SwitcherState: Encodable {
        var spaces: [SpaceChip]
        var selected: String
        var undo: Undo?
    }

    struct Status: Encodable {
        /// "connected", "connecting", "waiting", "trouble" or "idle": the dot's color.
        var kind: String
        var short: String
        var route: String?
        var accessibility: String
    }

    /// A This Phone or private tab.
    struct Card: Encodable {
        var id: String
        var title: String
        var address: String
        var url: String
        var secure: Bool
        var selected: Bool
        var pinned: Bool
        /// Nil: not a website, so it can't be a favorite or move to a Space.
        var favorite: Bool?
    }

    struct Group: Codable, Equatable {
        /// "favorites", "pinned" or "today".
        var kind: String
        var folderId: String?

        init(_ g: SidebarMove.Group) {
            switch g {
            case .favorites: kind = "favorites"
            case .pinned(let f): kind = "pinned"; folderId = f
            case .today: kind = "today"
            }
        }

        var group: SidebarMove.Group {
            switch kind {
            case "favorites": .favorites
            case "pinned": .pinned(folderId: folderId)
            default: .today
            }
        }
    }

    /// One row of a synced sidebar.
    struct Row: Encodable {
        /// `SidebarMove`'s row id: "tab-…", "folder-…", "split-…".
        var rowId: String
        /// "tab", "split" or "folder".
        var type: String
        var group: Group
        var draggable: Bool
        var title: String
        var subtitle: String?
        var selected = false
        // A tab.
        var tabId: String?
        /// An SF Symbol name for a tool tab (nil: a web tab, with its site's icon).
        var symbol: String?
        var url: String?
        var closable = false
        var badge: Badge?
        var phoneOnly = false
        var canUnpin = false
        var canPin = false
        var canFavorite = false
        var everywhere = false
        // A folder.
        var folderId: String?
        var collapsed: Bool?
        var count: Int?
        var children: [Row]?
        // A split.
        var vertical: Bool?
        var leaves: [Row]?
    }

    struct MoveTarget: Encodable {
        var id: String
        var name: String
    }

    struct Page: Encodable {
        var id: String
        /// "phone", "private" or "synced".
        var kind: String
        var name: String
        var icon: String?
        var image: String?
        var subtitle: String
        var status: Status?
        // The ••• menu.
        var hasSettings: Bool
        var hasTools: Bool
        var hasNotes: Bool
        var connectTitle: String?
        var privateActive: Bool
        var canCloseAll: Bool
        var signIn: String?
        // This Phone and Private.
        var pinned: [Card] = []
        var tabs: [Card] = []
        var showsArchive = false
        var moveTargets: [MoveTarget] = []
        // A synced Space.
        var favorites: [Row] = []
        var pinnedRows: [Row] = []
        var rows: [Row] = []
    }

    // MARK: Parameters

    private struct SpaceParam: Decodable { var spaceId: String }
    private struct IdParam: Decodable { var id: String }
    private struct TabParam: Decodable { var kind: String; var id: String }
    private struct ToolParam: Decodable { var spaceId: String; var tool: String }
    private struct FolderParam: Decodable { var spaceId: String; var folderId: String }
    private struct ActionParam: Decodable { var id: String; var action: String; var arg: String? }
    private struct PrivateParam: Decodable { var on: Bool }
    private struct ScrubParam: Decodable { var phase: String; var dx: Double; var dy: Double }
    private struct RowRef: Codable {
        var spaceId: String
        var group: Group
        var id: String
        var row: SidebarDragState.Row { .init(spaceId: spaceId, group: group.group, id: id) }
    }
    private struct LandingParam: Decodable { var dragged: RowRef; var over: RowRef; var folders: [RowRef]; var after: Bool }
    private struct Mark: Codable { var row: RowRef; var after: Bool }
    private struct DropParam: Decodable { var dragged: RowRef; var mark: Mark }
    private struct StepParam: Decodable { var row: RowRef; var offset: Int }
    private struct LandingResult: Encodable { var mark: Mark? }

    private static var scrub = SpaceScrubGesture()

    static func register() {
        let model = { AppHost.model! }

        Bridge.topic("drawer.switcher") { switcher(model()) }
        Bridge.topic("drawer.page") { (p: SpaceParam) in page(model(), p.spaceId) }
        // A tab's picture (JPEG, base64), as the model keeps it.
        Bridge.topic("drawer.snapshot") { (p: IdParam) in model().snapshots.image(for: p.id)?.base64EncodedString() }

        // MARK: Spaces

        Bridge.action("drawer.select") { (p: SpaceParam) in select(model(), p.spaceId) }
        Bridge.action("drawer.tapSpace") { (p: SpaceParam) in if scrub.allowsTap { select(model(), p.spaceId) } }
        Bridge.action("drawer.scrub") { (p: ScrubParam) in
            guard p.phase == "move" else { scrub.ended(); return }
            if let id = scrub.changed(dx: p.dx, dy: p.dy, ids: model().spaceIds, selected: model().selectedSpaceId) {
                select(model(), id)
            }
        }
        Bridge.action("drawer.prune") { (p: SpaceParam) in
            model().pruneFoldSpaces()
            model().pruneFolds(spaceId: p.spaceId)
            model().snapshots.prune(keeping: Set(model().phone.tabs.map(\.id)))
        }
        Bridge.action("drawer.refresh") {
            Haptics.tap()
            await model().directory.refresh()
        }

        // MARK: Opening and closing

        Bridge.action("drawer.open") { (p: TabParam) in
            let m = model()
            switch p.kind {
            case "synced":
                guard let tab = m.directory.tab(id: p.id) else { return }
                m.open(synced: tab)
            default:
                m.open(p.kind == "private" ? .privateTab(p.id) : .phone(p.id))
                m.isDrawerPresented = false
            }
        }
        // The ✕ of a row (no Undo).
        Bridge.action("drawer.close") { (p: TabParam) in
            let m = model()
            Haptics.tap()
            switch p.kind {
            case "synced":
                guard let tab = m.directory.tab(id: p.id) else { return }
                if tab.toolKind == nil { m.close(.synced(tab.id)) } else { m.closeSyncedTool(tab) }
            default:
                m.close(p.kind == "private" ? .privateTab(p.id) : .phone(p.id))
            }
        }
        // A carousel card: the drawer offers Undo.
        Bridge.action("drawer.closeCard") { (p: TabParam) in
            model().closeWithUndo(p.kind == "private" ? .privateTab(p.id) : .phone(p.id))
        }
        Bridge.action("drawer.undo") { Haptics.success(); model().undoClose() }
        Bridge.action("drawer.dismissUndo") { (p: IdParam) in model().dismissUndo(UUID(uuidString: p.id)) }
        Bridge.action("drawer.dismissed") { model().dismissUndo() }
        // For the tablet, which shows this page as rows.
        Bridge.action("drawer.closeAll") { model().closeAllPhoneTabs() }

        Bridge.action("drawer.newTab") { (p: SpaceParam) in
            model().isDrawerPresented = false
            model().newTabPanel(in: p.spaceId)
        }
        Bridge.action("drawer.newTool") { (p: ToolParam) in
            if let kind = ToolKind(rawValue: p.tool) { model().openNewTool(kind, in: p.spaceId) }
        }
        Bridge.action("drawer.notes") { (p: SpaceParam) in model().openNotes(in: p.spaceId) }
        Bridge.action("drawer.reconnect") { (p: SpaceParam) in model().reconnect(spaceId: p.spaceId) }
        Bridge.action("drawer.private") { (p: PrivateParam) in
            if p.on { model().enterPrivate() } else { model().exitPrivate() }
            model().isDrawerPresented = false
        }

        // MARK: Long-press menus

        // A This Phone tab: "pin", "unpin", "favorite", "move" (arg: Space id), "archive", "copy".
        Bridge.action("drawer.phoneTab") { (p: ActionParam) in
            let m = model()
            guard let tab = m.phone.tabs.first(where: { $0.id == p.id }) ?? m.privateTabs.first(where: { $0.id == p.id }) else { return }
            switch p.action {
            case "pin", "unpin": Haptics.tap(); m.phone.setPinned(p.action == "pin", id: tab.id)
            case "favorite": Haptics.tap(); m.phone.toggleFavorite(url: tab.url, title: tab.title)
            case "move": if let space = p.arg { m.movePhoneTab(id: tab.id, to: space) }
            case "archive": m.archivePhoneTab(id: tab.id)
            case "copy": Clipboard.copy(tab.url)
            default: break
            }
        }
        // A synced tab: "today" (unpin), "pinned", "favorite", "everywhere", "here", "copy".
        Bridge.action("drawer.syncedTab") { (p: ActionParam) in
            let m = model()
            guard let tab = m.directory.tab(id: p.id) else { return }
            switch p.action {
            case "today": Haptics.tap(); m.directory.setPlacement(id: tab.id, .today)
            case "pinned": Haptics.tap(); m.directory.setPlacement(id: tab.id, .pinned)
            case "favorite": Haptics.tap(); m.directory.setPlacement(id: tab.id, .favorite)
            case "everywhere", "here": m.directory.setEverywhere(id: tab.id, p.action == "everywhere")
            case "copy": if let url = tab.webURL { Clipboard.copy(url.absoluteString) }
            default: break
            }
        }

        // MARK: Folders and reordering

        Bridge.action("drawer.toggleFolder") { (p: FolderParam) in
            let m = model()
            if let folder = m.directory.folders(in: p.spaceId).first(where: { $0.id == p.folderId }) { m.folds.toggle(folder) }
        }
        Bridge.action("drawer.pickUp") { Haptics.tap() }
        // Where a dragged row would land; a selection tick whenever Kotlin's mark changes.
        Bridge.query("drawer.landing") { (p: LandingParam) -> LandingResult in
            guard let mark = model().sidebarLanding(p.dragged.row, over: p.over.row, folders: p.folders.map(\.row), after: p.after)
            else { return LandingResult(mark: nil) }
            let ref = RowRef(spaceId: mark.row.spaceId, group: Group(mark.row.group), id: mark.row.id)
            return LandingResult(mark: Mark(row: ref, after: mark.after))
        }
        Bridge.action("drawer.tick") { Haptics.select() }
        Bridge.action("drawer.drop") { (p: DropParam) in
            model().sidebarDrop(p.dragged.row, at: .init(row: p.mark.row.row, after: p.mark.after))
        }
        Bridge.action("drawer.step") { (p: StepParam) in model().stepRow(p.row.row, by: p.offset) }
    }

    private static func select(_ m: AppModel, _ id: String) {
        guard m.spaceIds.contains(id), m.selectedSpaceId != id else { return }
        m.selectedSpaceId = id
        Haptics.select()
    }

    // MARK: State

    private static func switcher(_ m: AppModel) -> SwitcherState {
        let chips = m.spaceIds.map { id in
            let space = m.directory.space(id: id)
            let icon: String? = switch id {
            case AppModel.phoneSpaceId: ThisDevice.symbol
            case AppModel.privateSpaceId: "eye.slash"
            default: space?.icon
            }
            return SpaceChip(id: id, name: m.name(for: id), icon: icon, image: space?.iconImage,
                             badge: space == nil ? nil : Badge(m.agentActivity.badge(for: id)))
        }
        let undo = m.recentlyClosed.map { c in
            let url = URL(string: c.tab.url)
            let title = c.tab.title.isEmpty ? (url.map { URLInput.display($0) } ?? c.tab.url) : c.tab.title
            return Undo(id: c.id.uuidString, title: title, url: c.tab.url, isPrivate: c.isPrivate)
        }
        return SwitcherState(spaces: chips, selected: m.selectedSpaceId, undo: undo)
    }

    private static func status(_ m: AppModel, _ spaceId: String) -> Status? {
        guard let s = m.drawerStatus(for: spaceId) else { return nil }
        let link = m.directory.linkRoutes(for: spaceId)
        let kind = switch s {
        case .connected: "connected"
        case .connecting: "connecting"
        case .requestingAccess, .waitingForServer: "waiting"
        case .offline, .revoked, .keyChanged, .needsPairing: "trouble"
        case .notConnected, .notShared: "idle"
        }
        return Status(kind: kind, short: EnvironmentStatusText.short(s), route: EnvironmentStatusText.route(s, link: link),
                      accessibility: EnvironmentStatusText.accessibility(s, link: link))
    }

    private static func page(_ m: AppModel, _ spaceId: String) -> Page {
        let space = m.directory.space(id: spaceId)
        let kind = spaceId == AppModel.phoneSpaceId ? "phone" : spaceId == AppModel.privateSpaceId ? "private" : "synced"
        let signIn: String? = switch m.services?.account.state {
        case .awaitingCode(let email): L("Enter the code sent to {email}", ["email": email])
        case .signedOut: L("Sign In to Melon")
        default: nil
        }
        var page = Page(id: spaceId, kind: kind, name: m.name(for: spaceId), icon: space?.icon, image: space?.iconImage,
                        subtitle: m.drawerSubtitle(for: spaceId), status: status(m, spaceId), hasSettings: space != nil,
                        hasTools: m.spaceHasTools(spaceId), hasNotes: m.spaceHasNotes(spaceId),
                        connectTitle: m.drawerConnectTitle(for: spaceId), privateActive: m.isPrivateActive,
                        canCloseAll: spaceId == AppModel.phoneSpaceId && m.phone.tabs.contains { !$0.pinned }, signIn: signIn)
        switch kind {
        case "phone":
            let tabs = m.phone.sortedTabs
            page.pinned = tabs.filter(\.pinned).map { card(m, $0, .phone($0.id)) }
            page.tabs = tabs.filter { !$0.pinned }.sorted { $0.lastOpened > $1.lastOpened }.map { card(m, $0, .phone($0.id)) }
            page.showsArchive = !m.phone.archive.isEmpty
            page.moveTargets = m.moveTargets.map { MoveTarget(id: $0.id, name: $0.name) }
        case "private":
            page.tabs = m.privateTabs.sorted { $0.lastOpened > $1.lastOpened }.map { card(m, $0, .privateTab($0.id)) }
        default:
            guard space != nil else { return page }
            let s = DrawerSections.build(directory: m.directory, spaceId: spaceId)
            let detached = space?.isDetached != false
            page.favorites = s.favorites.map { tab in
                var r = tabRow(m, tab, rowId: "tab-\(tab.id)", group: .favorites)
                r.draggable = !detached && tab.foreign != true
                return r
            }
            page.pinnedRows = rows(m, s.pinned, group: .pinned(folderId: nil), draggable: !detached)
            page.rows = rows(m, s.tabs, group: .today, draggable: !detached)
        }
        return page
    }

    private static func card(_ m: AppModel, _ tab: LocalTab, _ ref: TabRef) -> Card {
        let url = URL(string: tab.url)
        let address = url.map { URLInput.display($0) } ?? tab.url
        let title = m.title(for: ref)
        let web = url?.scheme?.hasPrefix("http") == true
        return Card(id: tab.id, title: title.isEmpty ? address : title, address: address, url: tab.url,
                    secure: url?.scheme == "https", selected: m.currentRef == ref, pinned: tab.pinned,
                    favorite: web ? m.phone.isFavorite(tab.url) : nil)
    }

    private static func tabRow(_ m: AppModel, _ tab: SyncedTab, rowId: String, group: SidebarMove.Group) -> Row {
        var r = Row(rowId: rowId, type: "tab", group: Group(group), draggable: true, title: m.shownTitle(tab))
        r.tabId = tab.id
        r.symbol = tab.toolKind?.symbol
        r.url = tab.webURL?.absoluteString
        r.subtitle = m.drawerSubtitle(of: tab)
        r.selected = m.isShowing(tabId: tab.id)
        r.closable = m.drawerCanClose(tab)
        r.badge = Badge(m.agentBadge(of: tab))
        r.phoneOnly = tab.isPhoneOnly
        r.canUnpin = tab.pinned || tab.listPinned || tab.folderId != nil
        r.canPin = !tab.listPinned || tab.pinned
        r.canFavorite = !(tab.pinned && !tab.listPinned)
        r.everywhere = tab.isEverywhere
        return r
    }

    private static func rows(_ m: AppModel, _ list: [DrawerSections.Row], group: SidebarMove.Group, draggable: Bool) -> [Row] {
        list.map { row in
            switch row {
            case .tab(let tab):
                var r = tabRow(m, tab, rowId: row.id, group: group)
                r.draggable = draggable
                return r
            case .split(let layout, let leaves):
                var r = Row(rowId: row.id, type: "split", group: Group(group), draggable: draggable,
                            title: leaves.map(m.shownTitle).joined(separator: " · "))
                r.selected = leaves.contains { m.isShowing(tabId: $0.id) }
                if case .split(let vertical, _, _) = layout.tree { r.vertical = vertical } else { r.vertical = false }
                r.leaves = leaves.map { tabRow(m, $0, rowId: "tab-\($0.id)", group: group) }
                return r
            case .folder(let folder, let children):
                var r = Row(rowId: row.id, type: "folder", group: Group(group), draggable: false, title: folder.name)
                r.folderId = folder.id
                r.collapsed = m.folds.isCollapsed(folder)
                r.count = children.count
                r.children = rows(m, children, group: .pinned(folderId: folder.id), draggable: draggable)
                return r
            }
        }
    }
}
