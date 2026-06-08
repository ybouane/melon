import AppKit

/// A tab's kind (PLAN.md §1.3): everything is a tab — a web page, a file (code editor), or a
/// programmer tool. This first pass makes `.web` first-class (browser experience first); `.file`
/// and `.tool` reuse the same hosting seam, loading the corresponding web-app surface.
enum TabKind: String, Codable {
    case web        // a real web page
    case file       // an open file in the code editor
    case tool       // a programmer tool (terminal, git, agents, …)
}

/// Immutable-ish value snapshot of a tab's chrome state, published to the SwiftUI sidebar/toolbar.
/// The live rendering object (`WebTabHosting`) owns the id and pushes updated snapshots on change.
struct TabInfo: Identifiable, Equatable {
    let id: UUID
    var kind: TabKind = .web
    var title: String = "New Tab"
    var url: String = ""
    var faviconURL: String?
    var isLoading: Bool = false
    var progress: Double = 0
    var canGoBack: Bool = false
    var canGoForward: Bool = false
    var pinned: Bool = false
    /// The Space this tab belongs to (tabs are scoped per Space, §1.1). nil = the default Space.
    var spaceId: String?
}

/// One rendered tab. Behind this protocol sit two backends, chosen at runtime by `TabFactory`:
///   • `EngineWebTab` — production: a Chromium `WebContents` from the Melon engine framework, with
///     full Web-Store MV3 extensions (PLAN.md §2.1, §15). Selected when the framework is present.
///   • `WKWebTab`     — a WKWebView browsing surface used until the engine framework is built; it
///     renders real top-level pages (no iframe blocking), so the whole Arc chrome is exercised for
///     real. Same protocol → swapping in Chromium is a swap, not a rewrite (§18.2).
@MainActor
protocol WebTabHosting: AnyObject {
    var info: TabInfo { get }
    /// The NSView that renders this tab's content; placed into the content area by `TabHostView`.
    var view: NSView { get }
    /// Pushed whenever the tab's chrome state (title/url/favicon/loading/back-forward) changes.
    var onChange: ((TabInfo) -> Void)? { get set }

    func load(_ url: URL)
    func loadStartPage()
    func goBack()
    func goForward()
    func reload()
    func stop()
}

/// Builds the right tab backend for the current build (engine when available, else WKWebView).
@MainActor
enum TabFactory {
    static func make(id: UUID = UUID(), spaceId: String?, kind: TabKind = .web) -> WebTabHosting {
        if EngineBridge.shared.isAvailable {
            return EngineWebTab(id: id, spaceId: spaceId, kind: kind)
        }
        return WKWebTab(id: id, spaceId: spaceId, kind: kind)
    }
}

/// Owns the set of tabs and the navigation surface for the active Space (PLAN.md §6). The SwiftUI
/// chrome observes this; the AppKit `TabHostView` shows the active tab's view. Live rendering
/// objects are kept in `hosts`; `tabs` holds value snapshots for SwiftUI.
@MainActor
final class BrowserModel: ObservableObject {
    @Published private(set) var tabs: [TabInfo] = []
    @Published var activeTabId: UUID?
    /// When set, the content area shows `activeTabId` beside `splitTabId` (PLAN.md §11 split view).
    @Published var splitTabId: UUID?

    /// The Space whose tabs are currently shown. Changing it re-filters the visible tab list.
    @Published var currentSpaceId: String?

    private var hosts: [UUID: WebTabHosting] = [:]
    weak var hostView: TabHostView?

    /// A Melon start page shown for empty new tabs.
    static let startPage = URL(string: "melon://start")!

    var activeTab: TabInfo? { tabs.first { $0.id == activeTabId } }
    var splitTab: TabInfo? { splitTabId.flatMap { id in tabs.first { $0.id == id } } }

    /// Tabs belonging to the current Space (or unscoped), pinned first then by insertion order.
    var visibleTabs: [TabInfo] {
        tabs.filter { $0.spaceId == currentSpaceId || $0.spaceId == nil }
    }

    func host(for id: UUID) -> WebTabHosting? { hosts[id] }

    // MARK: - Tab lifecycle

    @discardableResult
    func newTab(url: URL? = nil, kind: TabKind = .web, activate: Bool = true) -> UUID {
        let id = UUID()
        let host = TabFactory.make(id: id, spaceId: currentSpaceId, kind: kind)
        host.onChange = { [weak self] info in self?.apply(info) }
        hosts[id] = host
        tabs.append(host.info)
        if let url {
            host.load(url)
        } else {
            host.loadStartPage()
        }
        if activate { select(id) }
        return id
    }

    func select(_ id: UUID) {
        guard hosts[id] != nil else { return }
        activeTabId = id
        if splitTabId == id { splitTabId = nil }
        refreshContent()
    }

    func closeTab(_ id: UUID) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs.remove(at: idx)
        hosts[id] = nil
        if splitTabId == id { splitTabId = nil }
        if activeTabId == id {
            // Activate the neighbor (Arc behavior: nearest remaining tab in this Space).
            let pool = visibleTabs
            activeTabId = pool.last?.id ?? tabs.last?.id
        }
        refreshContent()
    }

    func togglePin(_ id: UUID) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[idx].pinned.toggle()
    }

    func toggleSplit() {
        guard let active = activeTabId else { return }
        if splitTabId != nil {
            splitTabId = nil
        } else {
            // Split with the most recent other visible tab.
            splitTabId = visibleTabs.last(where: { $0.id != active })?.id
        }
        refreshContent()
    }

    // MARK: - Navigation (acts on the active tab)

    /// Route an omnibar entry: a URL navigates, anything else becomes a web search (PLAN.md §6B).
    func go(_ entry: String, newTab: Bool = false) {
        let url = Self.resolve(entry)
        if newTab || activeTabId == nil {
            self.newTab(url: url)
        } else if let id = activeTabId {
            hosts[id]?.load(url)
        }
    }

    func goBack()    { activeTabId.flatMap { hosts[$0] }?.goBack() }
    func goForward() { activeTabId.flatMap { hosts[$0] }?.goForward() }
    func reload()    { activeTabId.flatMap { hosts[$0] }?.reload() }
    func stop()      { activeTabId.flatMap { hosts[$0] }?.stop() }

    // MARK: - Internals

    private func apply(_ info: TabInfo) {
        guard let idx = tabs.firstIndex(where: { $0.id == info.id }) else { return }
        tabs[idx] = info
    }

    private func refreshContent() {
        let primary = activeTabId.flatMap { hosts[$0]?.view }
        let secondary = splitTabId.flatMap { hosts[$0]?.view }
        hostView?.show(primary: primary, secondary: secondary)
    }

    /// Turn an omnibar string into a URL: explicit scheme → as-is; looks like a host → https://;
    /// otherwise a web search. (Mirrors the web omnibar's `looksLikeUrl`, §6B.)
    static func resolve(_ entry: String) -> URL {
        let q = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        if let u = URL(string: q), let scheme = u.scheme, !scheme.isEmpty,
           scheme == "http" || scheme == "https" || scheme == "melon" || scheme == "file" {
            return u
        }
        // host.tld or host.tld/path with no spaces → treat as a URL.
        if !q.contains(" "), q.contains("."), let u = URL(string: "https://\(q)") {
            return u
        }
        let encoded = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        return URL(string: "https://www.google.com/search?q=\(encoded)")!
    }
}
