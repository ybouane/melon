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
///   • empty query (⌘T launcher) — no top hit: the most recently used tabs (up to 5, this Space's first, the current
///     one left out), then the commands (up to 5).
///   • an address ("github.com/x", "localhost:3000", "chrome://flags") — go to it; Peek follows.
///   • a question (five or more words, or ending in "?") with Quick Ask on — ask it; the plain search follows.
///   • one word that starts a known site's host ("gi" → github.com) — that site: Switch to Tab when a FRESH tab has it
///     (see below), otherwise open it from history (most visited, then most recent, shortest URL).
///   • three or more letters that start a fresh tab's title ("hack" → "Hacker News") — Switch to Tab.
///   • three or more letters that start a command's name or one of its words ("term" → New Terminal) — the command.
///   • anything else — search the web for the query.
///
/// A tab is FRESH when it is in the window's current Space and was in use within the last day (`freshness`, which
/// decays from 1 at an hour to 0 at a day). Only a fresh tab can be the top hit: a tab in another Space or one left
/// alone for a day is still listed, but under the history pages that match as well, with its Space's chip.
///
/// After the top hit, in this order (measured against Arc, 2026-11):
///   1. the typed search, unless it is the top hit (Arc keeps it second too);
///   2. matching fresh tabs, up to 3, the most recently used first; the current tab is left out;
///   3. for one word: matching history pages (up to 4) mixed with stale or other-Space tabs (up to 2, each ranked as
///      one match-strength below a page), then the engine's suggestions (up to 4); for several words the other way
///      round (2 suggestions for a question);
///   4. Quick Ask, when the query is two or more words and not already asked at the top;
///   5. matching commands (up to 3) and project files (up to 4).
///
/// A history page that a fresh tab already shows is left out (the tab is the way back to it); one that only a stale or
/// other-Space tab shows stays, so the site still opens here in this Space.
///
/// Matching: a one- or two-letter query only matches the start of a host or of a word (so "g" doesn't pull in every
/// title with a g in it); from three letters on, anywhere in the title or address also counts, weakest.
enum OmniRanking {
    static let recentTabWindow = 10
    static let maxTabs = 3, maxSuggestions = 4, maxHistory = 4, maxCommands = 3, maxFiles = 4, maxStaleTabs = 2
    static let maxRecentTabsEmpty = 5, maxCommandsEmpty = 5
    /// A tab used within this long (seconds) counts fully as fresh; after `freshWindow` not at all.
    static let fullyFresh: Double = 3600, freshWindow: Double = 86_400

    struct Input {
        var query: String
        /// Open tabs (`kind == .tab`), each with its `mruRank` (0 = the active tab), `isActive`, `lastActive` and
        /// `otherSpace`.
        var tabs: [CommandCandidate] = []
        var history: [CommandCandidate] = []
        var commands: [CommandCandidate] = []
        var files: [CommandCandidate] = []
        var suggestions: [String] = []
        /// Quick Ask is offered (a provider is chosen and this window may ask).
        var canAsk = false
        var now: Double = Date().timeIntervalSince1970
        /// What the bar has learned about where the user goes (OmniIntentSnapshot). nil ranks by history alone.
        var intent: OmniIntentSnapshot? = nil
        /// The site the previous ranking of this bar led with: it keeps the lead against a near-equal rival, so the
        /// top result doesn't flip while typing.
        var incumbentHost: String? = nil
    }
    static let maxDestinationsEmpty = 4

    /// When each tab was last in use: when it was selected, or — when it stayed the active tab for a while — when the
    /// tab after it in the tab history took over (a tab you sat on all day is fresh when you just left it).
    static func lastUsed(_ tabs: [CommandCandidate]) -> [UUID: Double] {
        var byRank: [Int: Double] = [:]
        for t in tabs { if let r = t.mruRank { byRank[r] = t.lastActive } }
        var out: [UUID: Double] = [:]
        for t in tabs {
            var used = t.lastActive
            if let r = t.mruRank, r > 0, let next = byRank[r - 1] { used = max(used, next) }
            if t.isActive { used = .greatestFiniteMagnitude }
            out[t.id] = used
        }
        return out
    }

