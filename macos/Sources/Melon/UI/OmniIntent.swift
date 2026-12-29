import Foundation

/// How a navigation was started, as far as the omnibar's learning is concerned. Only the first three are strong
/// signals of intent; an ordinary link click is a weak one; everything else (redirects, reloads, back/forward,
/// session restore) is never counted.
enum IntentSource: String, Codable {
    /// An address typed (or pasted) and sent with Return.
    case typed
    /// A completion the bar showed inline (or the top result it completed to) was accepted.
    case autocomplete
    /// A result row was chosen (Return on a highlighted row, or a click).
    case selection
    /// A link clicked in a page.
    case link

    var isStrong: Bool { self != .link }
}

/// One counted navigation. The omnibar's own record, kept apart from browsing history: it says where the user
/// ASKED to go, not just where they have been.
struct IntentEvent: Codable, Equatable {
    /// What was typed in the bar (empty for link clicks).
    var input: String
    var url: String
    var host: String
    var time: Double
    /// The Space the navigation happened in.
    var space: String?
    var source: IntentSource
    /// The web profile it happened in (older events have none: their Space's profile stands in).
    var profile: String?

    /// Whether `of` may learn from it: its own, and what belongs to no profile. nil learns from everything.
    func belongs(to of: String?, spaceProfile: (String) -> String) -> Bool {
        guard let of, let mine = profile ?? space.map(spaceProfile) else { return true }
        return mine == of
    }
}

/// Every coefficient of the ranking, in one place (the spec asks for them to stay configurable internally).
struct OmniIntentConfig: Equatable {
    // The five ranking signals. `normalizedWeights` divides by their sum, so any proportions work.
    var textWeight = 0.30
    var intentWeight = 0.30
    var associationWeight = 0.25
    var rootWeight = 0.10
    var generalWeight = 0.05
    /// Exponential decay: a navigation counts half as much after this long.
    var halfLifeDays = 30.0
    /// How much one navigation of each kind adds (before decay).
    var typedWeight = 1.0
    var autocompleteWeight = 1.0
    var selectionWeight = 1.0
    var linkWeight = 0.1
    /// Link clicks together can add at most this much to a site's or a page's count, however many there are: a site
    /// read all day through links never outweighs one the user typed a few times.
    var weakCap = 1.5
    /// Navigations in another Space count this much (the Space you're in leads).
    var otherSpaceFactor = 0.5
    /// The decayed count at which the logarithmic normalisation reaches 1 (more adds nothing).
    var saturation = 8.0
    /// How much a learned abbreviation counts when the query only STARTS the learned input ("g" of "gh").
    var partialAssociation = 0.6
    /// How much of a site's score a deep page of it borrows (the home page borrows all of it).
    var deepPageDomainShare = 0.55
    /// A rival must beat the current top result by this much (of the 0…1 total) to replace it while typing.
    var incumbentMargin = 0.04
    /// A learned destination needs at least this much association to lead on its own (no text match).
    var associationLead = 0.2
    /// Storage limits.
    var retentionDays = 365.0
    var maxEvents = 4000

    static let standard = OmniIntentConfig()

    var normalizedWeights: (text: Double, intent: Double, assoc: Double, root: Double, general: Double) {
        let sum = max(1e-9, textWeight + intentWeight + associationWeight + rootWeight + generalWeight)
        return (textWeight / sum, intentWeight / sum, associationWeight / sum, rootWeight / sum, generalWeight / sum)
    }

    func weight(_ s: IntentSource) -> Double {
        switch s {
        case .typed: return typedWeight
        case .autocomplete: return autocompleteWeight
        case .selection: return selectionWeight
        case .link: return linkWeight
        }
    }

    /// 0…1: logarithmic, so a hundred visits is not a hundred times a few.
    func normalize(_ raw: Double) -> Double {
        raw <= 0 ? 0 : min(1, log1p(raw) / log1p(saturation))
    }
}

/// What the omnibar has learned, at one moment: decayed scores for sites, pages and query→page associations.
/// Built once when the bar opens and not changed while the user types, so results stay put under the cursor;
/// choosing a result updates the store at once and the next bar opens on the new numbers.
struct OmniIntentSnapshot {
    let config: OmniIntentConfig
    let now: Double
    let space: String?

