import XCTest
@testable import Melon

/// The intent-first ranking: where the user ASKS to go, not just where they have been. Every case is deterministic
/// (a fixed clock, no randomness), so a failure is a real change in the ranking.
final class OmniIntentTests: XCTestCase {
    let now = 1_800_000_000.0
    let day = 86_400.0

    func page(_ title: String, _ url: String, visits: Int = 1, daysAgo: Double = 1) -> CommandCandidate {
        CommandCandidate(icon: "", title: title, subtitle: url, kind: .history, url: url, visits: visits,
                         lastVisit: now - daysAgo * day, run: {})
    }
    func tab(_ title: String, _ url: String, mru: Int = 1, hoursAgo: Double = 0.2) -> CommandCandidate {
        CommandCandidate(icon: "", title: title, subtitle: "", kind: .tab, url: url, mruRank: mru, isActive: false,
                         lastActive: now - hoursAgo * 3600, run: {})
    }
    func ev(_ input: String, _ url: String, daysAgo: Double = 1, _ source: IntentSource = .typed, space: String? = nil) -> IntentEvent {
        IntentEvent(input: input, url: url, host: OmniRanking.host(url), time: now - daysAgo * day, space: space, source: source)
    }
    func repeated(_ n: Int, _ e: IntentEvent) -> [IntentEvent] { Array(repeating: e, count: n) }
    func snap(_ events: [IntentEvent], space: String? = nil) -> OmniIntentSnapshot {
        OmniIntentSnapshot(events: events, space: space, now: now)
    }
    func rank(_ q: String, history: [CommandCandidate], tabs: [CommandCandidate] = [], events: [IntentEvent] = [],
              space: String? = nil, incumbent: String? = nil) -> [OmniRow] {
        OmniRanking.rank(.init(query: q, tabs: tabs, history: history, now: now, intent: snap(events, space: space),
                               incumbentHost: incumbent))
    }
    func url(_ r: OmniRow?) -> String? {
        if case .item(let c)? = r { return c.url }
        if case .go(let s)? = r { return s }
        return nil
    }

    // MARK: - Decay and normalisation

    func testHalfLifeIs30DaysAndAFreshNavigationCountsFully() {
        let s = snap([ev("a", "https://a.com/", daysAgo: 30)])
        XCTAssertEqual(s.domain["a.com"] ?? 0, 0.5, accuracy: 1e-9)
        let fresh = snap([ev("a", "https://a.com/", daysAgo: 0)])
        XCTAssertEqual(fresh.domain["a.com"] ?? 0, 1, accuracy: 1e-9)
        let old = snap([ev("a", "https://a.com/", daysAgo: 60)])
        XCTAssertEqual(old.domain["a.com"] ?? 0, 0.25, accuracy: 1e-9)
    }

    func testFrequencyIsLogarithmicAndSaturates() {
        let cfg = OmniIntentConfig.standard
        let a = cfg.normalize(2), b = cfg.normalize(4), c = cfg.normalize(400)
        XCTAssertLessThan(a, b)
        XCTAssertLessThan(b - a, a - cfg.normalize(0))      // diminishing returns
        XCTAssertEqual(c, 1)                                 // never runs away
        XCTAssertEqual(cfg.normalize(0), 0)
    }

    func testWeightsAreNormalisedAndConfigurable() {
        let w = OmniIntentConfig.standard.normalizedWeights
        XCTAssertEqual(w.text, 0.30, accuracy: 1e-9); XCTAssertEqual(w.intent, 0.30, accuracy: 1e-9)
        XCTAssertEqual(w.assoc, 0.25, accuracy: 1e-9); XCTAssertEqual(w.root, 0.10, accuracy: 1e-9)
        XCTAssertEqual(w.general, 0.05, accuracy: 1e-9)
        var cfg = OmniIntentConfig.standard
        cfg.textWeight = 3; cfg.intentWeight = 3; cfg.associationWeight = 2.5; cfg.rootWeight = 1; cfg.generalWeight = 0.5
        XCTAssertEqual(cfg.normalizedWeights.text, 0.30, accuracy: 1e-9)
    }

