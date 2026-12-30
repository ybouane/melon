import AppKit
import SwiftUI

/// A pickable candidate in the command bar (an open tab, a history entry, a project file, or a
/// URL/search/action).
struct CommandCandidate: Identifiable {
    let id = UUID()
    var icon: String
    var faviconURL: String?
    var title: String
    var subtitle: String
    /// For a "Switch to tab" result whose tab lives in ANOTHER Space — its name + icon, shown as a chip so
    /// it's clear selecting it will also switch Spaces.
    var spaceName: String?
    var spaceIcon: String?
    /// What the row is, and what the ranking (OmniRanking) reads about it.
    var kind: Kind = .other
    /// The page it opens (tabs, history).
    var url: String? = nil
    /// Open tabs: place in the tab history (0 = the active tab), nil when never shown.
    var mruRank: Int? = nil
    var isActive = false
    /// Open tabs: when it was last selected (epoch seconds, 0 = unknown), and whether it lives in another Space than
    /// the window's current one. A tab is only a top hit when it's in this Space and was used recently.
    var lastActive: Double = 0
    var otherSpace = false
    /// History: visit count and the last visit (epoch seconds).
    var visits = 1
    var lastVisit: Double = 0
    /// Commands: other words it's found by ("files" → File Explorer, "git" → Source Control).
    var keywords: [String] = []
    /// A page the ranking made up (a site's home page, or a learned destination with no history entry): the bar
    /// gives it an action that opens its address.
    var synthetic = false
    var run: () -> Void

    enum Kind: String { case tab, history, command, file, other }

    /// The identity of a page, ignoring differences that still land on the same page.
    static func pageKey(_ raw: String) -> String {
        guard var c = URLComponents(string: raw), let host = c.host else { return raw }
        c.fragment = nil
        c.scheme = nil
        c.host = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if c.path == "/" { c.path = "" }
        if c.path.hasSuffix("/") { c.path.removeLast() }
        return c.string ?? raw
    }
}

/// Live, debounced results that arrive after the bar opens: project files and the
/// search engine's suggestions. The host wires `provider` to the Core's `search.files` (candidates whose `run` opens
/// the file in an editor tab) and `suggest` to the engine's suggestion endpoint.
@MainActor
final class OmniSearch: ObservableObject {
    @Published var fileResults: [CommandCandidate] = []
    @Published var suggestions: [String] = []
    /// Host-supplied file-name search (returns candidates whose `run` opens the file).
    var provider: ((String) async -> [CommandCandidate])?
    /// Host-supplied search suggestions (nil when they are off, e.g. in a private window).
    var suggest: ((String) async -> [String])?
    /// The Space's search engines for tab-to-search, and how to search one of them (nil when unavailable).
    @Published var engines: [KeywordEngine] = []
    var engineSearchURL: ((KeywordEngine, String) -> URL?)?
    /// Look up the search engine of sites Chrome hasn't got one for (OpenSearchDiscovery); off in private windows.
    var discoversEngines = false
    /// What the bar has learned about where the user goes, as of when it opened (OmniIntentSnapshot): it doesn't change
    /// while typing, so results hold still.
    var intent: OmniIntentSnapshot = .empty
    /// Counts a navigation chosen in the bar (input typed, page, how). nil in a private window: nothing is learned there.
    var recordIntent: ((String, String, IntentSource) -> Void)?

    /// The highlighted result leads to `pageURL` (a tab or a history page): when no engine searches that site yet,
    /// look for its OpenSearch description, so Tab can search it once found.
    func siteHighlighted(_ pageURL: String?) {
        guard discoversEngines, let pageURL, let u = URL(string: pageURL), u.scheme == "https", let host = u.host,
              KeywordEngine.forSite(pageURL, in: engines) == nil else { return }
        OpenSearchDiscovery.shared.discover(host: host) { [weak self] e in
            guard let self, KeywordEngine.forSite(pageURL, in: self.engines) == nil else { return }
            self.engines.append(e)
        }
    }
    private var task: Task<Void, Never>?
    private var suggestTask: Task<Void, Never>?

    func query(_ q: String) {
        task?.cancel(); suggestTask?.cancel()
        let trimmed = q.trimmingCharacters(in: .whitespacesAndNewlines)
        // Late results never outlive the query they belong to: a row from the previous query would sit under the
        // highlight for a moment and could be what Return opens.
        suggestions = []
        if let suggest, !trimmed.isEmpty, !OmniRanking.looksLikeURL(trimmed) {
            suggestTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 90_000_000)
                guard !Task.isCancelled else { return }
                let r = await suggest(trimmed)
                guard !Task.isCancelled else { return }
                self?.suggestions = r
            }
        }
        guard trimmed.count >= 2, let provider else { fileResults = []; return }
        task = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 150_000_000)   // debounce keystrokes
            guard !Task.isCancelled else { return }
            let r = await provider(trimmed)
            guard !Task.isCancelled else { return }
            self?.fileResults = r
        }
    }
}

/// A search engine you can search directly from the command bar: type the start of its keyword or name, press Tab.
/// Chrome keeps the list per Space (its own engines plus the site searches it detects as you browse).
struct KeywordEngine: Equatable {
    var name: String
    var keyword: String
    var faviconURL: String?
    var isDefault = false
    /// Found by Chrome on a site (OpenSearch or a search form) rather than built in or added by you.
    var detected = false
    /// Melon's own results page (`%s` = the query) for an engine Chrome doesn't list (ungoogled Chromium has no Google,
    /// and OpenSearchDiscovery finds sites Chrome didn't).
    var fallbackTemplate: String? = nil
    /// Chrome's results-page template (`{searchTerms}` …), when the engine build reports it.
    var searchURL: String? = nil

