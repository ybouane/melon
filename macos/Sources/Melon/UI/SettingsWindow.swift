import AppKit
import SwiftUI

extension Notification.Name {
    /// Posted when an appearance pref (the default background or a layout choice) changes, so the window re-applies it.
    static let melonAppearanceChanged = Notification.Name("melonAppearanceChanged")
    /// Posted when something that affects pane geometry changes (card size, address placement, sidebar shown/hidden).
    static let melonChromeLayoutChanged = Notification.Name("melonChromeLayoutChanged")
}

/// Lightweight preferences (PLAN.md §6B configurable). Persists to UserDefaults; read by the
/// command bar / new-tab routing. Minimal but real — not a placeholder.
@MainActor
final class Prefs: ObservableObject {
    static let shared = Prefs()
    private let d = UserDefaults.standard

    @Published var searchEngine: String { didSet { d.set(searchEngine, forKey: "searchEngine"); changed("search_engine", searchEngine) } }
    @Published var homepage: String { didSet { d.set(homepage, forKey: "homepage"); changed("homepage", homepage == "melon://start" ? "start" : "custom") } }
    /// The AI chat the omnibar asks longer questions (5+ words, or ending in "?"). "Off" keeps every query a search.
    @Published var askProvider: String { didSet { d.set(askProvider, forKey: "askProvider"); changed("ask_provider", askProvider) } }
    /// The command bar shows the search engine's suggestions as you type (what you type goes to that engine). Never in
    /// a private window.
    @Published var searchSuggestions: Bool { didSet { d.set(searchSuggestions, forKey: "searchSuggestions"); changed("search_suggestions", String(searchSuggestions)) } }
    /// Hours before an untouched tab is archived (0 = never). Pinned and folder tabs are exempt.
    @Published var autoArchiveHours: Int { didSet { d.set(autoArchiveHours, forKey: "autoArchiveHours"); changed("auto_archive_hours", String(autoArchiveHours)) } }

    /// Links opened from other apps (Mail, Slack…) open in a Little Melon window, as in Arc; off opens them as tabs.
    @Published var linksInLittleMelon: Bool { didSet { d.set(linksInLittleMelon, forKey: "linksInLittleMelon"); changed("links_in_little_melon", String(linksInLittleMelon)) } }
    /// A playing video pops out into Picture in Picture when you switch away from its tab, as in Arc.
    @Published var autoPictureInPicture: Bool { didSet { d.set(autoPictureInPicture, forKey: "autoPictureInPicture"); changed("auto_pip", String(autoPictureInPicture)) } }
    /// Block known ad and tracker domains on every site (sites can be exempted one by one).
    @Published var blockAds: Bool { didSet { d.set(blockAds, forKey: "blockAds"); changed("block_ads", String(blockAds)); ContentBlocker.shared.apply() } }
    /// Translate pages with Google Translate. Off until the user turns it on, since a translated page's text goes to Google.
    @Published var googleTranslate: Bool { didSet { d.set(googleTranslate, forKey: "googleTranslate"); changed("google_translate", String(googleTranslate)) } }
    /// Google services (Settings ▸ Privacy). See GoogleServices for what each one sends and its fallback.
    @Published var googleFavicons: Bool { didSet { d.set(googleFavicons, forKey: "googleFavicons"); changed("google_favicons", String(googleFavicons)); if googleFavicons { FaviconStore.shared.retryMisses() } } }
    @Published var googleSafeBrowsing: Bool { didSet { d.set(googleSafeBrowsing, forKey: "googleSafeBrowsing"); changed("google_safe_browsing", String(googleSafeBrowsing)); GoogleServices.apply() } }
    @Published var localSafeBrowsing: Bool { didSet { d.set(localSafeBrowsing, forKey: "localSafeBrowsing"); changed("local_safe_browsing", String(localSafeBrowsing)); GoogleServices.apply() } }
    @Published var extensionUpdates: Bool { didSet { d.set(extensionUpdates, forKey: "extensionUpdates"); changed("extension_updates", String(extensionUpdates)); GoogleServices.apply() } }
    /// Cast and Widevine take effect at the next launch (Chromium sets them up once).
    @Published var castEnabled: Bool { didSet { d.set(castEnabled, forKey: "castEnabled"); changed("cast", String(castEnabled)) } }
    @Published var widevine: Bool { didSet { d.set(widevine, forKey: "widevine"); changed("widevine", String(widevine)) } }
    /// Offer to translate pages written in another language (only while Google Translate is on).
    @Published var offerTranslation: Bool { didSet { d.set(offerTranslation, forKey: "offerTranslation"); changed("offer_translation", String(offerTranslation)) } }