    /// Decayed counts by host (every kind of navigation, links weighted low).
    private(set) var domain: [String: Double] = [:]
    /// The same, by page (OmniRanking.pageKey).
    private(set) var page: [String: Double] = [:]
    /// Only the strong signals (typed, accepted completion, chosen result), for the empty-bar destinations.
    private(set) var domainStrong: [String: Double] = [:]
    private(set) var pageStrong: [String: Double] = [:]
    /// Normalised input → page → decayed count, for the strong signals.
    private(set) var association: [String: [String: Double]] = [:]
    /// A page's latest full address.
    private(set) var address: [String: String] = [:]
    private(set) var latest: [String: Double] = [:]
    private var domainWeak: [String: Double] = [:]
    private var pageWeak: [String: Double] = [:]

    var isEmpty: Bool { page.isEmpty }

    static let empty = OmniIntentSnapshot(events: [], space: nil, now: 0)

    init(events: [IntentEvent], space: String?, now: Double, config: OmniIntentConfig = .standard) {
        self.config = config; self.now = now; self.space = space
        let halfLife = config.halfLifeDays * 86_400
        for e in events {
            let age = max(0, now - e.time)
            var w = config.weight(e.source) * exp2(-age / halfLife)
            if let s = space, let es = e.space, es != s { w *= config.otherSpaceFactor }
            guard w > 1e-6 else { continue }
            let key = OmniRanking.pageKey(e.url)
            if latest[key].map({ e.time >= $0 }) ?? true { latest[key] = e.time; address[key] = e.url }
            guard e.source.isStrong else {
                domainWeak[e.host, default: 0] += w
                pageWeak[key, default: 0] += w
                continue
            }
            domainStrong[e.host, default: 0] += w
            pageStrong[key, default: 0] += w
            let input = Self.normalizeInput(e.input)
            // A typed address is its own text match; only words that stand for somewhere are an association.
            if !input.isEmpty, !OmniRanking.looksLikeURL(input) {
                association[input, default: [:]][key, default: 0] += w
            }
        }
        // Strong navigations count in full; link clicks add up to `weakCap`.
        for h in Set(domainStrong.keys).union(domainWeak.keys) {
            domain[h] = (domainStrong[h] ?? 0) + min(config.weakCap, domainWeak[h] ?? 0)
        }
        for k in Set(pageStrong.keys).union(pageWeak.keys) {
            page[k] = (pageStrong[k] ?? 0) + min(config.weakCap, pageWeak[k] ?? 0)
        }
    }

    static func normalizeInput(_ s: String) -> String {
        s.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    func domainScore(_ host: String) -> Double { config.normalize(domain[host] ?? 0) }
    func pageScore(_ key: String) -> Double { config.normalize(page[key] ?? 0) }

    /// What the typed text has been learned to mean: page → 0…1. The exact input counts fully; a learned input the
    /// query is the start of ("g" of "gh") counts `partialAssociation`.
    func associations(for query: String) -> [String: Double] {
        let q = Self.normalizeInput(query)
        guard !q.isEmpty, !association.isEmpty else { return [:] }
        var raw: [String: Double] = [:]
        for (input, pages) in association {
            let factor: Double
            if input == q { factor = 1 }
            else if q.count >= 2, input.hasPrefix(q) { factor = config.partialAssociation }
            else { continue }
            for (k, v) in pages { raw[k, default: 0] += v * factor }
        }
        return raw.mapValues { config.normalize($0) }
    }

    /// The sites asked for most, best first, each with the page of it asked for most (empty bar).
    func destinations(limit: Int) -> [(url: String, score: Double)] {
        var bestPage: [String: (key: String, score: Double)] = [:]
        for (key, s) in pageStrong {
            let h = OmniRanking.host(address[key])
            guard !h.isEmpty else { continue }
            if s > (bestPage[h]?.score ?? 0) || (s == bestPage[h]?.score && key < (bestPage[h]?.key ?? "")) { bestPage[h] = (key, s) }
        }
        return domainStrong
            .compactMap { (h, s) -> (String, Double)? in
                guard let p = bestPage[h], let url = address[p.key] else { return nil }
                return (url, config.normalize(s))
            }
            .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0 < $1.0 }
            .prefix(limit).map { (url: $0.0, score: $0.1) }
    }
}