    init(name: String, keyword: String, faviconURL: String? = nil, isDefault: Bool = false, detected: Bool = false) {
        self.name = name; self.keyword = keyword; self.faviconURL = faviconURL; self.isDefault = isDefault; self.detected = detected
    }

    init?(_ d: [String: Any]) {
        guard let name = d["name"] as? String, let kw = d["keyword"] as? String, !name.isEmpty, !kw.isEmpty else { return nil }
        self.init(name: name, keyword: kw, faviconURL: (d["faviconURL"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                  isDefault: d["isDefault"] as? Bool ?? false, detected: d["detected"] as? Bool ?? false)
        searchURL = (d["url"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The site the engine searches (without "www."): its results page's host, else a keyword that is a host
    /// (Chrome names the engines it finds after the site: "github.com").
    var host: String? {
        if let t = searchURL ?? fallbackTemplate {
            let plain = t.replacingOccurrences(of: "\\{[^}]*\\}", with: "x", options: .regularExpression)
                .replacingOccurrences(of: "%s", with: "x")
            if let h = URLComponents(string: plain)?.host, !h.isEmpty { return OpenSearchDiscovery.bare(h) }
        }
        let k = keyword.lowercased()
        guard k.contains("."), !k.contains(where: { $0 == " " || $0 == "/" || $0 == ":" }) else { return nil }
        return OpenSearchDiscovery.bare(k)
    }

    /// The engine that searches the site `pageURL` is on (the same host, or one a subdomain of the other: en.wikipedia.org
    /// ↔ wikipedia.org). The exact host wins, then the site's own engine over a built-in one, then the shortest keyword.
    static func forSite(_ pageURL: String?, in engines: [KeywordEngine]) -> KeywordEngine? {
        guard let pageURL, let u = URL(string: pageURL), ["http", "https"].contains(u.scheme?.lowercased() ?? ""),
              let h = u.host.map(OpenSearchDiscovery.bare), !h.isEmpty else { return nil }
        let hits = engines.filter { e in e.host.map { OpenSearchDiscovery.sameSite($0, h) } ?? false }
        return hits.min { a, b in
            let ax = a.host == h, bx = b.host == h
            if ax != bx { return ax }
            if a.detected != b.detected { return a.detected }
            return a.keyword.count < b.keyword.count
        }
    }

    /// What Tab searches: an engine whose keyword is typed exactly, else the engine of the site the highlighted result
    /// leads to ("hack" → Hacker News → its search), else an engine whose keyword or name the text starts.
    static func tabTarget(text: String, siteURL: String?, in engines: [KeywordEngine]) -> KeywordEngine? {
        let q = text.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return nil }
        if let exact = engines.first(where: {
            $0.keyword.lowercased() == q || OpenSearchDiscovery.bare($0.keyword) == q }) { return exact }
        return forSite(siteURL, in: engines) ?? match(text, in: engines)
    }

    /// Chrome's list for tab-to-search: its placeholder "No Search" left out, and the engines Melon's settings offer added
    /// when Chrome doesn't have them.
    static func list(chrome: [[String: Any]], discovered: [KeywordEngine] = []) -> [KeywordEngine] {
        var out = chrome.compactMap(KeywordEngine.init).filter { $0.keyword != "nosearch" }
        // Sites Melon found a search for that Chrome doesn't have (yet).
        for e in discovered where !out.contains(where: { o in
            o.keyword.lowercased() == e.keyword.lowercased() || (o.host != nil && o.host == e.host) }) {
            out.append(e)
        }
        let melon: [(String, String, String)] = [
            ("Google", "google.com", "https://www.google.com/search?q=%s"),
            ("Bing", "bing.com", "https://www.bing.com/search?q=%s"),
            ("DuckDuckGo", "duckduckgo.com", "https://duckduckgo.com/?q=%s"),
            ("Brave", "search.brave.com", "https://search.brave.com/search?q=%s"),
            // Sites that take a query in their address but declare no OpenSearch, so nothing would find them.
            ("ChatGPT", "chatgpt.com", "https://chatgpt.com/?q=%s"),
            ("Claude", "claude.ai", "https://claude.ai/new?q=%s"),
            ("Perplexity", "perplexity.ai", "https://www.perplexity.ai/search?q=%s"),
        ]
        for (name, kw, template) in melon where !out.contains(where: { $0.keyword.lowercased() == kw }) {
            var e = KeywordEngine(name: name, keyword: kw, faviconURL: "https://\(kw)/favicon.ico")
            e.fallbackTemplate = template
            out.append(e)
        }
        return out
    }

    /// The results page from `fallbackTemplate`, for engines Chrome doesn't know.
    func fallbackURL(_ q: String) -> URL? {
        guard let t = fallbackTemplate else { return nil }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#")
        return URL(string: t.replacingOccurrences(of: "%s", with: q.addingPercentEncoding(withAllowedCharacters: allowed) ?? q))
    }

    /// The engine the typed text points at: the start of its keyword (with or without "www."), of its name, or of a
    /// word in its name. Needs two characters and no spaces. An exact keyword wins, then built-in engines over detected
    /// ones, then the shortest keyword.
    static func match(_ text: String, in engines: [KeywordEngine]) -> KeywordEngine? {
        let q = text.trimmingCharacters(in: .whitespaces).lowercased()
        guard q.count >= 2, !q.contains(" ") else { return nil }
        func bare(_ k: String) -> String { let k = k.lowercased(); return k.hasPrefix("www.") ? String(k.dropFirst(4)) : k }
        let hits = engines.filter { e in
            let name = e.name.lowercased()
            return bare(e.keyword).hasPrefix(q) || e.keyword.lowercased().hasPrefix(q) || name.hasPrefix(q)
                || name.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).contains { $0.hasPrefix(q) }
        }
        return hits.min { a, b in
            let ax = bare(a.keyword) == q || a.keyword.lowercased() == q, bx = bare(b.keyword) == q || b.keyword.lowercased() == q
            if ax != bx { return ax }
            if a.detected != b.detected { return !a.detected }
            return a.keyword.count < b.keyword.count
        }
    }
}

/// The search engine's query suggestions (the OpenSearch JSON every engine serves: `["query", ["s1", "s2", …]]`).
enum SearchSuggestions {
    static func endpoint(engine: String, query q: String) -> URL? {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#")
        let enc = q.addingPercentEncoding(withAllowedCharacters: allowed) ?? q
        switch engine {
        case "Bing": return URL(string: "https://api.bing.com/osjson.aspx?query=\(enc)")
        case "DuckDuckGo": return URL(string: "https://duckduckgo.com/ac/?type=list&q=\(enc)")
        case "Brave": return URL(string: "https://search.brave.com/api/suggest?q=\(enc)")
        default: return URL(string: "https://suggestqueries.google.com/complete/search?client=firefox&q=\(enc)")
        }
    }

    /// Cookie-less, cache-less, short timeout: a slow answer is worthless once the user has typed on.
    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 2
        c.httpCookieAcceptPolicy = .never; c.httpShouldSetCookies = false
        return URLSession(configuration: c)
    }()

    static func fetch(engine: String, query: String) async -> [String] {
        guard let url = endpoint(engine: engine, query: query),
              let (data, resp) = try? await session.data(from: url),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return [] }
        return parse(data)
    }

    static func parse(_ data: Data) -> [String] {
        guard let arr = try? JSONSerialization.jsonObject(with: data) as? [Any], arr.count >= 2,
              let list = arr[1] as? [Any] else { return [] }
        return list.compactMap { $0 as? String }.filter { !$0.isEmpty }
    }
}

/// The command bar: ⌘T to go somewhere, ⌘L to edit the current URL. A floating panel
/// centered over the window. Arc-grade: matches your open tabs + history as you type, plus smart
/// URL/search routing.
@MainActor
final class CommandBarController: NSObject, NSWindowDelegate {
    private var panel: KeyPanel?
    private var dim: WindowScrim?
    /// When the omnibar opens, record the moment so a transient key-loss right after present (see
    /// windowDidResignKey) doesn't instantly dismiss it.
    private var presentedAt = Date.distantPast
    private var reasserted = false

