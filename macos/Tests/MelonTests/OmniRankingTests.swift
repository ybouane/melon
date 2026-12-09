import XCTest
@testable import Melon

final class OmniRankingTests: XCTestCase {
    let now = 1_800_000_000.0
    let day = 86_400.0

    /// A tab; unless told otherwise it was last selected `mru` × 10 minutes ago (never shown → three days ago).
    func tab(_ title: String, _ url: String, mru: Int?, active: Bool = false, hoursAgo: Double? = nil,
             space: String? = nil) -> CommandCandidate {
        let age = hoursAgo.map { $0 * 3600 } ?? mru.map { Double($0) * 600 } ?? 3 * day
        var t = CommandCandidate(icon: "", title: title, subtitle: "Switch to tab", kind: .tab, url: url, mruRank: mru,
                                 isActive: active, lastActive: now - age, otherSpace: space != nil, run: {})
        t.spaceName = space
        return t
    }
    func page(_ title: String, _ url: String, visits: Int = 1, daysAgo: Double = 1) -> CommandCandidate {
        CommandCandidate(icon: "", title: title, subtitle: url, kind: .history, url: url, visits: visits,
                         lastVisit: now - daysAgo * day, run: {})
    }
    func command(_ title: String) -> CommandCandidate {
        CommandCandidate(icon: "", title: title, subtitle: "Command", kind: .command, run: {})
    }

    lazy var tabs = [
        tab("Example Domain", "https://example.com/", mru: 4),
        tab("Melon - Wikipedia", "https://en.wikipedia.org/wiki/Melon", mru: 3),
        tab("GitHub", "https://github.com/", mru: 2),
        tab("Hacker News", "https://news.ycombinator.com/", mru: 1),
        tab("IANA", "https://www.iana.org/", mru: 0, active: true),
        tab("Old tab about gardening", "https://garden.example.org/", mru: nil),
    ]
    lazy var history = [
        page("anthropics/claude-code", "https://github.com/anthropics/claude-code", visits: 6),
        page("GitLab", "https://gitlab.com/", visits: 2, daysAgo: 9),
        page("GIPHY", "https://giphy.com/", visits: 1, daysAgo: 30),
        page("Inbox - Gmail", "https://mail.google.com/mail/u/0/#inbox", visits: 25, daysAgo: 0.2),
        page("YouTube", "https://www.youtube.com/", visits: 18, daysAgo: 0.3),
        page("SwiftUI | Apple Developer Documentation", "https://developer.apple.com/documentation/swiftui", visits: 5),
    ]
    lazy var commands = [command("New Terminal"), command("New Agent"), command("Notes"), command("New Split View")]

    func rank(_ q: String, suggestions: [String] = [], canAsk: Bool = true) -> [OmniRow] {
        OmniRanking.rank(.init(query: q, tabs: tabs, history: history, commands: commands, suggestions: suggestions,
                               canAsk: canAsk, now: now))
    }
    func describe(_ r: OmniRow) -> String {
        switch r {
        case .item(let c): return "\(c.kind):\(c.title)"
        case .go(let s): return "go:\(s)"
        case .peek(let s): return "peek:\(s)"
        case .search(let s, let sg): return (sg ? "suggest:" : "search:") + s
        case .ask(let s): return "ask:\(s)"
        }
    }
    func titles(_ q: String, suggestions: [String] = [], canAsk: Bool = true) -> [String] {
        rank(q, suggestions: suggestions, canAsk: canAsk).map(describe)
    }

    func testCommandsAreFoundByTheirKeywords() {
        var files = command("File Explorer"); files.keywords = ["files", "finder"]
        var git = command("Source Control (Git)"); git.keywords = ["git", "commit"]
        commands = [files, git, command("New Terminal")]
        XCTAssertTrue(titles("files").contains("command:File Explorer"))
        XCTAssertTrue(titles("commit").contains("command:Source Control (Git)"))
        XCTAssertFalse(titles("files").contains("command:Source Control (Git)"))
    }

    func testCommandBeatsATerminalTabInAnotherSpace() {
        var other = tab("Terminal", "melon://terminal/?sid=1&spaceId=old", mru: 1)
        other.spaceName = "Old Space"
        tabs.append(other)
        XCTAssertEqual(titles("terminal").first, "command:New Terminal")
        XCTAssertEqual(titles("term").first, "command:New Terminal")
    }