    func testLinkClicksCarryFarLessWeightAndAreCapped() {
        let typed = snap([ev("x", "https://x.com/", daysAgo: 0)])
        let link = snap([ev("", "https://y.com/", daysAgo: 0, .link)])
        XCTAssertGreaterThan(typed.domain["x.com"]!, link.domain["y.com"]! * 5)
        // A thousand clicks never outweigh a few deliberate visits.
        let many = snap(repeated(1000, ev("", "https://y.com/", daysAgo: 0, .link)))
        let few = snap(repeated(4, ev("x", "https://x.com/", daysAgo: 0)))
        XCTAssertLessThan(many.domainScore("y.com"), few.domainScore("x.com"))
    }

    // MARK: - Browsed often vs asked for

    func testFrequentlyBrowsedButRarelyRequestedPageLosesToTheOneAskedFor() {
        let h = [page("Reddit", "https://reddit.com/", visits: 80, daysAgo: 0),
                 page("Readwise", "https://readwise.io/", visits: 2, daysAgo: 6)]
        let browsing = repeated(300, ev("", "https://reddit.com/r/swift", daysAgo: 2, .link))
        let asked = repeated(6, ev("re", "https://readwise.io/", daysAgo: 3, .typed))
        // Without what was asked for, the page browsed all day leads.
        XCTAssertEqual(url(rank("re", history: h, events: browsing).first), "https://reddit.com/")
        XCTAssertEqual(url(rank("re", history: h, events: browsing + asked).first), "https://readwise.io/")
    }

    // MARK: - Root domains vs deep links

    func testDomainHomepageBeatsAMoreVisitedDeepPageWhenTheQueryNamesTheDomain() {
        let h = [page("anthropics/claude-code Pull Request", "https://github.com/anthropics/claude-code/pull/12", visits: 60, daysAgo: 0),
                 page("GitHub", "https://github.com/", visits: 3, daysAgo: 5)]
        XCTAssertEqual(url(rank("gith", history: h).first), "https://github.com/")
        // With the deep page also followed from links, still the home page.
        let links = repeated(40, ev("", "https://github.com/anthropics/claude-code/pull/12", daysAgo: 0, .link))
        XCTAssertEqual(url(rank("github", history: h, events: links).first), "https://github.com/")
    }

    func testAKnownSiteWithoutAStoredHomePageStillOffersItsHomePage() {
        let h = [page("Docs", "https://stripe.com/docs/api", visits: 9, daysAgo: 1)]
        XCTAssertEqual(url(rank("stri", history: h).first), "https://stripe.com/")
    }

    func testALearnedDeepDestinationDisablesTheHomepagePreference() {
        let h = [page("Notion", "https://notion.so/", visits: 12, daysAgo: 1),
                 page("Team wiki", "https://notion.so/team-wiki", visits: 4, daysAgo: 2)]
        XCTAssertEqual(url(rank("notion", history: h).first), "https://notion.so/")
        let learned = repeated(5, ev("notion", "https://notion.so/team-wiki", daysAgo: 2, .selection))
        XCTAssertEqual(url(rank("notion", history: h, events: learned).first), "https://notion.so/team-wiki")
    }

    func testAPageTitleOrPathMatchReducesTheHomepagePreference() {
        let h = [page("Docs | Stripe", "https://stripe.com/docs", visits: 5), page("Google Docs", "https://docs.google.com/", visits: 5)]
        let plain = OmniScoring.Context(query: "docs", snapshot: .empty, candidates: [])
        let withPage = OmniScoring.Context(query: "docs", snapshot: .empty, candidates: h.map { ($0.url!, $0.title) })
        XCTAssertEqual(plain.specificity, 0)
        XCTAssertGreaterThan(withPage.specificity, 0)
        // A learned page disables it outright.
        let learned = OmniScoring.Context(query: "notion", snapshot: snap(repeated(3, ev("notion", "https://notion.so/wiki", .selection))),
                                          candidates: [])
        XCTAssertEqual(learned.specificity, 1)
    }

    // MARK: - Learned abbreviations

    func testALearnedAbbreviationLeadsAndNothingElseDoes() {
        let h = [page("GitHub", "https://github.com/", visits: 4), page("Ghost", "https://ghost.org/", visits: 2)]
        let learned = repeated(4, ev("gh", "https://github.com/", daysAgo: 1, .typed))
        XCTAssertEqual(url(rank("gh", history: h, events: learned).first), "https://github.com/")
        // Not learned yet: "gh" is a search (or the prefix match), never github.
        XCTAssertNotEqual(url(rank("gh", history: h).first), "https://github.com/")
        // A different input is not the abbreviation.
        XCTAssertNotEqual(url(rank("hg", history: h, events: learned).first), "https://github.com/")
    }