    /// The background a Space wears until it is given its own, and the starting point for new Spaces.
    @Published var background: SpaceBackground { didSet { d.set(background.raw, forKey: "background"); notifyAppearance() } }
    @Published var addressPlacement: AddressPlacement { didSet { d.set(addressPlacement.rawValue, forKey: "addressPlacement"); notifyAppearance(); changed("address_placement", addressPlacement.rawValue) } }
    @Published var tabPillStyle: TabPillStyle { didSet { d.set(tabPillStyle.rawValue, forKey: "tabPillStyle"); notifyAppearance(); changed("tab_pill_style", tabPillStyle.rawValue) } }
    @Published var spaceSwitcherStyle: SpaceSwitcherStyle { didSet { d.set(spaceSwitcherStyle.rawValue, forKey: "spaceSwitcherStyle"); notifyAppearance(); changed("space_switcher", spaceSwitcherStyle.rawValue) } }
    @Published var cardInset: Double { didSet { d.set(cardInset, forKey: "cardInset"); notifyAppearance() } }
    @Published var cardRadius: Double { didSet { d.set(cardRadius, forKey: "cardRadius"); notifyAppearance() } }
    @Published var tabDensity: TabDensity { didSet { d.set(tabDensity.rawValue, forKey: "tabDensity"); notifyAppearance(); changed("tab_density", tabDensity.rawValue) } }
    @Published var toolTheme: ToolTheme { didSet { d.set(toolTheme.rawValue, forKey: "toolTheme"); notifyAppearance(); changed("tool_theme", toolTheme.rawValue) } }
    @Published var splitTabStyle: SplitTabStyle { didSet { d.set(splitTabStyle.rawValue, forKey: "splitTabStyle"); notifyAppearance(); changed("split_tab_style", splitTabStyle.rawValue) } }

    private init() {
        searchEngine = d.string(forKey: "searchEngine") ?? "Google"
        homepage = d.string(forKey: "homepage") ?? "melon://start"
        askProvider = ProcessInfo.processInfo.environment["MELON_UI_askProvider"] ?? d.string(forKey: "askProvider") ?? "ChatGPT"
        autoArchiveHours = d.object(forKey: "autoArchiveHours") as? Int ?? 168
        func flag(_ key: String, _ def: Bool) -> Bool {
            ProcessInfo.processInfo.environment["MELON_UI_" + key].map { $0 == "1" || $0 == "true" }
                ?? (UserDefaults.standard.object(forKey: key) as? Bool ?? def)
        }
        searchSuggestions = flag("searchSuggestions", true)
        linksInLittleMelon = flag("linksInLittleMelon", true)
        autoPictureInPicture = flag("autoPictureInPicture", true)
        blockAds = flag("blockAds", true)
        googleTranslate = flag("googleTranslate", false)
        googleFavicons = flag("googleFavicons", false)
        googleSafeBrowsing = flag("googleSafeBrowsing", false)
        localSafeBrowsing = flag("localSafeBrowsing", true)
        extensionUpdates = flag("extensionUpdates", true)
        castEnabled = flag("castEnabled", true)
        widevine = flag("widevine", true)
        offerTranslation = flag("offerTranslation", true)
        // MELON_UI_<key> overrides the stored value for one run, so tests never write to the user's real defaults domain.
        let d = self.d
        func stored(_ key: String) -> String? { ProcessInfo.processInfo.environment["MELON_UI_" + key] ?? d.string(forKey: key) }
        func amount(_ key: String) -> Double? {
            ProcessInfo.processInfo.environment["MELON_UI_" + key].flatMap(Double.init) ?? (d.object(forKey: key) as? Double)
        }
        // Older versions stored a mode and two browser-wide amounts; they carry over into the default background.
        var bg = SpaceBackground(raw: stored("background")) ?? SpaceBackground(raw: stored("appearanceMode")) ?? SpaceBackground()
        if stored("background") == nil {
            bg.noise = amount("noiseAmount") ?? bg.noise
            bg.seeThrough = amount("glassFrost").map { 1 - $0 } ?? bg.seeThrough
        }
        background = bg
        addressPlacement = AddressPlacement(rawValue: stored("addressPlacement") ?? "") ?? .top
        tabPillStyle = TabPillStyle(rawValue: stored("tabPillStyle") ?? "") ?? .soft
        spaceSwitcherStyle = SpaceSwitcherStyle(rawValue: stored("spaceSwitcherStyle") ?? "") ?? .tiles
        cardInset = amount("cardInset") ?? 8
        cardRadius = amount("cardRadius") ?? 11
        tabDensity = TabDensity(rawValue: stored("tabDensity") ?? "") ?? .regular
        toolTheme = ToolTheme(rawValue: stored("toolTheme") ?? "") ?? .match
        splitTabStyle = SplitTabStyle(rawValue: stored("splitTabStyle") ?? "") ?? .hybrid
        syncLook()
    }