    func testEmptyQueryShowsRecentTabsThenCommands() {
        XCTAssertEqual(titles(""), ["tab:Hacker News", "tab:GitHub", "tab:Melon - Wikipedia", "tab:Example Domain",
                                    "command:New Terminal", "command:New Agent", "command:Notes", "command:New Split View"])
    }

    func testOneLetterGoesToTheMatchingSiteAndKeepsSearchHigh() {
        let r = titles("g")
        XCTAssertEqual(r.first, "tab:GitHub")           // github.com is open: switch to it
        XCTAssertEqual(r[1], "search:g")                 // the typed search right under the top hit, as in Arc
        // Its host starts with g too, but it's days old: under the history page that matches as well.
        XCTAssertLessThan(r.firstIndex(of: "history:anthropics/claude-code")!, r.firstIndex(of: "tab:Old tab about gardening")!)
        XCTAssertFalse(r.contains("tab:Hacker News"))   // "https" doesn't make every page match
    }

    func testSitePrefixPrefersOpenTabThenMostVisitedHistory() {
        XCTAssertEqual(titles("gi").first, "tab:GitHub")
        XCTAssertEqual(titles("github").first, "tab:GitHub")
        // Not open: the most visited site wins, its shortest URL.
        XCTAssertEqual(titles("you").first, "history:YouTube")
        XCTAssertEqual(titles("gitl").first, "history:GitLab")
        // Only a deep page is stored: the site's home page leads, the page follows.
        XCTAssertEqual(titles("mail").first, "history:mail.google.com")
        XCTAssertTrue(titles("mail").contains("history:Inbox - Gmail"))
    }

    func testOneLetterDoesNotMatchInsideWords() {
        // "e" is inside many titles but starts only "Example Domain" (title + host) and "en.wikipedia.org".
        let r = titles("e")
        XCTAssertFalse(r.contains("tab:Hacker News"))
        XCTAssertFalse(r.contains("history:YouTube"))
    }

    func testRecentTabsComeBeforeSearchAndHistoryAfter() {
        let r = titles("news", suggestions: ["news today", "news"])
        XCTAssertEqual(Array(r.prefix(3)), ["tab:Hacker News", "search:news", "suggest:news today"])
        XCTAssertFalse(r.contains("suggest:news"))       // the typed query isn't repeated as a suggestion
        XCTAssertFalse(r.contains("ask:news"))           // one word: no Ask row
        XCTAssertTrue(titles("swift ui").contains("ask:swift ui"))
        // Several words: suggestions before pages.
        let sw = titles("swift ui", suggestions: ["swift ui tutorial"])
        XCTAssertLessThan(sw.firstIndex(of: "suggest:swift ui tutorial")!, sw.firstIndex(of: "history:SwiftUI | Apple Developer Documentation")!)
    }

    func testPlainWordsSearchFirst() {
        let r = titles("swift ui", suggestions: ["swift ui tutorial", "swiftui list"])
        XCTAssertEqual(Array(r.prefix(3)), ["search:swift ui", "suggest:swift ui tutorial", "suggest:swiftui list"])
        XCTAssertTrue(r.contains("history:SwiftUI | Apple Developer Documentation"))   // "swift ui" finds "SwiftUI"
        XCTAssertEqual(titles("is arc dead?", suggestions: ["is arc dead", "is arc dead 2025"]),
                       ["ask:is arc dead?", "search:is arc dead?", "suggest:is arc dead 2025"])
    }

    func testQuestionsAskFirst() {
        XCTAssertEqual(Array(titles("how do i center a div", suggestions: ["a", "b", "c"]).prefix(4)),
                       ["ask:how do i center a div", "search:how do i center a div", "suggest:a", "suggest:b"])
        XCTAssertEqual(titles("is arc dead?").first, "ask:is arc dead?")
        XCTAssertEqual(titles("is arc dead").first, "search:is arc dead")   // four words, no "?"
        XCTAssertEqual(titles("how do i center a div", canAsk: false).first, "search:how do i center a div")
    }

    func testAddressesGoFirst() {
        XCTAssertEqual(Array(titles("example.com/path").prefix(2)), ["go:example.com/path", "peek:example.com/path"])
        XCTAssertEqual(titles("localhost:3000").first, "go:localhost:3000")
        XCTAssertEqual(titles("chrome://flags").first, "go:chrome://flags")
        // An open page typed as an address still offers its tab right after.
        XCTAssertEqual(Array(titles("github.com").prefix(4)), ["go:github.com", "peek:github.com", "search:github.com", "tab:GitHub"])
    }