/// The ranking function. Pure: the same snapshot and candidates always give the same order.
enum OmniScoring {
    /// The five signals of one candidate, each 0…1.
    struct Signals: Equatable {
        var text = 0.0, intent = 0.0, association = 0.0, root = 0.0, general = 0.0
        func total(_ w: OmniIntentConfig) -> Double {
            let n = w.normalizedWeights
            return n.text * text + n.intent * intent + n.assoc * association + n.root * root + n.general * general
        }
    }

    struct Scored {
        var candidate: CommandCandidate
        var url: String
        var key: String
        var host: String
        var isRoot: Bool
        var strength: Int
        var signals: Signals
        var total: Double
    }

    /// Everything about the query that doesn't depend on the candidate, worked out once.
    struct Context {
        let query: String
        let pq: OmniRanking.Query
        let snapshot: OmniIntentSnapshot
        let association: [String: Double]
        /// 0…1: how far the home-page preference is cut because the text names something more specific.
        let specificity: Double
        let singleWord: Bool

        init(query: String, snapshot: OmniIntentSnapshot, candidates: [(url: String, title: String)]) {
            self.query = query
            let lc = query.lowercased()
            pq = OmniRanking.Query(lc)
            self.snapshot = snapshot
            association = snapshot.associations(for: query)
            singleWord = !lc.contains(where: { $0.isWhitespace })
            // A learned destination that is a page inside a site (not its home page) disables the home-page preference
            // outright; a page whose title or path starts the query (and whose host doesn't) only reduces it.
            var cut = 0.0
            for (k, v) in association where v >= 0.25 && !OmniScoring.isRoot(snapshot.address[k] ?? k) { cut = 1 }
            if cut < 1, singleWord, lc.count >= 3 {
                for c in candidates where !OmniScoring.isRoot(c.url) && !OmniRanking.host(c.url).hasPrefix(lc) {
                    let ti = OmniRanking.Parsed.title(c.title), ui = OmniRanking.Parsed.url(c.url)
                    if ti.lower.hasPrefix(lc) || ui.path.split(separator: "/").contains(where: { $0.hasPrefix(lc) }) { cut = 0.6; break }
                }
            }
            specificity = cut
        }
    }

    /// A site's home page: no path (or "/"), no query.
    static func isRoot(_ url: String) -> Bool {
        guard let c = URLComponents(string: url), c.host != nil else { return false }
        return (c.path.isEmpty || c.path == "/") && (c.query ?? "").isEmpty
    }

    static func score(_ c: CommandCandidate, strength: Int, general: Double, in ctx: Context, allowUnmatched: Bool = false) -> Scored? {
        guard let url = c.url else { return nil }
        let key = OmniRanking.pageKey(url)
        let host = OmniRanking.host(url)
        let assoc = ctx.association[key] ?? 0
        guard strength > 0 || assoc > 0 || allowUnmatched else { return nil }
        let root = isRoot(url)
        let snap = ctx.snapshot
        let cfg = snap.config
        var s = Signals()
        s.text = Double(strength) / 4
        let urlN = snap.pageScore(key), domN = snap.domainScore(host)
        s.intent = root ? max(urlN, domN) : max(urlN, cfg.deepPageDomainShare * domN)
        s.association = assoc
        // The home page of the site the query names: the strongest hint that "gith" means github.com, not a page of it.
        if root, strength == 4 { s.root = 1 - ctx.specificity }
        s.general = min(1, max(0, general))
        return Scored(candidate: c, url: url, key: key, host: host, isRoot: root, strength: strength, signals: s, total: s.total(cfg))
    }