    func testAnAbbreviationWorksEvenWhenHistoryWasCleared() {
        let learned = repeated(3, ev("bank", "https://mybank.com/login", daysAgo: 1, .selection))
        XCTAssertEqual(url(rank("bank", history: [], events: learned).first), "https://mybank.com/login")
    }

    func testAHabitThatChangedMovesTheAssociation() {
        let h = [page("Old News", "https://newsold.com/", visits: 30, daysAgo: 80), page("New News", "https://newsnew.com/", visits: 3, daysAgo: 1)]
        let old = repeated(20, ev("news", "https://newsold.com/", daysAgo: 90, .typed))
        let recent = repeated(5, ev("news", "https://newsnew.com/", daysAgo: 3, .typed))
        XCTAssertEqual(url(rank("news", history: h, events: old).first), "https://newsold.com/")
        XCTAssertEqual(url(rank("news", history: h, events: old + recent).first), "https://newsnew.com/")
    }

    // MARK: - Subdomains

    func testSubdomainHomepagesAreIndependentDestinations() {
        let h = [page("Google", "https://google.com/", visits: 20), page("Gmail", "https://mail.google.com/", visits: 20),
                 page("Google Docs", "https://docs.google.com/", visits: 20), page("Google Drive", "https://drive.google.com/", visits: 20)]
        XCTAssertEqual(url(rank("google", history: h).first), "https://google.com/")
        XCTAssertEqual(url(rank("mail", history: h).first), "https://mail.google.com/")
        XCTAssertEqual(url(rank("docs", history: h).first), "https://docs.google.com/")
        // What was learned about one subdomain doesn't promote it for another's name.
        let mailHabit = repeated(8, ev("", "https://mail.google.com/", daysAgo: 0, .typed))
        XCTAssertEqual(url(rank("google", history: h, events: mailHabit).first), "https://google.com/")
        XCTAssertEqual(url(rank("drive", history: h, events: mailHabit).first), "https://drive.google.com/")
    }

    // MARK: - Workspace context

    func testTheCurrentSpacesHabitsLead() {
        let h = [page("Work Docs", "https://docs.work.com/", visits: 3), page("Home Docs", "https://docs.home.net/", visits: 3)]
        let events = repeated(5, ev("docs", "https://docs.work.com/", daysAgo: 1, .typed, space: "work"))
            + repeated(5, ev("docs", "https://docs.home.net/", daysAgo: 1, .typed, space: "home"))
        XCTAssertEqual(url(rank("docs", history: h, events: events, space: "work").first), "https://docs.work.com/")
        XCTAssertEqual(url(rank("docs", history: h, events: events, space: "home").first), "https://docs.home.net/")
    }

    // MARK: - Empty query

    func testEmptyQueryLeadsWithTheMostIntentionallyRequestedDestinations() {
        let events = repeated(6, ev("", "https://linear.app/team", daysAgo: 1, .selection))
            + repeated(2, ev("", "https://figma.com/files", daysAgo: 1, .typed))
            + repeated(400, ev("", "https://news.ycombinator.com/item?id=1", daysAgo: 0, .link))
        let rows = rank("", history: [], events: events)
        XCTAssertEqual(rows.compactMap(url).prefix(2).map { $0 }, ["https://linear.app/team", "https://figma.com/files"])
        XCTAssertFalse(rows.compactMap(url).contains { $0.contains("ycombinator") }, "links alone are not requests")
    }

    func testEmptyQueryUsesAnOpenTabForADestinationAndSkipsTheActiveOne() {
        let events = repeated(5, ev("", "https://linear.app/team", daysAgo: 1, .selection))
        let open = tab("Linear", "https://linear.app/team")
        let rows = rank("", history: [], tabs: [open], events: events)
        guard case .item(let c)? = rows.first else { return XCTFail("no row") }
        XCTAssertEqual(c.kind, .tab)
        var active = open; active.isActive = true
        XCTAssertFalse(rank("", history: [], tabs: [active], events: events).compactMap(url).contains("https://linear.app/team"))
    }

    // MARK: - Diversity, duplicates, tabs, stability