    func present(mode: CommandBarMode, initialText: String, candidates: [CommandCandidate],
                 over parent: NSWindow, onRun: @escaping (URL) -> Void,
                 onPeek: ((URL) -> Void)? = nil, onAsk: ((String) -> Void)? = nil, search: OmniSearch? = nil) {
        dismiss()
        let root = CommandBarView(
            mode: mode, initialText: initialText, candidates: candidates, search: search,
            onRun: { [weak self] url in self?.dismiss(); onRun(url) },
            onPeek: { [weak self] url in self?.dismiss(); onPeek?(url) },
            onAsk: onAsk.map { ask in { [weak self] q in self?.dismiss(); ask(q) } },
            onPick: { [weak self] run in self?.dismiss(); run() },
            onCancel: { [weak self] in self?.dismiss() }
        )
        // Full-window panel: a dimming backdrop over the page (Arc) with the command box floating in
        // the upper third. The backdrop catches clicks-outside to dismiss.
        let pf = parent.frame
        let hosting = NSHostingView(rootView: root)
        hosting.frame = NSRect(origin: .zero, size: pf.size)

        let panel = KeyPanel(contentRect: hosting.frame,
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = hosting; panel.delegate = self

        panel.setFrameOrigin(pf.origin)
        // The dim lives in the window itself so its corners stay round; the panel above it is clear.
        dim = WindowScrim.show(over: parent, alpha: 0.24, animated: false) { [weak self] in self?.dismiss() }
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
        presentedAt = Date(); reasserted = false
    }

    func dismiss() {
        dim?.remove(animated: false); dim = nil
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil
    }

    // Opening the omnibar by clicking the URL field of an UNFOCUSED split pane first switches the active
    // pane, which defers a web-view focus onto the main window for the next runloop — that would steal key
    // from the just-presented panel and instantly dismiss it (the user had to click twice). Within a short
    // settling window after present, re-assert the panel's key status ONCE instead of dismissing, so a
    // single click reliably opens and keeps the omnibar. Clicking the dim backdrop / Esc still dismiss
    // (those go through onCancel, not this key path).
    func windowDidResignKey(_ notification: Notification) {
        guard let panel else { return }
        if !reasserted, Date().timeIntervalSince(presentedAt) < 0.4 {
            reasserted = true
            DispatchQueue.main.async { [weak self] in self?.panel?.makeKeyAndOrderFront(nil) }
            return
        }
        dismiss()
    }
}

private final class KeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// A ranked row made ready to show: what it looks like, what Return says it does, and what it runs.
private struct BarRow: Identifiable {
    enum Role { case tab, history, command, file, search, suggestion, go, peek, ask }
    let key: String
    let role: Role
    let candidate: CommandCandidate
    /// The action label on the right ("Switch to Tab", "Search Google" …).
    let hint: String
    var id: String { key }
    /// The page it opens, for the rows the omnibar learns from (tabs, history pages, typed addresses).
    var learnsURL: String? {
        guard role == .tab || role == .history || role == .go, let u = candidate.url, u.hasPrefix("http") else { return nil }
        return u
    }
}

private struct CommandBarView: View {
    let mode: CommandBarMode
    let initialText: String
    let candidates: [CommandCandidate]
    var search: OmniSearch?
    var onRun: (URL) -> Void
    var onPeek: (URL) -> Void
    var onAsk: ((String) -> Void)?
    var onPick: (@escaping () -> Void) -> Void
    var onCancel: () -> Void