    /// Best first; equal scores fall to the shorter address, then the address itself (Dictionary order is random).
    static func order(_ a: Scored, _ b: Scored) -> Bool {
        if abs(a.total - b.total) > 1e-9 { return a.total > b.total }
        if a.url.count != b.url.count { return a.url.count < b.url.count }
        return a.url < b.url
    }

    /// A home-page candidate for a site with no stored home page (a site known only from its deep pages, or only
    /// from what was typed).
    static func rootCandidate(host: String, lastVisit: Double, visits: Int) -> CommandCandidate {
        var c = CommandCandidate(icon: "globe", title: host, subtitle: "", kind: .history, url: "https://\(host)/", run: {})
        c.visits = visits; c.lastVisit = lastVisit; c.synthetic = true
        return c
    }

    /// A learned destination missing from history (it was cleared, or the page was never stored).
    static func learnedCandidate(url: String) -> CommandCandidate {
        let h = OmniRanking.host(url)
        var c = CommandCandidate(icon: "globe", title: isRoot(url) ? h : h + OmniRanking.Parsed.url(url).path, subtitle: "",
                                 kind: .history, url: url, run: {})
        c.synthetic = true
        return c
    }

    /// Order `scored` so that, for a broad query, no site takes more than `perHost` of the first `slots` places; the
    /// rest follow in order.
    static func diversified(_ scored: [Scored], slots: Int, perHost: Int) -> [Scored] {
        guard scored.count > slots else { return scored }
        var count: [String: Int] = [:]
        var first: [Scored] = [], rest: [Scored] = []
        for s in scored {
            if first.count < slots, count[s.host, default: 0] < perHost { first.append(s); count[s.host, default: 0] += 1 }
            else { rest.append(s) }
        }
        return first + rest
    }
}

/// Decides which navigations of a tab count as intent, as the shell sees them (the engine reports no transition
/// type). Per tab: a navigation the user started in the bar is `typed` (the caller records those at selection
/// time), and one that follows a link is a `link`; reloads, back/forward, session restore, redirects and the first
/// load of a tab are nothing.
struct NavigationClassifier {
    private struct Tab {
        var url: String = ""
        var loading = false
        /// Pages shown by this tab recently, newest last: coming back to one is back/forward/reload, not a link.
        var visited: [String] = []
        /// A load started by the shell itself (address bar, restore, wake, reload): the next URL it reports isn't a link.
        var shellStarted = false
        /// The page a link led to, held until it has loaded (a redirect before then voids it).
        var pending: String?
    }
    private var tabs: [UUID: Tab] = [:]
    static let history = 24

    /// The shell loads a page itself (address bar, restore, reload, wake).
    mutating func shellNavigation(_ id: UUID) { tabs[id, default: Tab()].shellStarted = true }
    mutating func closed(_ id: UUID) { tabs[id] = nil }

    /// Feed every state report; returns the address of a link click once it has finished loading.
    mutating func report(_ id: UUID, url: String, loading: Bool) -> String? {
        var t = tabs[id] ?? Tab()
        defer { tabs[id] = t }
        let key = OmniRanking.pageKey(url)
        let changed = !url.isEmpty && key != OmniRanking.pageKey(t.url)
        var out: String?
        if changed {
            if t.shellStarted {
                t.shellStarted = false; t.pending = nil
            } else if t.url.isEmpty || url.hasPrefix("melon:") || !(url.hasPrefix("http://") || url.hasPrefix("https://")) {
                t.pending = nil                       // the first page of a tab, or an internal page
            } else if t.pending != nil && t.loading {
                t.pending = nil                       // another address before the first finished: a redirect
            } else if t.visited.contains(key) {
                t.pending = nil                       // back / forward to a page this tab already showed
            } else {
                t.pending = url
            }
            t.visited.append(key)
            if t.visited.count > Self.history { t.visited.removeFirst(t.visited.count - Self.history) }
            t.url = url
        }
        if !loading, t.loading || changed, let p = t.pending, OmniRanking.pageKey(p) == key {
            out = url; t.pending = nil
        }
        // A load the shell started that ended where it began (a reload, the same address again) used up its flag.
        if !changed, t.shellStarted, t.loading, !loading { t.shellStarted = false }
        t.loading = loading
        return out
    }
}
