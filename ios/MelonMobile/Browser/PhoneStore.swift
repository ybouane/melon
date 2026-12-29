import Foundation
import Observation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A tab of the This Phone Space. It never leaves the phone.
struct LocalTab: Identifiable, Codable, Hashable {
    var id: String = UUID().uuidString
    var url: String
    var title: String
    var pinned: Bool = false
    var lastOpened: Date = .now
    var order: Double = 0
}

struct HistoryEntry: Identifiable, Codable, Hashable {
    var id: String = UUID().uuidString
    var url: String
    var title: String
    var visitedAt: Date = .now
    var visits: Int = 1
    /// The web profile it was visited in (a Space's id, each having its own cookies here); nil (older history) shows
    /// in every one.
    var profile: String? = nil
}

struct Favorite: Identifiable, Codable, Hashable {
    var id: String = UUID().uuidString
    var url: String
    var title: String
    var addedAt: Date = .now
    /// The folder it was imported from ("Dev / Swift"); favorites added here have none.
    var folder: String? = nil
}

struct ArchivedTab: Identifiable, Codable, Hashable {
    var id: String = UUID().uuidString
    var url: String
    var title: String
    var archivedAt: Date = .now
}

enum SearchEngine: String, Codable, CaseIterable, Identifiable {
    case google, duckduckgo, bing, ecosia, kagi
    var id: String { rawValue }
    var title: String {
        switch self {
        case .google: "Google"
        case .duckduckgo: "DuckDuckGo"
        case .bing: "Bing"
        case .ecosia: "Ecosia"
        case .kagi: "Kagi"
        }
    }
    func url(for query: String) -> URL {
        let q = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&+=?#"))) ?? query
        let s: String = switch self {
        case .google: "https://www.google.com/search?q=\(q)"
        case .duckduckgo: "https://duckduckgo.com/?q=\(q)"
        case .bing: "https://www.bing.com/search?q=\(q)"
        case .ecosia: "https://www.ecosia.org/search?q=\(q)"
        case .kagi: "https://kagi.com/search?q=\(q)"
        }
        return URL(string: s)!
    }

    /// Where the engine suggests completions for what's typed (the OpenSearch JSON: `[query, [suggestion…]]`).
    func suggestURL(for query: String) -> URL? {
        let q = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&+=?#"))) ?? query
        let s: String = switch self {
        case .google: "https://suggestqueries.google.com/complete/search?client=firefox&q=\(q)"
        case .duckduckgo: "https://duckduckgo.com/ac/?type=list&q=\(q)"
        case .bing: "https://api.bing.com/osjson.aspx?query=\(q)"
        case .ecosia: "https://ac.ecosia.org/autocomplete?type=list&q=\(q)"
        case .kagi: "https://kagi.com/api/autosuggest?q=\(q)"
        }
        return URL(string: s)
    }
}

/// The search engine's suggestions for what's typed in the address field. Never for private browsing (the caller's
/// check) or when turned off in Settings.
enum SearchSuggestions {
    static let settingKey = "melon.searchSuggestions"
    static var enabled: Bool { UserDefaults.standard.object(forKey: settingKey) as? Bool ?? true }

    static func fetch(_ query: String, engine: SearchEngine) async -> [String] {
        guard enabled, let url = engine.suggestURL(for: query) else { return [] }
        var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 4)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [Any], json.count > 1,
              let list = json[1] as? [String] else { return [] }
        return list.filter { !$0.isEmpty && $0.lowercased() != query.lowercased() }
    }
}

struct PhoneSettings: Codable, Equatable {
    var searchEngine: SearchEngine = .google
    var autoArchive = true
    var tintBrowserChrome = true
}

/// This Phone's tabs, history, favorites, archive and settings, persisted as JSON in Application Support.
@Observable @MainActor
final class PhoneStore {
    static let historyCap = 3000
    static let archiveAfter: TimeInterval = 7 * 24 * 3600

    private(set) var tabs: [LocalTab] = [] { didSet { tabsFile.save(tabs) } }
    private(set) var history: [HistoryEntry] = [] { didSet { historyFile.save(history, delay: .seconds(2)) } }
    private(set) var favorites: [Favorite] = [] { didSet { favoritesFile.save(favorites) } }
    private(set) var archive: [ArchivedTab] = [] { didSet { archiveFile.save(archive) } }
    var settings = PhoneSettings() { didSet { settingsFile.save(settings) } }

    @ObservationIgnored private let tabsFile = JSONFile<[LocalTab]>("phone-tabs")
    @ObservationIgnored private let historyFile = JSONFile<[HistoryEntry]>("history")
    @ObservationIgnored private let favoritesFile = JSONFile<[Favorite]>("favorites")
    @ObservationIgnored private let archiveFile = JSONFile<[ArchivedTab]>("archive")
    @ObservationIgnored private let settingsFile = JSONFile<PhoneSettings>("settings")

    init(empty: Bool = false) {
        guard !empty else { return }
        tabs = tabsFile.load() ?? []
        history = historyFile.load() ?? []
        favorites = favoritesFile.load() ?? []
        archive = archiveFile.load() ?? []
        settings = settingsFile.load() ?? PhoneSettings()
    }

    // MARK: Tabs

    var sortedTabs: [LocalTab] { tabs.sorted { $0.order < $1.order } }

    @discardableResult
    func addTab(url: String, title: String) -> LocalTab {
        let t = LocalTab(url: url, title: title, order: (tabs.map(\.order).max() ?? 0) + 1)
        tabs.append(t)
        return t
    }