    @State private var text = ""
    /// The highlighted row, by key (not index), so a row arriving late (a suggestion, a file) doesn't move the
    /// highlight onto something else. nil = the first row.
    @State private var selKey: String?
    @State private var keyMonitor: Any?
    /// Tab-to-search: the engine the query goes to (Tab picked it), nil for the usual mixed results.
    @State private var engineMode: KeywordEngine?
    @FocusState private var focused: Bool
    /// The last ranked rows and what they were ranked for (see `rows(for:)`). A class, so reading it never redraws.
    @State private var rowsMemo = RowsMemo()
    final class RowsMemo {
        var key: String?; var rows: [BarRow] = []
        /// The row the last ranking led with, and the site it is on: the next ranking starts from it (stable while typing).
        var top: OmniRow?; var topHost: String?
    }
    /// A completion the user took (Tab or →): what they had typed and what the field says now.
    @State private var accepted: (typed: String, text: String)?
    @ObservedObject private var searchObserver: OmniSearch

    private let tabs: [CommandCandidate], history: [CommandCandidate], commands: [CommandCandidate]
    /// The open tabs' live favicons by host, so every row of a site shows its best icon (SiteIcon).
    private let liveIcons: [String: [String]]

    init(mode: CommandBarMode, initialText: String, candidates: [CommandCandidate], search: OmniSearch?,
         onRun: @escaping (URL) -> Void, onPeek: @escaping (URL) -> Void, onAsk: ((String) -> Void)?,
         onPick: @escaping (@escaping () -> Void) -> Void, onCancel: @escaping () -> Void) {
        self.mode = mode; self.initialText = initialText; self.candidates = candidates; self.search = search
        self.onRun = onRun; self.onPeek = onPeek; self.onAsk = onAsk; self.onPick = onPick; self.onCancel = onCancel
        self.searchObserver = search ?? OmniSearch()
        tabs = candidates.filter { $0.kind == .tab }
        history = candidates.filter { $0.kind == .history }
        commands = candidates.filter { $0.kind == .command }
        var icons: [String: [String]] = [:]
        for t in tabs {
            let h = SiteIconChoice.host(t.url)
            if !h.isEmpty, let f = t.faviconURL, !(icons[h]?.contains(f) ?? false) { icons[h, default: []].append(f) }
        }
        liveIcons = icons
    }