    func testCommandsByName() {
        XCTAssertEqual(titles("term").first, "command:New Terminal")
        XCTAssertEqual(titles("notes").first, "command:Notes")
        // Two letters are not enough to take the top spot from search.
        XCTAssertEqual(titles("te").first, "search:te")
    }

    func testRecentTabTitlePrefix() {
        XCTAssertEqual(titles("hack").first, "tab:Hacker News")
        XCTAssertEqual(titles("melon").first, "tab:Melon - Wikipedia")
    }

    func testTheActiveTabIsNeverOffered() {
        XCTAssertFalse(titles("iana").contains("tab:IANA"))
        XCTAssertFalse(titles("").contains("tab:IANA"))
    }

    // MARK: Fresh tabs vs. stale and other-Space tabs (owner report 2026-11-21: "chat" offered an old ChatGPT tab
    // in another Space first).

    lazy var chatHistory = [
        page("ChatGPT", "https://chatgpt.com/", visits: 40, daysAgo: 0.1),
        page("Shopify App — Brainstormer", "https://chatgpt.com/c/6a520f98", visits: 6, daysAgo: 2),
        page("Chatwoot", "https://www.chatwoot.com/", visits: 1, daysAgo: 20),
    ]
    func chat(_ chatTabs: [CommandCandidate], history extra: [CommandCandidate]? = nil) -> [String] {
        OmniRanking.rank(.init(query: "chat", tabs: tabs + chatTabs, history: extra ?? chatHistory, now: now)).map(describe)
    }

    func testFreshTabHereIsTheTopHit() {
        let r = chat([tab("ChatGPT", "https://chatgpt.com/", mru: 6)])
        XCTAssertEqual(r.first, "tab:ChatGPT")
        // Its page isn't listed again from history.
        XCTAssertFalse(r.contains("history:ChatGPT"))
    }

    func testTabInAnotherSpaceIsNeverTheTopHit() {
        // Even one used a minute ago: switching Spaces is a bigger jump than opening the page here.
        let r = chat([tab("ChatGPT", "https://chatgpt.com/", mru: 7, hoursAgo: 0.02, space: "Work")])
        XCTAssertEqual(r.first, "history:ChatGPT")
        XCTAssertEqual(r[1], "search:chat")
        // Still listed, after the history pages that match as strongly.
        XCTAssertTrue(r.contains("tab:ChatGPT"))
        XCTAssertLessThan(r.firstIndex(of: "history:Shopify App — Brainstormer")!, r.firstIndex(of: "tab:ChatGPT")!)
    }

    func testStaleTabHereIsNotTheTopHit() {
        let r = chat([tab("ChatGPT", "https://chatgpt.com/", mru: 30, hoursAgo: 50)])
        XCTAssertEqual(r.first, "history:ChatGPT")
        XCTAssertTrue(r.contains("tab:ChatGPT"))
    }

    func testFreshTabHereBeatsTheSameTabInAnotherSpace() {
        let r = chat([tab("ChatGPT — old", "https://chatgpt.com/c/old", mru: 7, hoursAgo: 0.1, space: "Work"),
                      tab("ChatGPT", "https://chatgpt.com/", mru: 8, hoursAgo: 3)])
        XCTAssertEqual(r.first, "tab:ChatGPT")
        XCTAssertGreaterThan(r.firstIndex(of: "tab:ChatGPT — old")!, 2)
    }

    func testFreshnessDecaysOverADay() {
        let t = tab("x", "https://x.com/", mru: 3)
        XCTAssertEqual(OmniRanking.freshness(t, lastUsed: now - 600, now: now), 1)
        let mid = OmniRanking.freshness(t, lastUsed: now - 6 * 3600, now: now)
        XCTAssertGreaterThan(mid, 0.2); XCTAssertLessThan(mid, 0.5)
        XCTAssertEqual(OmniRanking.freshness(t, lastUsed: now - 25 * 3600, now: now), 0)
        XCTAssertEqual(OmniRanking.freshness(tab("x", "https://x.com/", mru: 3, space: "Work"), lastUsed: now, now: now), 0)
    }

