import Foundation

/// One row the command bar shows, before it is given an action. `item` is a candidate the host built (an open tab,
/// a history page, a command, a project file); the rest are made from the query itself.
enum OmniRow {
    case item(CommandCandidate)
    /// Open what was typed as an address ("github.com/x", "localhost:3000", "chrome://flags").
    case go(String)
    /// Open the typed address in Little Melon.
    case peek(String)
    /// Search the web. `suggested` is false for the typed query itself, true for the engine's suggestions.
    case search(String, suggested: Bool)
    /// Ask the AI chat (Quick Ask).
    case ask(String)

    /// Stable across re-ranks, so the highlighted row stays put when late results (files, suggestions) arrive.
    var key: String {
        switch self {
        case .item(let c): return "item:" + (c.url.map { "\(c.kind):\($0)" } ?? "\(c.kind):\(c.title)")
        case .go(let s): return "go:" + s
        case .peek(let s): return "peek:" + s
        case .search(let s, let sg): return (sg ? "suggest:" : "search:") + s
        case .ask(let s): return "ask:" + s
        }
    }
}

/// How the command bar orders its results (⌘T / ⌘L). Pure, so the rules are unit-tested (OmniRankingTests).
///
/// The FIRST row is what Return runs, and it never comes from a result that arrives late (suggestions, files), so
/// typing then pressing Return always does the same thing:
///
///   • empty query (⌘T launcher) — no top hit: the most recently used tabs (up to 5, the current one left out),
///     then the commands (up to 5).
///   • an address ("github.com/x", "localhost:3000", "chrome://flags") — go to it; Peek follows.
///   • a question (five or more words, or ending in "?") with Quick Ask on — ask it; the plain search follows.
///   • one word that starts a known site's host ("gi" → github.com) — that site: Switch to Tab when it is open
///     (recently used tabs first), otherwise open it from history (most visited, then most recent, shortest URL).
///   • three or more letters that start a recently used tab's title ("hack" → "Hacker News") — Switch to Tab.
///   • three or more letters that start a command's name or one of its words ("term" → New Terminal) — the command.
///   • anything else — search the web for the query.
///
/// After the top hit, in this order (measured against Arc, 2026-11):
///   1. the typed search, unless it is the top hit (Arc keeps it second too);
///   2. matching open tabs, up to 3 — the 10 most recently used tabs outrank the rest; the current tab is left out;
///   3. for one word: matching history pages (up to 4, by match strength then visits and recency), then the engine's
///      suggestions (up to 4); for several words the other way round (2 suggestions for a question);
///   4. Quick Ask, when the query is two or more words and not already asked at the top;
///   5. matching commands (up to 3) and project files (up to 4).
///
/// Matching: a one- or two-letter query only matches the start of a host or of a word (so "g" doesn't pull in every
/// title with a g in it); from three letters on, anywhere in the title or address also counts, weakest.
enum OmniRanking {
    static let recentTabWindow = 10
    static let maxTabs = 3, maxSuggestions = 4, maxHistory = 4, maxCommands = 3, maxFiles = 4
    static let maxRecentTabsEmpty = 5, maxCommandsEmpty = 5

    struct Input {
        var query: String
        /// Open tabs (`kind == .tab`), each with its `mruRank` (0 = the active tab) and `isActive`.
        var tabs: [CommandCandidate] = []
        var history: [CommandCandidate] = []
        var commands: [CommandCandidate] = []
        var files: [CommandCandidate] = []
        var suggestions: [String] = []
        /// Quick Ask is offered (a provider is chosen and this window may ask).
        var canAsk = false
        var now: Double = Date().timeIntervalSince1970
    }