    func testBroadQueriesAreDiversifiedAcrossSites() {
        var h = (1...5).map { page("Alpha \($0)", "https://alpha.com/p\($0)", visits: 20 - $0) }
        h += [page("Apple", "https://apple.com/store", visits: 2), page("Amazon", "https://amazon.com/deals", visits: 2),
              page("Arc", "https://arc.net/help", visits: 2)]
        let hosts = rank("a", history: h).compactMap { r -> String? in
            if case .item(let c) = r, c.kind == .history { return OmniRanking.host(c.url) }; return nil
        }
        XCTAssertLessThanOrEqual(hosts.filter { $0 == "alpha.com" }.count, 3)
        XCTAssertGreaterThanOrEqual(Set(hosts).count, 3)
    }

    func testEquivalentAddressesAreListedOnce() {
        let h = [page("GitHub", "https://github.com/", visits: 5), page("GitHub", "https://www.github.com", visits: 3),
                 page("GitHub", "https://github.com/#readme", visits: 1)]
        let rows = rank("github", history: h)
        XCTAssertEqual(rows.filter { if case .item(let c) = $0 { return c.kind == .history }; return false }.count, 1)
    }

    func testAnOpenTabOnTheWinningSiteIsSwitchedTo() {
        let h = [page("GitHub", "https://github.com/", visits: 5)]
        let t = tab("Pull requests", "https://github.com/pulls")
        guard case .item(let c)? = rank("gith", history: h, tabs: [t]).first else { return XCTFail("no row") }
        XCTAssertEqual(c.kind, .tab)
        // A learned abbreviation switches to the tab too.
        let learned = repeated(4, ev("gh", "https://github.com/", daysAgo: 1, .typed))
        guard case .item(let c2)? = rank("gh", history: h, tabs: [t], events: learned).first else { return XCTFail("no row") }
        XCTAssertEqual(c2.kind, .tab)
    }

    func testTheLeadingSiteHoldsAgainstANearEqualRival() {
        let h = [page("Beta One", "https://beta-one.com/", visits: 5, daysAgo: 3), page("Beta Two", "https://beta-two.com/", visits: 6, daysAgo: 3)]
        let alone = url(rank("bet", history: h).first)
        let other = alone == "https://beta-one.com/" ? "beta-two.com" : "beta-one.com"
        XCTAssertEqual(OmniRanking.host(url(rank("bet", history: h, incumbent: other).first)), other, "a near tie keeps the incumbent")
        // A clear winner still takes over.
        let events = repeated(8, ev("bet", "https://\(alone.map(OmniRanking.host) ?? "")/", daysAgo: 0, .typed))
        XCTAssertEqual(url(rank("bet", history: h, events: events, incumbent: other).first), alone)
    }

    func testRankingIsDeterministic() {
        let h = (0..<30).map { page("Site \($0)", "https://site\($0).com/", visits: 3, daysAgo: 2) }
        let first = rank("si", history: h).map(\.key)
        for _ in 0..<5 { XCTAssertEqual(rank("si", history: h).map(\.key), first) }
    }

    // MARK: - Inline completion

    func testCompletionIsTheFirstRowTheDefaultActionAndTheInlineText() {
        let h = [page("GitHub", "https://github.com/", visits: 5)]
        let rows = rank("gith", history: h)
        XCTAssertEqual(url(rows.first), "https://github.com/")
        XCTAssertEqual(OmniRanking.completion(for: "gith", top: rows.first), "github.com")
        // What was typed keeps its case.
        XCTAssertEqual(OmniRanking.completion(for: "GitH", top: rows.first), "GitHub.com")
        // A learned deep destination completes to its full path.
        let deep = [page("Team wiki", "https://notion.so/team-wiki", visits: 4)]
        let learned = repeated(4, ev("notion", "https://notion.so/team-wiki", daysAgo: 1, .selection))
        let r2 = rank("notion", history: deep, events: learned)
        XCTAssertEqual(OmniRanking.completion(for: "notion", top: r2.first), "notion.so/team-wiki")
    }

    func testNoCompletionWhenTheTopRowIsASearchOrTheTextIsNotAnAddressStart() {
        let h = [page("GitHub", "https://github.com/", visits: 5)]
        let search = rank("zzzz", history: h)
        XCTAssertNil(OmniRanking.completion(for: "zzzz", top: search.first))
        let learned = repeated(4, ev("gh", "https://github.com/", daysAgo: 1, .typed))
        XCTAssertNil(OmniRanking.completion(for: "gh", top: rank("gh", history: h, events: learned).first))
        XCTAssertNil(OmniRanking.completion(for: "git hub", top: rank("gith", history: h).first))
    }