    func updateTab(id: String, url: String? = nil, title: String? = nil, touched: Bool = false) {
        guard let i = tabs.firstIndex(where: { $0.id == id }) else { return }
        var t = tabs[i]
        if let url { t.url = url }
        if let title, !title.isEmpty { t.title = title }
        if touched { t.lastOpened = .now }
        if t != tabs[i] { tabs[i] = t }
    }

    func setPinned(_ pinned: Bool, id: String) {
        guard let i = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[i].pinned = pinned
    }

    func closeTab(id: String) { tabs.removeAll { $0.id == id } }
    /// Brings back a closed tab as it was (Undo).
    func reinsert(_ tab: LocalTab) {
        guard !tabs.contains(where: { $0.id == tab.id }) else { return }
        tabs.append(tab)
    }
    func closeAllTabs() { tabs.removeAll { !$0.pinned } }

    func moveTab(id: String, before other: String?) {
        var list = sortedTabs
        guard let from = list.firstIndex(where: { $0.id == id }) else { return }
        let t = list.remove(at: from)
        let to = other.flatMap { o in list.firstIndex(where: { $0.id == o }) } ?? list.count
        list.insert(t, at: to)
        for (i, var x) in list.enumerated() { x.order = Double(i); list[i] = x }
        tabs = list
    }

    /// Moves tabs not opened for 12 h into the Archive (pinned and the current one stay).
    func archiveStaleTabs(except current: String?, now: Date = .now) {
        guard settings.autoArchive else { return }
        let stale = tabs.filter { !$0.pinned && $0.id != current && now.timeIntervalSince($0.lastOpened) > Self.archiveAfter }
        guard !stale.isEmpty else { return }
        archive.insert(contentsOf: stale.map { ArchivedTab(url: $0.url, title: $0.title) }, at: 0)
        if archive.count > 500 { archive.removeLast(archive.count - 500) }
        let ids = Set(stale.map(\.id))
        tabs.removeAll { ids.contains($0.id) }
    }

    func archiveTab(id: String) {
        guard let t = tabs.first(where: { $0.id == id }) else { return }
        archive.insert(ArchivedTab(url: t.url, title: t.title), at: 0)
        closeTab(id: id)
    }

    func restore(_ a: ArchivedTab) -> LocalTab {
        archive.removeAll { $0.id == a.id }
        return addTab(url: a.url, title: a.title)
    }

    func removeArchived(_ ids: Set<String>) { archive.removeAll { ids.contains($0.id) } }
    func clearArchive() { archive.removeAll() }

    // MARK: History

    /// What a Space's profile sees: its own visits and those from before history was per profile, one row per page.
    func history(in profile: String) -> [HistoryEntry] {
        var seen = Set<String>()
        return history.filter { ($0.profile == nil || $0.profile == profile) && seen.insert($0.url).inserted }
    }

    func recordVisit(url: URL, title: String, profile: String?) {
        guard let scheme = url.scheme, scheme == "http" || scheme == "https" else { return }
        let s = url.absoluteString
        if let i = history.firstIndex(where: { $0.url == s && $0.profile == profile }) {
            var e = history.remove(at: i)
            e.visits += 1; e.visitedAt = .now
            if !title.isEmpty { e.title = title }
            history.insert(e, at: 0)
        } else {
            history.insert(HistoryEntry(url: s, title: title, profile: profile), at: 0)
            if history.count > Self.historyCap { history.removeLast(history.count - Self.historyCap) }
        }
    }

    func updateHistoryTitle(url: URL, title: String, profile: String?) {
        guard !title.isEmpty, let i = history.firstIndex(where: { $0.url == url.absoluteString && $0.profile == profile }),
              history[i].title != title else { return }
        history[i].title = title
    }

    func removeHistory(_ ids: Set<String>) {
        // A deleted page's older profile-less copy goes with it, or it would show in its place.
        let urls = Set(history.filter { ids.contains($0.id) }.map(\.url))
        history.removeAll { ids.contains($0.id) || ($0.profile == nil && urls.contains($0.url)) }
    }

    /// With a profile, only what that profile sees goes; without one (Settings), everything.
    func clearHistory(since: Date? = nil, profile: String? = nil) {
        history.removeAll {
            e in
            (since.map { e.visitedAt >= $0 } ?? true) && (profile == nil || e.profile == nil || e.profile == profile)
        }
        // The kept icons would still say which sites were visited.
        if history.isEmpty { FaviconStore.shared.clear() }
    }

    // MARK: Favorites

    func isFavorite(_ url: String) -> Bool { favorites.contains { $0.url == url } }
    func toggleFavorite(url: String, title: String) {
        if let i = favorites.firstIndex(where: { $0.url == url }) { favorites.remove(at: i) }
        else { favorites.append(Favorite(url: url, title: title)) }
    }
    /// Imported favorites, after the ones already here; an address already among them is left out. How many were added.
    @discardableResult
    func addFavorites(_ new: [Favorite]) -> Int {
        var seen = Set(favorites.map(\.url))
        let fresh = new.filter { seen.insert($0.url).inserted }
        if !fresh.isEmpty { favorites.append(contentsOf: fresh) }
        return fresh.count
    }
    func removeFavorites(_ ids: Set<String>) { favorites.removeAll { ids.contains($0.id) } }
    func renameFavorite(id: String, title: String) {
        guard let i = favorites.firstIndex(where: { $0.id == id }) else { return }
        favorites[i].title = title
    }

    func flush() {
        tabsFile.saveNow(tabs); historyFile.saveNow(history); favoritesFile.saveNow(favorites)
        archiveFile.saveNow(archive); settingsFile.saveNow(settings)
    }
}