    static func rank(_ input: Input) -> [OmniRow] {
        let q = input.query.trimmingCharacters(in: .whitespacesAndNewlines)
        let tabs = input.tabs.filter { !$0.isActive }
        if q.isEmpty {
            let recent = tabs.filter { $0.mruRank != nil }.sorted { $0.mruRank! < $1.mruRank! }
            return recent.prefix(maxRecentTabsEmpty).map(OmniRow.item) + input.commands.prefix(maxCommandsEmpty).map(OmniRow.item)
        }
        let lc = q.lowercased()
        let isURL = looksLikeURL(q)
        let asks = input.canAsk && !isURL && isQuestion(q)

        // Matches, best first.
        let tabHits = tabs.compactMap { t -> (CommandCandidate, Int)? in
            let s = strength(lc, title: t.title, url: t.url)
            guard s > 0 else { return nil }
            let recency = t.mruRank.map { $0 < recentTabWindow ? (recentTabWindow - $0) * 15 : 0 } ?? 0
            return (t, s * 100 + recency)
        }.sorted { $0.1 > $1.1 }.map(\.0)
        let historyHits = input.history.compactMap { h -> (CommandCandidate, Int)? in
            let s = strength(lc, title: h.title, url: h.url)
            guard s > 0 else { return nil }
            return (h, s * 100 + frecency(h, now: input.now))
        }.sorted { $0.1 > $1.1 }.map(\.0)
        let commandHits = input.commands.filter { strength(lc, title: $0.title, url: nil) >= 2 }

        // The top hit.
        var top: OmniRow
        var used = Set<String>()
        if isURL {
            top = .go(q)
        } else if asks {
            top = .ask(q)
        } else if let site = siteHit(lc, tabs: tabs, history: input.history, now: input.now) {
            top = .item(site)
        } else if q.count >= 3, let t = tabs.filter({ ($0.mruRank ?? .max) < recentTabWindow && $0.title.lowercased().hasPrefix(lc)
                                                     // A matching command beats jumping to another Space ("terminal" in a
                                                     // new Space makes a terminal here, not a trip to an old one).
                                                     && !($0.spaceName != nil && !commandHits.isEmpty) })
                    .min(by: { $0.mruRank! < $1.mruRank! }) {
            top = .item(t)
        } else if q.count >= 3, let c = commandHits.first {
            top = .item(c)
        } else {
            top = .search(q, suggested: false)
        }
        used.insert(top.key)

        var rows: [OmniRow] = [top]
        @discardableResult func add(_ r: OmniRow) -> Bool { if used.insert(r.key).inserted { rows.append(r); return true }; return false }
        if isURL { add(.peek(q)) }
        // As in Arc: the typed search is always right under the top hit, so "search for exactly this" is one ↓ away.
        add(.search(q, suggested: false))
        var n = 0
        for t in tabHits where n < maxTabs { if add(.item(t)) { n += 1 } }
        func history() {
            var n = 0
            for h in historyHits where n < maxHistory { if add(.item(h)) { n += 1 } }
        }
        func suggestions() {
            guard !isURL else { return }
            var n = 0
            // A suggestion that only differs from the query by case, spacing or punctuation is the same search.
            for s in input.suggestions where n < (asks ? 2 : maxSuggestions) && same(s) != same(q) {
                if add(.search(s, suggested: true)) { n += 1 }
            }
        }
        // One word is usually a place you've been (Arc lists the pages before the suggestions); several words are
        // usually a search, where the engine's suggestions are worth more than pages that merely contain the words.
        let multiWord = q.contains(where: { $0.isWhitespace })
        if multiWord { suggestions(); history() } else { history(); suggestions() }
        // A single word is rarely a question: an Ask row under it is noise.
        if input.canAsk, !isURL, multiWord { add(.ask(q)) }
        for c in commandHits.prefix(maxCommands) { add(.item(c)) }
        for f in input.files.prefix(maxFiles) { add(.item(f)) }
        return rows
    }

    private static func same(_ s: String) -> String { words(s.lowercased()).joined(separator: " ") }