    /// Arc's command bar, measured: 764 points wide, a 63-point input row with 20-point text, 45-point rows 5 apart.
    static let width: CGFloat = 760
    static let maxVisibleRows = 9

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .top) {
                // Click outside the box to dismiss. The dim itself is drawn by the window underneath (WindowScrim).
                Color.clear.ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: onCancel)
                arrowKeys(commandBox)
                    .frame(width: min(Self.width, geo.size.width - 48))
                    .padding(.top, max(80, geo.size.height * 0.16))
            }
        }
        .onAppear {
            text = initialText
            // Test: "duc\tcats" = type "duc", press Tab (tab-to-search), type "cats".
            if CommandLine.arguments.contains("--melon-test-cmdbar"), let tab = initialText.firstIndex(of: "\t") {
                engineMode = tabEngine(String(initialText[..<tab]), sel: nil)
                text = String(initialText[initialText.index(after: tab)...])
            }
            search?.query(text)
            DispatchQueue.main.async { focused = true }
            let t = $text, s = $selKey, em = $engineMode, acc = $accepted
            if CommandLine.arguments.contains("--melon-test-cmdbar") {   // the rows as ranked, once late results are in
                let engines = search?.engines ?? []
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    let line = "cmdbar-rows: [\(initialText.replacingOccurrences(of: "\t", with: "⇥"))] engines=\(engines.map { "\($0.name)/\($0.keyword)\($0.detected ? "*" : "")" }.joined(separator: ",")) "
                        + "tabHint=\(self.tabEngine(t.wrappedValue, sel: s.wrappedValue)?.name ?? "-") mode=\(em.wrappedValue?.name ?? "-") "
                        + self.rows(for: t.wrappedValue).map { "\($0.role):\($0.candidate.title)\($0.candidate.url.map { " <\($0)>" } ?? "")" }
                            .joined(separator: " · ")
                    NSLog("[Melon] %@", line)
                    if let out = ProcessInfo.processInfo.environment["MELON_TEST_OUT"] {
                        let h = FileHandle(forWritingAtPath: out) ?? { FileManager.default.createFile(atPath: out, contents: nil)
                            return FileHandle(forWritingAtPath: out) }()
                        h?.seekToEndOfFile(); h?.write(Data((line + "\n").utf8)); try? h?.close()
                    }
                }
            }
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
                // Tab-to-search: Tab on text that names an engine searches that engine instead; Delete on an empty
                // query goes back to the usual results.
                let plain = e.modifierFlags.intersection([.option, .command, .shift, .control]).isEmpty
                if e.keyCode == 48, plain, em.wrappedValue == nil,
                   let engine = self.tabEngine(t.wrappedValue, sel: s.wrappedValue) {
                    em.wrappedValue = engine
                    t.wrappedValue = ""
                    A11y.announce(L10n.t("Search {name}", ["name": engine.name]))
                    return nil
                }
                // → at the end of the text, or Tab, takes the inline completion (Chrome).
                if em.wrappedValue == nil, plain, e.keyCode == 124 || (e.keyCode == 48 && !e.modifierFlags.contains(.shift)),
                   e.keyCode == 48 || Self.caretAtEnd(), let done = self.completionText(t.wrappedValue, sel: s.wrappedValue) {
                    acc.wrappedValue = (typed: t.wrappedValue, text: done)
                    t.wrappedValue = done
                    return nil
                }
                // Tab / ⇧Tab move the highlight through the suggestions, as in Chrome, and typing stays in the field:
                // Return then opens the highlighted one. (Left to macOS, Tab moved focus onto a row, where Return did
                // nothing.)
                let tabMods = e.modifierFlags.intersection([.option, .command, .control])
                if e.keyCode == 48, tabMods.isEmpty {
                    let live = self.rows(for: t.wrappedValue)
                    guard !live.isEmpty else { return nil }
                    let i = Self.index(of: s.wrappedValue, in: live)
                    let next = e.modifierFlags.contains(.shift) ? max(i - 1, 0) : min(i + 1, live.count - 1)
                    s.wrappedValue = live[next].key
                    return nil
                }
                if e.keyCode == 51, plain, em.wrappedValue != nil, t.wrappedValue.isEmpty {
                    em.wrappedValue = nil
                    return nil
                }
                // ⌥⏎ / ⌘⏎ / ⇧⏎ are caught HERE rather than via onKeyPress/onSubmit: the focused text field (and,
                // for ⌘, the menu key-equivalent path) swallow a modified Return before SwiftUI sees it —
                // which is why ⌘⏎ never fired and ⌥⏎ was flaky. Run the HIGHLIGHTED row (a URL, a file, OR a
                // "New Terminal"/native-app action) — its own `run` reads the live modifier flags to open in
                // a split (⌥), a new tab (⌘) or Little Melon (⌘⌥ or ⇧), for tool tabs too, not just web pages.
                guard e.keyCode == 36, !e.modifierFlags.intersection([.option, .command, .shift]).isEmpty else { return e }
                let live = self.rows(for: t.wrappedValue)
                guard !live.isEmpty else { return e }
                let chosen = live[Self.index(of: s.wrappedValue, in: live)]
                self.recordIntent(chosen, query: t.wrappedValue)
                self.onPick(chosen.candidate.run)
                return nil
            }
        }
        .onDisappear { if let m = keyMonitor { NSEvent.removeMonitor(m); keyMonitor = nil } }
        // A site without a known search engine is looked up while it's highlighted, so Tab can search it.
        .onChange(of: highlightedPage) { search?.siteHighlighted($0) }
        .onChange(of: text) { _ in
            selKey = nil
            if let a = accepted, a.text != text { accepted = nil }
            // Typing a whole keyword and a space picks that engine, as in Chrome.
            if engineMode == nil, text.hasSuffix(" "), let e = search?.engines.first(where: {
                $0.keyword.caseInsensitiveCompare(String(text.dropLast())) == .orderedSame }) {
                engineMode = e; text = ""; return
            }
            if engineMode == nil { search?.query(text) }
        }
        // Combobox behaviour for VoiceOver: speak the suggestion that Up/Down highlights.
        .onChange(of: selKey) { _ in
            let r = allRows
            if !r.isEmpty { let i = Self.index(of: selKey, in: r); A11y.announce("\(r[i].candidate.title), \(r[i].hint), \(i + 1) of \(r.count)") }
        }
        .onExitCommand { if engineMode != nil { engineMode = nil; text = "" } else { onCancel() } }
    }

    private static func index(of key: String?, in rows: [BarRow]) -> Int {
        key.flatMap { k in rows.firstIndex { $0.key == k } } ?? 0
    }

    /// ↑/↓ (and ⌃P/⌃N, as in Arc and the shell) move the highlight, ⏎ runs it (macOS 14+); otherwise ⏎ runs the
    /// first row. ⌥⏎ / ⌘⏎ / ⇧⏎ are read by the key monitor above.
    @ViewBuilder private func arrowKeys<V: View>(_ v: V) -> some View {
        if #available(macOS 14, *) {
            v.onKeyPress(.downArrow) { move(1); return .handled }
             .onKeyPress(.upArrow) { move(-1); return .handled }
             .onKeyPress(keys: ["n", "p"]) { press in
                 guard press.modifiers == .control else { return .ignored }
                 move(press.key == "n" ? 1 : -1); return .handled
             }
        } else { v }
    }

    private func move(_ d: Int) {
        let r = allRows
        guard !r.isEmpty else { return }
        let i = min(max(Self.index(of: selKey, in: r) + d, 0), r.count - 1)
        selKey = r[i].key
    }

    private var commandBox: some View {
        let rows = allRows
        return VStack(spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: "magnifyingglass").font(.system(size: 16, weight: .medium)).foregroundStyle(Theme.textMuted)
                    .frame(width: 22)
                if let engine = engineMode {
                    EngineChip(engine: engine, liveIcons: liveIcons)
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
                // The prompt in the muted text color: the system placeholder color is too faint on glass over bright pages.
                TextField("", text: $text,
                          prompt: Text(engineMode == nil ? L10n.t("Search or enter address…") : L10n.t("Search…")).foregroundColor(Theme.textMuted))
                    .textFieldStyle(.plain).font(.system(size: 20)).foregroundStyle(Theme.text)
                    .focused($focused).onSubmit(runSelected)
                    .overlay(alignment: .leading) { completionGhost }
                    .accessibilityLabel(engineMode.map { L10n.t("Search {name}", ["name": $0.name]) } ?? (mode == .newTab ? L10n.t("Search or enter address") : L10n.t("Edit address")))
                    .accessibilityHint(engineMode == nil
                        ? L10n.t("Type, then use Up and Down to choose a suggestion and Return to open it. Tab searches a site you name. Escape closes.")
                        : L10n.t("Type, then Return to search. Delete on an empty field goes back."))
                if engineMode == nil, let engine = tabEngine(text, rows: rows, sel: selKey) {
                    HStack(spacing: 8) {
                        Text(L10n.t("Search {name}", ["name": engine.name])).font(.system(size: 14)).foregroundStyle(Theme.textFaint).lineLimit(1)
                        Text(L10n.t("Tab")).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.textMuted)
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .fixedSize()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(L10n.t("Press Tab to search {name}", ["name": engine.name]))
                }
            }
            .animation(.snappy(duration: 0.18), value: engineMode)
            .padding(.horizontal, 20).frame(height: 62)

            if !rows.isEmpty {
                Rectangle().fill(Theme.separator).frame(height: 0.5)
                let sel = Self.index(of: selKey, in: rows)
                let entries = sections(rows)
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(spacing: Row.gap) {
                            ForEach(entries, id: \.id) { e in
                                if let title = e.header {
                                    SectionHeader(title: title)
                                } else if let i = e.index {
                                    Row(row: rows[i], highlighted: i == sel, liveIcons: liveIcons) { activate(rows[i]) }.id(rows[i].key)
                                }
                            }
                        }.padding(Row.inset)
                    }
                    // ScrollView takes all offered height, so it needs the content's own, or short lists leave a blank band.
                    .frame(height: min(listHeight(entries, cap: Self.maxVisibleRows), listHeight(entries, cap: .max)))
                    .onChange(of: selKey) { k in if let k { proxy.scrollTo(k) } else if let f = rows.first { proxy.scrollTo(f.key) } }
                }
                keyHints(rows, sel: sel)
            }
        }
        // Glass with a veil of the raised color, so the bar stays legible over light web pages.
        .glassSurface(cornerRadius: 18, veil: 0.84)   // nearly opaque: the bar is read over any page, bright ones included
    }

    /// The rest of the address the first row leads to, after what's typed, as Chrome completes inline. Tab or → takes it.
    @ViewBuilder private var completionGhost: some View {
        if let done = completionText(text, sel: selKey), done.count > text.count {
            HStack(spacing: 0) {
                Text(text).hidden()
                Text(String(done.dropFirst(text.count)))
                    .foregroundStyle(Theme.textFaint)
            }
            .font(.system(size: 20)).lineLimit(1).allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    private struct Entry { let id: String; let header: String?; let index: Int? }

    /// Section headers only for the launcher view (no query): "Recent Tabs" and "Commands". While typing, the list is one
    /// ranked run — a header between the top hit and the rest would split what Return runs from what it ranked.
    private func sections(_ rows: [BarRow]) -> [Entry] {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var out: [Entry] = []
        var last: BarRow.Role?
        for (i, r) in rows.enumerated() {
            if empty, r.role != last {
                out.append(Entry(id: "h:\(i)", header: r.role == .tab ? L10n.t("Recent Tabs") : r.role == .history ? L10n.t("Go To") : L10n.t("Commands"), index: nil))
            }
            last = r.role
            out.append(Entry(id: r.key, header: nil, index: i))
        }
        return out
    }

    private func listHeight(_ entries: [Entry], cap: Int) -> CGFloat {
        var h: CGFloat = Row.inset * 2, rowsSeen = 0
        for e in entries {
            if rowsSeen >= cap { break }
            h += (e.header != nil ? SectionHeader.height : Row.height) + Row.gap
            if e.index != nil { rowsSeen += 1 }
        }
        if cap != .max, rowsSeen >= cap { h += Row.height * 0.5 }   // a half row peeks: there's more below
        return h - Row.gap
    }

    private func keyHints(_ rows: [BarRow], sel: Int) -> some View {
        HStack(spacing: 14) {
            hint("return", rows.isEmpty ? L10n.t("Open") : rows[sel].hint)
            hint("option", L10n.t("Split")); hint("command", L10n.t("New Tab")); hint("shift", L10n.t("Little Melon"))
            Spacer()
            Text(L10n.t("esc")).font(.system(size: 10, weight: .medium)).padding(.horizontal, 4).padding(.vertical, 1)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 4))
            Text(L10n.t("Close"))
        }
        .font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        .padding(.horizontal, 16).frame(height: 32)
        .overlay(alignment: .top) { Rectangle().fill(Theme.separator).frame(height: 0.5) }
    }
    private func hint(_ symbol: String, _ title: String) -> some View {
        HStack(spacing: 5) { Image(systemName: symbol).font(.system(size: 9, weight: .semibold)); Text(title) }
    }

    private var allRows: [BarRow] { rows(for: text) }

    /// The page the highlighted row opens, when it's a tab or a history page (a site you've been to).
    private var highlightedPage: String? {
        guard engineMode == nil, !text.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        let r = allRows
        guard !r.isEmpty else { return nil }
        let row = r[Self.index(of: selKey, in: r)]
        return row.role == .tab || row.role == .history ? row.candidate.url : nil
    }

    /// The engine Tab searches for this text and the highlighted row (KeywordEngine.tabTarget). Takes the query and
    /// selection as parameters for the key monitor, like `rows(for:)`.
    private func tabEngine(_ query: String, rows ranked: [BarRow]? = nil, sel: String?) -> KeywordEngine? {
        let engines = search?.engines ?? []
        guard !engines.isEmpty, !query.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        let r = ranked ?? rows(for: query)
        let row = r.isEmpty ? nil : r[Self.index(of: sel, in: r)]
        let site = row.flatMap { $0.role == .tab || $0.role == .history || $0.role == .go ? $0.candidate.url : nil }
        return KeywordEngine.tabTarget(text: query, siteURL: site, in: engines)
    }

    /// The ranked rows for a query (OmniRanking has the rules), made into runnable rows. Takes the query as a parameter
    /// (not `self.text`) so the ⌥⏎/⌘⏎ key monitor can recompute them with the LIVE text without a stale `self`.
    private func rows(for query: String) -> [BarRow] {
        // One ranking per change: the list, the highlighted page and the Tab hint all read the rows on every redraw,
        // and each used to rank every tab and history page again.
        let key = [engineMode?.keyword ?? "", query, "\(tabs.count)/\(history.count)", searchObserver.suggestions.joined(separator: "\u{2}"),
                   searchObserver.fileResults.map { $0.title + "\u{3}" + ($0.url ?? "") }.joined(separator: "\u{2}")]
            .joined(separator: "\u{1}")
        if rowsMemo.key == key { return rowsMemo.rows }
        let r = computeRows(for: query)
        rowsMemo.key = key
        rowsMemo.rows = r
        return r
    }

    private func computeRows(for query: String) -> [BarRow] {
        if let engine = engineMode {
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty, let url = search?.engineSearchURL?(engine, q) else { return [] }
            return [BarRow(key: "engine:\(engine.keyword)", role: .search,
                           candidate: CommandCandidate(icon: "magnifyingglass", faviconURL: engine.faviconURL, title: q, subtitle: "",
                                                       url: url.absoluteString, run: { onRun(url) }),
                           hint: L10n.t("Search {name}", ["name": engine.name]))]
        }
        let canAsk = onAsk != nil && Prefs.shared.askURL("q") != nil
        let ranked = OmniRanking.rank(.init(query: query, tabs: tabs, history: history, commands: commands,
                                            files: searchObserver.fileResults, suggestions: searchObserver.suggestions,
                                            canAsk: canAsk, intent: searchObserver.intent, incumbentHost: rowsMemo.topHost))
        rowsMemo.top = ranked.first
        if case .item(let c)? = ranked.first, let u = c.url, !OmniRanking.host(u).isEmpty { rowsMemo.topHost = OmniRanking.host(u) }
        let engine = Prefs.shared.searchEngine
        return ranked.map { r in
            switch r {
            case .item(var c):
                // A page the ranking made up (a home page, a learned destination) opens its address.
                if c.synthetic, let u = c.url.flatMap(URL.init(string:)) { c.run = { onRun(u) } }
                switch c.kind {
                case .tab: return BarRow(key: r.key, role: .tab, candidate: c, hint: L10n.t("Switch to Tab"))
                case .history: return BarRow(key: r.key, role: .history, candidate: c, hint: L10n.t("Open"))
                case .command: return BarRow(key: r.key, role: .command, candidate: c, hint: L10n.t("Run"))
                case .file, .other: return BarRow(key: r.key, role: .file, candidate: c, hint: L10n.t("Open"))
                }
            case .go(let q):
                let url = BrowserModel.resolve(q)
                return BarRow(key: r.key, role: .go, candidate: CommandCandidate(icon: "globe", title: q, subtitle: "",
                              url: url.absoluteString, run: { onRun(url) }), hint: L10n.t("Open"))
            case .peek(let q):
                let url = BrowserModel.resolve(q)
                return BarRow(key: r.key, role: .peek, candidate: CommandCandidate(icon: "macwindow.on.rectangle",
                              title: L10n.t("Peek {q}", ["q": q]), subtitle: "", run: { onPeek(url) }), hint: L10n.t("Little Melon"))
            case .search(let q, let suggested):
                return BarRow(key: r.key, role: suggested ? .suggestion : .search,
                              candidate: CommandCandidate(icon: "magnifyingglass", title: q, subtitle: "",
                                                          run: { onRun(Prefs.shared.searchURL(q)) }),
                              hint: L10n.t("Search {name}", ["name": engine]))
            case .ask(let q):
                return BarRow(key: r.key, role: .ask, candidate: CommandCandidate(icon: "sparkles", title: q, subtitle: "",
                              run: { onAsk?(q) }), hint: L10n.t("Ask {name}", ["name": Prefs.shared.askProvider]))
            }
        }
    }

    private func runSelected() {
        let rows = allRows
        guard !rows.isEmpty else { return }
        activate(rows[Self.index(of: selKey, in: rows)])
    }
    private func activate(_ r: BarRow) { recordIntent(r, query: text); onPick(r.candidate.run) }

    /// Teaches the omnibar where the user went: a typed address, an accepted completion or a chosen result counts as a
    /// strong signal for the page (and, with the typed words, for what those words mean).
    private func recordIntent(_ r: BarRow, query: String) {
        guard engineMode == nil, let record = searchObserver.recordIntent, let url = r.learnsURL else { return }
        var input = query
        var source: IntentSource = r.role == .go ? .typed : .selection
        if let a = accepted, a.text == query { input = a.typed; source = .autocomplete }
        else if r.role != .go, r.key == rows(for: query).first?.key,
                OmniRanking.completion(for: query, top: rowsMemo.top) != nil { source = .autocomplete }
        record(input, url, source)
    }

    /// The inline completion for the query, when the first row is what Return would run (the highlight hasn't moved).
    private func completionText(_ query: String, sel: String?) -> String? {
        guard engineMode == nil else { return nil }
        let r = rows(for: query)
        guard !r.isEmpty, Self.index(of: sel, in: r) == 0 else { return nil }
        return OmniRanking.completion(for: query, top: rowsMemo.top)
    }

    /// The caret sits after the last character (a completion only extends from there).
    private static func caretAtEnd() -> Bool {
        guard let tv = NSApp.keyWindow?.firstResponder as? NSTextView else { return false }
        let r = tv.selectedRange()
        return r.length == 0 && r.location == (tv.string as NSString).length
    }
}