    private func syncLook() {
        Theme.look.background = effective(background)
        Theme.look.address = addressPlacement
        Theme.look.pill = tabPillStyle
        Theme.look.switcher = spaceSwitcherStyle
        Theme.look.cardInset = CGFloat(cardInset)
        Theme.look.cardRadius = CGFloat(cardRadius)
        Theme.look.density = tabDensity
        Theme.look.splitTabs = splitTabStyle
    }

    /// What the mini apps should render as right now.
    var resolvedToolTheme: String {
        switch toolTheme {
        case .dark: return "dark"
        case .light: return "light"
        case .match: return Theme.look.background.isLight ? "light" : "dark"
        }
    }

    /// Puts every appearance choice back to how Melon ships. Search and homepage aren't appearance, so they stay.
    func resetAppearance() {
        background = SpaceBackground()
        addressPlacement = .top; tabPillStyle = .soft; spaceSwitcherStyle = .tiles
        cardInset = 8; cardRadius = 11; tabDensity = .regular; toolTheme = .match
        splitTabStyle = .hybrid
    }

    /// Which choice changed, for usage statistics (enumerated values only).
    private func changed(_ setting: String, _ value: String) {
        Telemetry.shared.track("setting_change", ["setting": setting, "value": value])
    }

    private func notifyAppearance() { syncLook(); NotificationCenter.default.post(name: .melonAppearanceChanged, object: nil) }

    /// The chat page that asks `q` right away, for the chosen provider (nil when asking is off).
    func askURL(_ q: String) -> URL? {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#")
        let enc = q.addingPercentEncoding(withAllowedCharacters: allowed) ?? q
        switch askProvider {
        case "Claude": return URL(string: "https://claude.ai/new?q=\(enc)")
        case "Perplexity": return URL(string: "https://www.perplexity.ai/search?q=\(enc)")
        case "ChatGPT": return URL(string: "https://chatgpt.com/?q=\(enc)")
        default: return nil
        }
    }

    /// Whether an omnibar query reads as a question for the AI rather than a search: five or more words, or a
    /// question mark at the end. One to four words stay a web search.
    nonisolated static func isQuestion(_ q: String) -> Bool { OmniRanking.isQuestion(q) }

    /// Build a search URL for the chosen engine.
    func searchURL(_ q: String) -> URL {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        switch searchEngine {
        case "Bing": return URL(string: "https://www.bing.com/search?q=\(enc)")!
        case "DuckDuckGo": return URL(string: "https://duckduckgo.com/?q=\(enc)")!
        case "Brave": return URL(string: "https://search.brave.com/search?q=\(enc)")!
        default: return URL(string: "https://www.google.com/search?q=\(enc)")!
        }
    }
}