    // MARK: - What counts as intent

    func testNavigationClassifier() {
        var c = NavigationClassifier()
        let id = UUID()
        // The first page of a tab, and anything the shell loaded itself, is nothing.
        XCTAssertNil(c.report(id, url: "https://a.com/", loading: true))
        XCTAssertNil(c.report(id, url: "https://a.com/", loading: false))
        c.shellNavigation(id)
        XCTAssertNil(c.report(id, url: "https://typed.com/", loading: true))
        XCTAssertNil(c.report(id, url: "https://typed.com/", loading: false))
        // A link followed counts once it has loaded.
        XCTAssertNil(c.report(id, url: "https://typed.com/next", loading: true))
        XCTAssertEqual(c.report(id, url: "https://typed.com/next", loading: false), "https://typed.com/next")
        // Reloading is nothing.
        XCTAssertNil(c.report(id, url: "https://typed.com/next", loading: true))
        XCTAssertNil(c.report(id, url: "https://typed.com/next", loading: false))
        // Back to a page this tab showed is nothing.
        XCTAssertNil(c.report(id, url: "https://typed.com/", loading: true))
        XCTAssertNil(c.report(id, url: "https://typed.com/", loading: false))
        // A redirect (another address before the first finished) is nothing.
        XCTAssertNil(c.report(id, url: "https://short.link/x", loading: true))
        XCTAssertNil(c.report(id, url: "https://real.com/landing", loading: true))
        XCTAssertNil(c.report(id, url: "https://real.com/landing", loading: false))
        // Internal pages are not links.
        XCTAssertNil(c.report(id, url: "melon://settings/", loading: false))
    }

    // MARK: - The store

    func testStoreRecordsForgetsAndClears() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("omni-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let store = OmniIntentStore(file: file)
        store.writesToDisk = false
        store.record(input: "GH", url: "https://github.com/", source: .typed, space: "s", now: now)
        store.record(input: "", url: "https://example.com/a", source: .link, space: "s", now: now)
        store.record(input: "x", url: "melon://settings", source: .typed, space: "s", now: now)   // not a web page
        store.record(input: "x", url: "javascript:alert(1)", source: .typed, space: "s", now: now)
        XCTAssertEqual(store.count, 2)
        // The input is stored normalised.
        XCTAssertEqual(store.snapshot(space: "s", now: now).association["gh"]?.count, 1)
        store.forget(urls: ["https://www.github.com"])
        XCTAssertEqual(store.count, 1)
        XCTAssertTrue(store.snapshot(space: "s", now: now).association.isEmpty)
        store.clear()
        XCTAssertEqual(store.count, 0)
    }

    func testStoreExpiresOldNavigationsAndKeepsWeakOnesFirstToGo() {
        var cfg = OmniIntentConfig.standard
        cfg.maxEvents = 5
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("omni-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let store = OmniIntentStore(file: file, config: cfg)
        store.writesToDisk = false
        store.record(input: "old", url: "https://old.com/", source: .typed, space: nil, now: now - 400 * day)
        store.record(input: "a", url: "https://a.com/", source: .typed, space: nil, now: now)
        XCTAssertEqual(store.count, 1, "past the retention window")
        for i in 0..<10 { store.record(input: "", url: "https://l.com/\(i)", source: .link, space: nil, now: now + Double(i) * 10) }
        for i in 0..<3 { store.record(input: "t\(i)", url: "https://t\(i).com/", source: .typed, space: nil, now: now + 200 + Double(i)) }
        XCTAssertEqual(store.count, 5)
        let s = store.snapshot(space: nil, now: now + 300)
        XCTAssertNotNil(s.domain["a.com"]); XCTAssertNotNil(s.domain["t0.com"])   // the typed ones stay
    }

    func testStoreSurvivesARestart() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("omni-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let a = OmniIntentStore(file: file)
        a.record(input: "gh", url: "https://github.com/", source: .selection, space: "s", now: now)
        a.flush()
        let b = OmniIntentStore(file: file)
        XCTAssertEqual(b.count, 1)
    }
}