/// The engine a tab-to-search query goes to, in the input row (Arc's chip).
private struct EngineChip: View {
    let engine: KeywordEngine
    let liveIcons: [String: [String]]
    var body: some View {
        HStack(spacing: 6) {
            // The site's own icon, shared with its rows (SiteIcon); the stored one only for sites you've been to.
            if engine.host != nil || engine.faviconURL != nil {
                SiteIcon(url: engine.host.map { "https://\($0)/" }, own: engine.faviconURL, liveIcons: liveIcons,
                         useStore: engine.detected, onDark: !Theme.isLight, fallback: AnyView(Color.clear))
                    .frame(width: 16, height: 16).clipShape(RoundedRectangle(cornerRadius: 3))
            }
            Text(engine.name).font(.system(size: 15, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
        }
        .padding(.horizontal, 12).frame(height: 32)
        .background(Theme.elevated, in: Capsule())
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L10n.t("Searching {name}", ["name": engine.name]))
    }
}

private struct SectionHeader: View {
    static let height: CGFloat = 26
    let title: String
    var body: some View {
        Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.textFaint)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.top, 4)
            .frame(height: Self.height).accessibilityAddTraits(.isHeader)
    }
}

private struct Row: View {
    static let height: CGFloat = 44
    static let gap: CGFloat = 4
    static let inset: CGFloat = 8
    let row: BarRow
    let highlighted: Bool
    let liveIcons: [String: [String]]
    var run: () -> Void
    @State private var hover = false