    /// 0…1: 1 for a tab in this Space used within the hour, decaying (by the log of its age) to 0 at a day; always 0
    /// for a tab in another Space or one never used.
    static func freshness(_ t: CommandCandidate, lastUsed: Double, now: Double) -> Double {
        guard !t.otherSpace, t.spaceName == nil, lastUsed > 0 else { return 0 }
        let age = max(0, now - lastUsed)
        if age <= fullyFresh { return 1 }
        if age >= freshWindow { return 0 }
        return 1 - log(age / fullyFresh) / log(freshWindow / fullyFresh)
    }

    static func rank(_ input: Input) -> [OmniRow] {
        let q = input.query.trimmingCharacters(in: .whitespacesAndNewlines)
        let used = lastUsed(input.tabs)
        let tabs = input.tabs.filter { !$0.isActive }
        func fresh(_ t: CommandCandidate) -> Double { freshness(t, lastUsed: used[t.id] ?? 0, now: input.now) }
        if q.isEmpty {
            let recent = tabs.filter { $0.mruRank != nil }
                .sorted { a, b in
                    let ah = !(a.otherSpace || a.spaceName != nil), bh = !(b.otherSpace || b.spaceName != nil)
                    return ah != bh ? ah : a.mruRank! < b.mruRank!
                }
            // The sites asked for most come first (a tab already on one stands in for it).
            var lead: [OmniRow] = [], used = Set<UUID>()
            if let snap = input.intent, !snap.isEmpty {
                var seen = Set(input.tabs.filter(\.isActive).compactMap { $0.url.map(pageKey) })
                for d in snap.destinations(limit: maxDestinationsEmpty * 3) where lead.count < maxDestinationsEmpty {
                    let k = pageKey(d.url)
                    guard seen.insert(k).inserted else { continue }
                    if let t = tabs.first(where: { $0.url.map(pageKey) == k }) { lead.append(.item(t)); used.insert(t.id) }
                    else if let h = input.history.first(where: { $0.url.map(pageKey) == k }) { lead.append(.item(h)) }
                    else { lead.append(.item(OmniScoring.learnedCandidate(url: d.url))) }
                }
            }
            return lead + recent.filter { !used.contains($0.id) }.prefix(maxRecentTabsEmpty).map(OmniRow.item)
                + input.commands.prefix(maxCommandsEmpty).map(OmniRow.item)
        }
        let lc = q.lowercased()
        let pq = Query(lc)
        let isURL = looksLikeURL(q)
        let asks = input.canAsk && !isURL && isQuestion(q)

        let freshTabs = tabs.filter { fresh($0) > 0 }
        let freshIds = Set(freshTabs.map(\.id))
        // A page a fresh tab already shows is reached through the tab.
        let freshPages = Set(freshTabs.compactMap { $0.url.map(CommandCandidate.pageKey) })
        let history = input.history.filter { !freshPages.contains(OmniRanking.pageKey($0.url ?? "")) }

        // Matches, best first.
        let freshHits = freshTabs.compactMap { t -> (CommandCandidate, Double)? in
            let s = strength(pq, title: t.title, url: t.url)
            guard s > 0 else { return nil }
            return (t, Double(s * 100) + fresh(t) * 60)
        }.sorted { $0.1 > $1.1 }.map(\.0)
        // Pages and the tabs that aren't fresh, in one list: such a tab counts as one strength below a page.
        var scoredPages: [OmniScoring.Scored] = []
        var ctx: OmniScoring.Context?
        let rankedPages: [CommandCandidate]
        if let snap = input.intent {
            let c = OmniScoring.Context(query: q, snapshot: snap, candidates: history.map { ($0.url ?? "", $0.title) })
            ctx = c
            scoredPages = scorePages(c, history: history, freshPages: freshPages, now: input.now)
            var all = scoredPages
            for t in tabs where !freshIds.contains(t.id) {
                let s = strength(pq, title: t.title, url: t.url)
                guard s > 0 else { continue }
                let recency = t.mruRank.map { $0 < recentTabWindow ? Double(recentTabWindow - $0) / Double(recentTabWindow) : 0 } ?? 0
                if let sc = OmniScoring.score(t, strength: s - 1, general: recency, in: c, allowUnmatched: true) { all.append(sc) }
            }
            all.sort(by: OmniScoring.order)
            if c.singleWord, lc.count <= 3 { all = OmniScoring.diversified(all, slots: maxHistory + maxStaleTabs, perHost: 2) }
            rankedPages = all.map(\.candidate)
        } else {
            let pageHits = history.compactMap { h -> (CommandCandidate, Int)? in
                let s = strength(pq, title: h.title, url: h.url)
                guard s > 0 else { return nil }
                return (h, s * 100 + frecency(h, now: input.now))
            } + tabs.filter { !freshIds.contains($0.id) }.compactMap { t -> (CommandCandidate, Int)? in
                let s = strength(pq, title: t.title, url: t.url)
                guard s > 0 else { return nil }
                let recency = t.mruRank.map { $0 < recentTabWindow ? (recentTabWindow - $0) * 2 : 0 } ?? 0
                return (t, (s - 1) * 100 + recency)
            }
            rankedPages = pageHits.sorted { $0.1 > $1.1 }.map(\.0)
        }
        // A command matches by its name or one of its keywords, best first.
        let commandHits = input.commands
            .map { c in (c, ([c.title] + c.keywords).map { strength(pq, title: $0, url: nil) }.max() ?? 0) }
            .filter { $0.1 >= 2 }
            .sorted { $0.1 > $1.1 }
            .map(\.0)

        // The top hit.
        var top: OmniRow
        var keys = Set<String>()
        if isURL {
            top = .go(q)
        } else if asks {
            top = .ask(q)
        } else if let site = (ctx.flatMap { intentHit(lc, $0, scored: scoredPages, freshTabs: freshTabs, freshness: fresh,
                                                      incumbentHost: input.incumbentHost, now: input.now) })
                    ?? siteHit(lc, tabs: freshTabs, freshness: fresh, history: history, now: input.now) {
            top = .item(site)
        } else if q.count >= 3, let t = freshTabs.filter({ $0.title.lowercased().hasPrefix(lc) })
                    .max(by: { (fresh($0), -($0.mruRank ?? .max)) < (fresh($1), -($1.mruRank ?? .max)) }) {
            top = .item(t)
        } else if q.count >= 3, let c = commandHits.first {
            top = .item(c)
        } else {
            top = .search(q, suggested: false)
        }
        keys.insert(top.key)
        // Equivalent addresses (http/https, "www.", a trailing slash) are one page: the best placed one is listed.
        var seenPages = Set<String>()
        if case .item(let c) = top, c.kind == .history, let u = c.url { seenPages.insert(pageKey(u)) }

        var rows: [OmniRow] = [top]
        @discardableResult func add(_ r: OmniRow) -> Bool { if keys.insert(r.key).inserted { rows.append(r); return true }; return false }
        if isURL { add(.peek(q)) }
        // As in Arc: the typed search is always right under the top hit, so "search for exactly this" is one ↓ away.
        add(.search(q, suggested: false))
        var n = 0
        for t in freshHits where n < maxTabs { if add(.item(t)) { n += 1 } }
        func pages() {
            var n = 0, stale = 0
            for p in rankedPages where n < maxHistory + maxStaleTabs {
                if p.kind == .tab {
                    guard stale < maxStaleTabs else { continue }
                    if add(.item(p)) { stale += 1; n += 1 }
                } else {
                    guard n - stale < maxHistory else { continue }
                    if p.kind == .history, let u = p.url, seenPages.contains(pageKey(u)) { continue }
                    if add(.item(p)) { n += 1; if p.kind == .history, let u = p.url { seenPages.insert(pageKey(u)) } }
                }
            }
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
        if multiWord { suggestions(); pages() } else { pages(); suggestions() }
        // A single word is rarely a question: an Ask row under it is noise.
        if input.canAsk, !isURL, multiWord { add(.ask(q)) }
        for c in commandHits.prefix(maxCommands) { add(.item(c)) }
        for f in input.files.prefix(maxFiles) { add(.item(f)) }
        return rows
    }

    /// Every page the query could mean, scored: the history pages, a home page for each site known only from deeper
    /// pages or from what was typed, and the destinations the query has been learned to mean. Best first, one per page.
    static func scorePages(_ ctx: OmniScoring.Context, history: [CommandCandidate], freshPages: Set<String>,
                           now: Double) -> [OmniScoring.Scored] {
        var out: [OmniScoring.Scored] = []
        var have = Set<String>()
        var hostGeneral: [String: Double] = [:], hostVisits: [String: Int] = [:], hostLast: [String: Double] = [:]
        for h in history {
            guard let u = h.url else { continue }
            let host = host(u), g = Double(frecency(h, now: now)) / 100
            have.insert(pageKey(u))
            guard !host.isEmpty else { continue }
            hostGeneral[host] = max(hostGeneral[host] ?? 0, g)
            hostVisits[host, default: 0] += h.visits
            hostLast[host] = max(hostLast[host] ?? 0, h.lastVisit)
            if let sc = OmniScoring.score(h, strength: strength(ctx.pq, title: h.title, url: u), general: g, in: ctx) { out.append(sc) }
        }
        // A site's home page, when only its deeper pages (or only the typing) are known.
        for host in Set(hostGeneral.keys).union(ctx.snapshot.domain.keys).sorted() where !host.isEmpty {
            let root = "https://\(host)/", k = pageKey(root)
            guard !have.contains(k), !freshPages.contains(k) else { continue }
            let c = OmniScoring.rootCandidate(host: host, lastVisit: hostLast[host] ?? 0, visits: hostVisits[host] ?? 1)
            let st = strength(ctx.pq, title: host, url: root)
            if let sc = OmniScoring.score(c, strength: st, general: (hostGeneral[host] ?? 0) * 0.8, in: ctx) {
                out.append(sc); have.insert(k)
            }
        }
        // What the text has been learned to mean, even when nothing about it matches the text.
        for (k, _) in ctx.association.sorted(by: { $0.key < $1.key }) where !have.contains(k) && !freshPages.contains(k) {
            guard let url = ctx.snapshot.address[k] else { continue }
            let c = OmniScoring.learnedCandidate(url: url)
            if let sc = OmniScoring.score(c, strength: strength(ctx.pq, title: c.title, url: url), general: 0, in: ctx) {
                out.append(sc); have.insert(k)
            }
        }
        out.sort(by: OmniScoring.order)
        var seen = Set<String>()
        return out.filter { seen.insert($0.key).inserted }
    }

    /// The top hit from the learned scores: a site the query names (one word that starts its host) or a destination
    /// the text has been learned to mean. A fresh tab on that site stands in for it (Switch to Tab). The previous top
    /// site keeps the lead against a near-equal rival.
    static func intentHit(_ lc: String, _ ctx: OmniScoring.Context, scored: [OmniScoring.Scored], freshTabs: [CommandCandidate],
                          freshness: (CommandCandidate) -> Double, incumbentHost: String?, now: Double) -> CommandCandidate? {
        let cfg = ctx.snapshot.config
        let siteQuery = ctx.singleWord && !lc.contains(".")
        let eligible = scored.filter { ($0.strength == 4 && siteQuery) || (ctx.association[$0.key] ?? 0) >= cfg.associationLead }
        guard var best = eligible.min(by: OmniScoring.order) else { return nil }
        if let inc = incumbentHost, best.host != inc,
           let cur = eligible.filter({ $0.host == inc }).min(by: OmniScoring.order), best.total - cur.total < cfg.incumbentMargin {
            best = cur
        }
        func site(_ t: CommandCandidate) -> Bool { !(t.url ?? "").hasPrefix("melon:") }
        let byFresh = { (a: CommandCandidate, b: CommandCandidate) in
            (freshness(a), -(a.mruRank ?? .max)) < (freshness(b), -(b.mruRank ?? .max)) }
        // A tab on the winning site is where to go.
        if let t = freshTabs.filter({ site($0) && host($0.url) == best.host }).max(by: byFresh) { return t }
        // A fresh tab on another site the query starts, about as good a match, used lately.
        if siteQuery, let t = freshTabs.filter({ site($0) && host($0.url).hasPrefix(lc) }).max(by: byFresh), freshness(t) >= 0.5,
           let sc = OmniScoring.score(t, strength: 4, general: 0, in: ctx), sc.total + 0.1 * freshness(t) >= best.total {
            return t
        }
        return best.candidate
    }

    /// The text the bar completes the query to, inline: the address of the top row, when that row is a page whose
    /// host (or host and path) the query starts. The same row Return runs, so completion, Return and the first
    /// result always agree. nil when there is nothing to complete (several words, a search, a query-string address).
    static func completion(for query: String, top: OmniRow?) -> String? {
        let typed = query.trimmingCharacters(in: .whitespaces)
        guard !typed.isEmpty, !typed.contains(where: { $0.isWhitespace }), case .item(let c)? = top,
              c.kind == .tab || c.kind == .history, let raw = c.url,
              let comps = URLComponents(string: raw), ["http", "https"].contains(comps.scheme ?? ""), let h0 = comps.host,
              (comps.query ?? "").isEmpty, comps.fragment == nil else { return nil }
        let h = h0.lowercased().hasPrefix("www.") ? String(h0.lowercased().dropFirst(4)) : h0.lowercased()
        var full = h + comps.path
        if full.hasSuffix("/") { full.removeLast() }
        let lc = typed.lowercased()
        guard full.count > lc.count, full.lowercased().hasPrefix(lc) else { return nil }
        // Keep what was typed as typed; the rest is the address's.
        return typed + full.dropFirst(typed.count)
    }

    private static func same(_ s: String) -> String { words(s.lowercased()).joined(separator: " ") }

    /// A known site whose host starts with the (one-word) query. A fresh tab on it (`tabs` are the fresh ones) wins when
    /// it shows the site history likes best, when it was used in the last few hours, or when history barely knows the
    /// other site; otherwise the history page of the best host (visits, then recency), its shortest URL (usually the
    /// home page).
    static func siteHit(_ lc: String, tabs: [CommandCandidate], freshness: (CommandCandidate) -> Double,
                        history: [CommandCandidate], now: Double) -> CommandCandidate? {
        guard !lc.contains(where: { $0.isWhitespace }), !lc.contains(".") else { return nil }
        // Sites only: a tool tab's melon://terminal/… isn't a site the word "terminal" names.
        let tab = tabs.filter { !($0.url ?? "").hasPrefix("melon:") && host($0.url).hasPrefix(lc) }
            .max { (freshness($0), -($0.mruRank ?? .max)) < (freshness($1), -($1.mruRank ?? .max)) }
        let pages = history.filter { host($0.url).hasPrefix(lc) }
        var byHost: [String: [CommandCandidate]] = [:]
        for p in pages { byHost[host(p.url), default: []].append(p) }
        func score(_ ps: [CommandCandidate]) -> Int { ps.map { frecency($0, now: now) }.reduce(0, +) }
        let best = byHost.max { a, b in
            let fa = score(a.value), fb = score(b.value)
            return fa != fb ? fa < fb : a.key.count > b.key.count   // tie → the shorter host
        }
        if let tab {
            let f = freshness(tab)
            if best == nil || best!.key == host(tab.url) || f >= 0.5 || f * 100 >= Double(min(100, score(best!.value))) {
                return tab
            }
        }
        guard let best else { return nil }
        return best.value.min { ($0.url ?? "").count < ($1.url ?? "").count }
    }

    /// How well a query matches: 4 host starts with it · 3 title starts with it · 2 every query word starts a word of the
    /// title or address · 1 found anywhere (three letters or more) · 0 no match.
    static func strength(_ lc: String, title: String, url: String?) -> Int {
        strength(Query(lc), title: title, url: url)
    }

    /// The query's own pieces, worked out once per ranking instead of once per tab or page.
    struct Query {
        let lc: String
        let words: [Substring]
        let squeezed: String
        let long: Bool       // three characters or more
        let squeezedLong: Bool
        init(_ lc: String) {
            self.lc = lc
            words = lc.split(whereSeparator: { $0.isWhitespace })
            squeezed = lc.filter { !$0.isWhitespace }
            long = lc.count >= 3
            squeezedLong = squeezed.count >= 3 && squeezed != lc
        }
    }

    static func strength(_ q: Query, title: String, url: String?) -> Int {
        let lc = q.lc
        let ti = Parsed.title(title)
        let ui = url.map(Parsed.url)
        let t = ti.lower
        let h = ui?.host ?? ""
        if !h.isEmpty, h.hasPrefix(lc) { return 4 }
        if t.hasPrefix(lc) { return 3 }
        // The address counts from its host on: "https" or "www" would otherwise match every "h" or "w".
        if !q.words.isEmpty, q.words.allSatisfy({ w in
            ti.words.contains { $0.hasPrefix(w) } || (ui?.words.contains { $0.hasPrefix(w) } ?? false)
        }) { return 2 }
        if q.long, t.contains(lc) || (ui?.lower.contains(lc) ?? false) { return 1 }
        // "swift ui" finds "SwiftUI".
        if q.squeezedLong, ti.squeezed.contains(q.squeezed) { return 1 }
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
        guard let url else { return "" }
        return Parsed.url(url).host
    }

    private static func path(_ url: String?) -> String {
        guard let url else { return "" }
        return Parsed.url(url).path
    }

    /// A page's address as one page (CommandCandidate.pageKey), remembered like the rest.
    static func pageKey(_ url: String) -> String { Parsed.url(url).pageKey }

    /// Per-string work the ranking repeats on every keystroke for every tab and history page (parsing addresses,
    /// lowercasing and splitting titles), done once per string and remembered. A query re-ranks everything several
    /// times a keystroke, so without this a long query made typing lag. Bounded: cleared past `limit` entries.
    enum Parsed {
        struct URLInfo { let host: String; let path: String; let lower: String; let words: [String]; let pageKey: String }
        struct TitleInfo { let lower: String; let squeezed: String; let words: [String] }
        private static let lock = NSLock()
        nonisolated(unsafe) private static var urls: [String: URLInfo] = [:]
        nonisolated(unsafe) private static var titles: [String: TitleInfo] = [:]
        private static let limit = 20_000

        static func url(_ raw: String) -> URLInfo {
            lock.lock(); defer { lock.unlock() }
            if let hit = urls[raw] { return hit }
            let c = URLComponents(string: raw)
            let h0 = c?.host?.lowercased() ?? ""
            let host = h0.hasPrefix("www.") ? String(h0.dropFirst(4)) : h0
            let path = c?.path.lowercased() ?? ""
            let info = URLInfo(host: host, path: path, lower: raw.lowercased(),
                               words: OmniRanking.words(host) + OmniRanking.words(path), pageKey: CommandCandidate.pageKey(raw))
            if urls.count >= limit { urls.removeAll(keepingCapacity: true) }
            urls[raw] = info
            return info
        }

        static func title(_ raw: String) -> TitleInfo {
            lock.lock(); defer { lock.unlock() }
            if let hit = titles[raw] { return hit }
            let lower = raw.lowercased()
            let info = TitleInfo(lower: lower, squeezed: lower.filter { !$0.isWhitespace }, words: OmniRanking.words(lower))
            if titles.count >= limit { titles.removeAll(keepingCapacity: true) }
            titles[raw] = info
            return info
        }
    }

    fileprivate static func words(_ s: String) -> [String] {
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
