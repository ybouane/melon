import Foundation
import MelonKit

struct RefState: Codable, Equatable {
    var kind: String
    var id: String

    init(_ ref: TabRef) {
        switch ref {
        case .phone(let i): kind = "phone"; id = i
        case .synced(let i): kind = "synced"; id = i
        case .privateTab(let i): kind = "private"; id = i
        }
    }

    var ref: TabRef {
        switch kind {
        case "phone": .phone(id)
        case "private": .privateTab(id)
        default: .synced(id)
        }
    }
}

struct RouteState: Encodable {
    /// "web", "tool" or "notes".
    var kind: String
    var ref: RefState?
    /// WebView key of a web route.
    var key: String?
    var tabId: String?
    var toolKind: String?
    var title: String?
    var spaceId: String

    init(_ route: Route, _ model: AppModel) {
        switch route {
        case .web(let r):
            kind = "web"; ref = RefState(r); key = WebPage.key(for: r); spaceId = model.spaceId(of: r)
        case .tool(let id):
            let tab = model.directory.tab(id: id)
            kind = "tool"; tabId = id; toolKind = tab?.toolKind.map { String(describing: $0) }
            title = tab.map(model.shownTitle); spaceId = tab?.spaceId ?? model.selectedSpaceId
        case .notes(let id):
            kind = "notes"; spaceId = id
        }
    }
}

struct SheetState: Encodable {
    var kind: String
    var arg: String?

    init(_ sheet: AppSheet) {
        switch sheet {
        case .history: kind = "history"
        case .favorites: kind = "favorites"
        case .downloads: kind = "downloads"
        case .archive: kind = "archive"
        case .settings: kind = "settings"
        case .account: kind = "account"
        case .pair(let link): kind = "pair"; arg = link
        case .reader: kind = "reader"
        case .syncKey: kind = "syncKey"
        case .approveDevice: kind = "approveDevice"
        case .pageOptions: kind = "pageOptions"
        case .spaceSettings(let id): kind = "spaceSettings"; arg = id
        }
    }
}

struct SpaceState: Encodable {
    var id: String
    var name: String
    var icon: String?
    /// An uploaded icon, base64.
    var image: String?
    var theme: ThemeState
    var tabCount: Int
}

struct AppState: Encodable {
    var route: RouteState?
    var addressActive: Bool
    var addressOpensNewTab: Bool
    var focusToken: Int
    var drawer: Bool
    var sheet: SheetState?
    var selectedSpaceId: String
    var activeSpaceId: String
    var spaces: [SpaceState]
    var theme: ThemeState
    var isPrivateActive: Bool
    var padSidebarVisible: Bool
    var padSidebarWidth: Double
    var padSplitOn: Bool
    var padOther: RouteState?
    var padFocusIsLeft: Bool
    var padCommandBar: Bool
    var padPeek: Bool
}

enum AppFeature {
    static func state() -> AppState {
        let m = AppHost.model!
        let scheme: ColorScheme = AppHost.system.dark ? .dark : .light
        let spaces = m.spaceIds.map { id in
            let space = m.directory.space(id: id)
            return SpaceState(id: id, name: m.name(for: id), icon: space?.icon, image: space?.iconImage,
                              theme: ThemeState(m.theme(for: id, system: scheme)), tabCount: m.tabCount(spaceId: id))
        }
        return AppState(route: m.route.map { RouteState($0, m) }, addressActive: m.isAddressEntryActive,
                        addressOpensNewTab: m.addressOpensNewTab, focusToken: m.addressFocusToken, drawer: m.isDrawerPresented,
                        sheet: m.sheet.map(SheetState.init), selectedSpaceId: m.selectedSpaceId, activeSpaceId: m.activeSpaceId,
                        spaces: spaces, theme: ThemeState(m.theme(for: m.activeSpaceId, system: scheme)),
                        isPrivateActive: m.isPrivateActive, padSidebarVisible: m.padSidebarVisible,
                        padSidebarWidth: Double(m.padSidebarWidth), padSplitOn: m.padSplitOn,
                        padOther: m.padOther.map { RouteState($0, m) }, padFocusIsLeft: m.padFocusIsLeft,
                        padCommandBar: m.padCommandBar, padPeek: m.padPeek)
    }

    struct Flag: Decodable { var on: Bool }
    struct Language: Decodable { var language: String; var catalog: String }
    struct Link: Decodable { var url: String }
    struct Sheet: Decodable { var kind: String; var arg: String? }

    static func register() {
        let model = { AppHost.model! }
        Bridge.topic("app") { state() }
        Bridge.action("app.system") { (p: Flag) in AppHost.system.dark = p.on }
        Bridge.action("app.language") { (p: Language) in L10n.load(language: p.language, data: Data(p.catalog.utf8)) }
        Bridge.action("app.background") { model().didEnterBackground(); DefaultsStore.save() }
        Bridge.action("app.foreground") { model().didBecomeActive() }
        Bridge.action("app.openURL") { (p: Link) in if let url = URL(string: p.url) { model().handle(url: url) } }
        Bridge.action("app.drawer") { (p: Flag) in if p.on { model().showDrawer() } else { model().isDrawerPresented = false } }
        Bridge.action("app.address") { (p: Flag) in if p.on { model().showSearch(newTab: false) } else { model().isAddressEntryActive = false } }
        Bridge.action("app.home") { model().goHome() }
        Bridge.action("app.quickTab") { model().quickPhoneTab() }
        Bridge.action("app.newTab") { model().newTabPanel() }
        Bridge.action("app.sheet") { (p: Sheet) in
            switch p.kind {
            case "history": model().sheet = .history
            case "favorites": model().sheet = .favorites
            case "downloads": model().sheet = .downloads
            case "archive": model().sheet = .archive
            case "settings": model().sheet = .settings
            case "account": model().sheet = .account
            case "pair": model().sheet = .pair(p.arg)
            case "reader": model().sheet = .reader
            case "syncKey": model().sheet = .syncKey
            case "approveDevice": model().sheet = .approveDevice
            case "pageOptions": model().sheet = .pageOptions
            case "spaceSettings": model().sheet = .spaceSettings(p.arg ?? "")
            default: model().sheet = nil
            }
        }
        Bridge.action("app.closeSheet") { model().sheet = nil }
    }
}