    /// A known site whose host starts with the (one-word) query: an open tab first (most recently used), otherwise the
    /// history page of the best host (visits, then recency), preferring its shortest URL (usually the home page).
    static func siteHit(_ lc: String, tabs: [CommandCandidate], history: [CommandCandidate], now: Double) -> CommandCandidate? {
        guard !lc.contains(where: { $0.isWhitespace }), !lc.contains(".") else { return nil }
        // Sites only: a tool tab's melon://terminal/… isn't a site the word "terminal" names.
        let tabHits = tabs.filter { !($0.url ?? "").hasPrefix("melon:") && host($0.url).hasPrefix(lc) }
        if let t = tabHits.min(by: { ($0.mruRank ?? .max) < ($1.mruRank ?? .max) }) { return t }
        let pages = history.filter { host($0.url).hasPrefix(lc) }
        guard !pages.isEmpty else { return nil }
        var byHost: [String: [CommandCandidate]] = [:]
        for p in pages { byHost[host(p.url), default: []].append(p) }
        let best = byHost.max { a, b in
            let fa = a.value.map { frecency($0, now: now) }.reduce(0, +), fb = b.value.map { frecency($0, now: now) }.reduce(0, +)
            return fa != fb ? fa < fb : a.key.count > b.key.count   // tie → the shorter host
        }!
        return best.value.min { ($0.url ?? "").count < ($1.url ?? "").count }
    }

    /// How well a query matches: 4 host starts with it · 3 title starts with it · 2 every query word starts a word of the
    /// title or address · 1 found anywhere (three letters or more) · 0 no match.
    static func strength(_ lc: String, title: String, url: String?) -> Int {
        let t = title.lowercased()
        let h = host(url)
        if !h.isEmpty, h.hasPrefix(lc) { return 4 }
        if t.hasPrefix(lc) { return 3 }
        // The address counts from its host on: "https" or "www" would otherwise match every "h" or "w".
        let tokens = words(t) + words(h) + words(path(url))
        let qWords = lc.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if !qWords.isEmpty, qWords.allSatisfy({ w in tokens.contains { $0.hasPrefix(w) } }) { return 2 }
        if lc.count >= 3, t.contains(lc) || (url?.lowercased().contains(lc) ?? false) { return 1 }
        // "swift ui" finds "SwiftUI".
        let squeezed = lc.filter { !$0.isWhitespace }
        if squeezed.count >= 3, squeezed != lc, t.filter({ !$0.isWhitespace }).contains(squeezed) { return 1 }
        return 0
    }

    /// Visits and recency, 0…100.
    static func frecency(_ c: CommandCandidate, now: Double) -> Int {
        let age = (now - c.lastVisit) / 86400
        let recency = age < 1 ? 40 : age < 7 ? 25 : age < 30 ? 10 : 0
        return min(60, c.visits * 6) + recency
    }

    /// The host without "www." (empty when there is none).
    static func host(_ url: String?) -> String {
        guard let url, let h = URLComponents(string: url)?.host?.lowercased() else { return "" }
        return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    }

    private static func path(_ url: String?) -> String {
        guard let url, let c = URLComponents(string: url) else { return "" }
        return c.path.lowercased()
    }

    private static func words(_ s: String) -> [String] {
        s.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    /// Whether the query is an address rather than words to search for. Recognises the same explicit schemes
    /// BrowserModel.resolve handles (chrome://, about:, view-source: …), "localhost[:port]", and dotted hosts.
    static func looksLikeURL(_ q: String) -> Bool {
        if let s = URL(string: q)?.scheme?.lowercased(),
           ["http", "https", "melon", "chrome", "about", "view-source", "file", "data", "devtools"].contains(s) {
            return true
        }
        if q.contains(" ") { return false }
        let lower = q.lowercased()
        if lower == "localhost" || lower.hasPrefix("localhost:") || lower.hasPrefix("localhost/") { return true }
        return q.contains(".") && !q.hasSuffix(".") && !q.hasPrefix(".")
    }

    /// Whether a query reads as a question for the AI rather than a search: five or more words, or a question mark at
    /// the end. One to four words stay a web search.
    static func isQuestion(_ q: String) -> Bool {
        let t = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = t.split(whereSeparator: { $0.isWhitespace }).count
        return words >= 5 || (t.hasSuffix("?") && t.count > 1)
    }
}