    private var c: CommandCandidate { row.candidate }
    private var titleColor: Color { highlighted ? .white : Theme.text }
    private var subColor: Color { highlighted ? Color.white.opacity(0.78) : Theme.textFaint }

    /// Where the row leads, shortened the way Arc shows it: no scheme, no "www.", no trailing slash.
    private var shownURL: String? {
        guard row.role == .tab || row.role == .history || row.role == .file, let raw = row.role == .file ? c.subtitle : c.url
        else { return nil }
        if row.role == .file { return raw }
        guard let comps = URLComponents(string: raw), let host = SiteName.host(comps) else { return raw }
        var s = (host.hasPrefix("www.") ? String(host.dropFirst(4)) : host) + SiteName.readable(comps.percentEncodedPath)
        if s.hasSuffix("/") { s.removeLast() }
        return s
    }

    var body: some View {
        Button(action: run) {
            HStack(spacing: 12) {
                leading.frame(width: 20, height: 20)
                // The address only when it fits beside the whole title; a long title keeps the room.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        title
                        if let u = shownURL, u != c.title {
                            Text("— " + u).font(.system(size: 13)).foregroundStyle(subColor).lineLimit(1)
                        }
                    }
                    title
                }
                Spacer(minLength: 10)
                trailing
            }
            .padding(.horizontal, 12).frame(height: Self.height)
            .background(highlightFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        // Rows never take keyboard focus (no system focus ring): the highlight is the one indicator, and typing,
        // the arrows, Tab and Return all stay with the field.
        .focusable(false)
        .accessibilityLabel(c.title + (shownURL.map { ", " + $0 } ?? "") + ", " + row.hint)
        .accessibilityAddTraits(highlighted ? .isSelected : [])
    }