    func testAFewHoursOldTabLosesToAMuchVisitedOtherSite() {
        // "chat" → a chatwoot.com tab from 20 hours ago vs. chatgpt.com visited all the time: the site wins.
        let r = chat([tab("Chatwoot", "https://www.chatwoot.com/", mru: 9, hoursAgo: 20)])
        XCTAssertEqual(r.first, "history:ChatGPT")
        // …but a tab used an hour ago wins even so.
        XCTAssertEqual(chat([tab("Chatwoot", "https://www.chatwoot.com/", mru: 9, hoursAgo: 1)]).first, "tab:Chatwoot")
    }

    func testATabYouSatOnIsFreshWhenYouJustLeftIt() {
        // Selected two days ago, but it was the active tab until the current one took over five minutes ago.
        let current = tab("IANA", "https://www.iana.org/", mru: 0, active: true, hoursAgo: 0.08)
        let r = OmniRanking.rank(.init(query: "chat", tabs: [current, tab("ChatGPT", "https://chatgpt.com/", mru: 1, hoursAgo: 48)],
                                       history: chatHistory, now: now)).map(describe)
        XCTAssertEqual(r.first, "tab:ChatGPT")
    }

    func testOtherSpaceTitleMatchIsNotTheTopHit() {
        tabs.append(tab("Hackathon ideas", "https://notes.example.com/h", mru: 6, space: "Side"))
        XCTAssertEqual(titles("hackat").first, "search:hackat")
        XCTAssertTrue(titles("hackat").contains("tab:Hackathon ideas"))
    }

    func testEmptyQueryListsThisSpaceFirst() {
        tabs.append(tab("Elsewhere", "https://elsewhere.example.com/", mru: 6, space: "Side"))
        let r = titles("")
        XCTAssertEqual(r.first, "tab:Hacker News")
        XCTAssertEqual(r.firstIndex(of: "tab:Elsewhere"), 4)
    }

    func testCaps() {
        let many = (0..<12).map { tab("Docs \($0)", "https://docs\($0).example.com/", mru: $0 + 1) }
        let pages = (0..<12).map { page("Docs page \($0)", "https://pages.example.com/docs/\($0)") }
        let r = OmniRanking.rank(.init(query: "docs", tabs: many, history: pages, suggestions: (0..<9).map { "docs \($0)" },
                                       canAsk: false, now: now)).map(describe)
        XCTAssertEqual(r.first, "tab:Docs 0")            // most recently used of the host matches
        XCTAssertEqual(r.filter { $0.hasPrefix("tab:") }.count, 4)   // the top hit + 3
        XCTAssertEqual(r.filter { $0.hasPrefix("suggest:") }.count, OmniRanking.maxSuggestions)
        XCTAssertEqual(r.filter { $0.hasPrefix("history:") }.count, OmniRanking.maxHistory)
        XCTAssertEqual(Array(r.prefix(5)), ["tab:Docs 0", "search:docs", "tab:Docs 1", "tab:Docs 2", "tab:Docs 3"])
        // One word: the pages come before the suggestions.
        XCTAssertLessThan(r.firstIndex { $0.hasPrefix("history:") }!, r.firstIndex { $0.hasPrefix("suggest:") }!)
    }

    func testKeysAreStableAndUnique() {
        let r = rank("gi", suggestions: ["gift ideas"])
        XCTAssertEqual(Set(r.map(\.key)).count, r.count)
        XCTAssertEqual(r.map(\.key), rank("gi", suggestions: ["gift ideas"]).map(\.key))
    }

    func testSuggestionParsing() {
        let google = #"["gi",["github","gimp","gif"],[],{"google:suggesttype":["QUERY"]}]"#.data(using: .utf8)!
        XCTAssertEqual(SearchSuggestions.parse(google), ["github", "gimp", "gif"])
        XCTAssertEqual(SearchSuggestions.parse(Data("{}".utf8)), [])
        XCTAssertEqual(SearchSuggestions.endpoint(engine: "DuckDuckGo", query: "a&b")?.absoluteString,
                       "https://duckduckgo.com/ac/?type=list&q=a%26b")
    }

    func testLooksLikeURL() {
        for s in ["github.com", "a.b/c", "http://x", "localhost", "localhost:8080/x", "about:blank"] {
            XCTAssertTrue(OmniRanking.looksLikeURL(s), s)
        }
        for s in ["github", "swift ui", "e.g. this", "end.", "how?"] { XCTAssertFalse(OmniRanking.looksLikeURL(s), s) }
    }
}