    private var title: some View {
        Text(c.title).font(.system(size: 14, weight: highlighted ? .semibold : .medium))
            .foregroundStyle(titleColor).lineLimit(1)
    }

    /// A site's rows share its best icon (SiteIcon): the stored one, an open tab's, or the row's own, the sharpest.
    @ViewBuilder private var leading: some View {
        let site = row.role == .tab || row.role == .history || row.role == .go
        if (site && !(c.url ?? "").hasPrefix("melon:")) || c.faviconURL != nil {
            SiteIcon(url: site ? c.url : nil, own: c.faviconURL, liveIcons: site ? liveIcons : [:],
                     useStore: row.role != .go, onDark: highlighted || !Theme.isLight, fallback: AnyView(symbol))
                .frame(width: 18, height: 18).clipShape(RoundedRectangle(cornerRadius: 4))
        } else { symbol }
    }

    private var symbol: some View {
        Image(systemName: c.icon).font(.system(size: 14, weight: .medium))
            .foregroundStyle(highlighted ? Color.white : row.role == .ask ? Theme.accent(Theme.look.accentHex) : Theme.textMuted)
    }

    /// The action on the right. A tab always says "Switch to Tab" (it does something different from every other row);
    /// Quick Ask and the typed search always name themselves (they'd otherwise read like a suggestion); the rest only
    /// label the highlighted row, where it tells you what Return does.
    @ViewBuilder private var trailing: some View {
        HStack(spacing: 6) {
            if row.role == .tab, let sn = c.spaceName {
                // Cross-Space tab: a chip with the target Space's icon + name, so it's clear the jump also switches Spaces.
                HStack(spacing: 3) {
                    SpaceIconView(icon: c.spaceIcon, size: 11)
                    Text(sn).font(.system(size: 10.5, weight: .medium)).lineLimit(1)
                }
                .padding(.horizontal, 7).padding(.vertical, 2)
                .background(highlighted ? Color.white.opacity(0.18) : Theme.elevated, in: Capsule())
            }
            if row.role == .tab || row.role == .ask || row.role == .search || highlighted {
                Text(row.hint).font(.system(size: 12))
                Image(systemName: highlighted ? "return" : "arrow.forward").font(.system(size: 10, weight: .semibold))
            }
        }
        .foregroundStyle(subColor).fixedSize()
    }

    // Arc highlights the selected row with the Space accent (a solid colored pill).
    private var highlightFill: Color {
        if highlighted { return Theme.selectionFill(Theme.look.accentHex) }
        if hover { return Theme.elevatedHover }
        return .clear
    }
}
