import AppKit
import XCTest
@testable import Melon

/// Tab-to-search for any site (the highlighted result's own engine, OpenSearch discovery) and the command bar's
/// per-site icon pick.
final class TabToSearchTests: XCTestCase {
    // What Chrome's TemplateURLService reports for a Space (engine bridge dicts), plus Melon's built-ins.
    lazy var engines = KeywordEngine.list(chrome: [
        ["name": "DuckDuckGo", "keyword": "duckduckgo.com", "url": "https://duckduckgo.com/?q={searchTerms}", "isDefault": true],
        ["name": "Wikipedia (en)", "keyword": "wikipedia.org", "url": "https://en.wikipedia.org/wiki/Special:Search?search={searchTerms}"],
        // Found by Chrome on github.com's home page (OpenSearch); keyword = the site.
        ["name": "GitHub", "keyword": "github.com", "url": "https://github.com/search?q={searchTerms}", "detected": true],
        // An older engine build (no "url"): the keyword still names the site.
        ["name": "Hacker News", "keyword": "news.ycombinator.com", "detected": true],
        ["name": "No Search", "keyword": "nosearch"],
    ], discovered: [OpenSearchDiscovery.engine(.init(name: "MDN", template: "https://developer.mozilla.org/en-US/search?q=%s"),
                                               host: "developer.mozilla.org")])

    func testHostOfAnEngine() {
        XCTAssertEqual(engines.first { $0.name == "GitHub" }?.host, "github.com")
        XCTAssertEqual(engines.first { $0.name == "Wikipedia (en)" }?.host, "en.wikipedia.org")
        XCTAssertEqual(engines.first { $0.name == "Hacker News" }?.host, "news.ycombinator.com")
        XCTAssertEqual(engines.first { $0.name == "Google" }?.host, "google.com")   // Melon's built-in (www. dropped)
        XCTAssertNil(KeywordEngine(name: "x", keyword: "yt").host)
        XCTAssertFalse(engines.contains { $0.keyword == "nosearch" })
    }

    func testHighlightedSiteGetsItsEngineEvenWhenTheTextDoesNotNameIt() {
        // "hack" → the Hacker News tab is the top hit; Tab searches Hacker News though "hack" isn't its keyword or name start.
        XCTAssertEqual(KeywordEngine.tabTarget(text: "hack", siteURL: "https://news.ycombinator.com/item?id=1", in: engines)?.name,
                       "Hacker News")
        XCTAssertEqual(KeywordEngine.tabTarget(text: "melon", siteURL: "https://en.wikipedia.org/wiki/Melon", in: engines)?.name,
                       "Wikipedia (en)")
        // A site found by Melon's own OpenSearch lookup.
        XCTAssertEqual(KeywordEngine.tabTarget(text: "array", siteURL: "https://developer.mozilla.org/en-US/docs/Array", in: engines)?.name,
                       "MDN")
    }

    func testSiteEngineBeatsAPrefixMatchButNotAnExactKeyword() {
        // "gi" starts "github.com" and "Google"… the highlighted github.com row decides.
        XCTAssertEqual(KeywordEngine.tabTarget(text: "gi", siteURL: "https://github.com/", in: engines)?.name, "GitHub")
        // Typing a whole keyword picks that engine, whatever is highlighted.
        XCTAssertEqual(KeywordEngine.tabTarget(text: "duckduckgo.com", siteURL: "https://github.com/", in: engines)?.name, "DuckDuckGo")
        // No site (a search row): the old prefix match.
        XCTAssertEqual(KeywordEngine.tabTarget(text: "duc", siteURL: nil, in: engines)?.name, "DuckDuckGo")
        // A site without an engine falls back to the prefix match too; nothing for an empty field.
        XCTAssertNil(KeywordEngine.tabTarget(text: "zzz", siteURL: "https://example.com/", in: engines))
        XCTAssertNil(KeywordEngine.tabTarget(text: "", siteURL: "https://github.com/", in: engines))
    }

    func testForSiteMatchesSubdomainsOnlyOfTheSameSite() {
        XCTAssertEqual(KeywordEngine.forSite("https://www.github.com/x", in: engines)?.name, "GitHub")
        XCTAssertEqual(KeywordEngine.forSite("https://gist.github.com/x", in: engines)?.name, "GitHub")
        XCTAssertNil(KeywordEngine.forSite("https://notgithub.com/", in: engines))
        XCTAssertNil(KeywordEngine.forSite("melon://terminal/", in: engines))
        XCTAssertNil(KeywordEngine.forSite(nil, in: engines))
    }

    func testDiscoveredEngineDoesNotDuplicateChromes() {
        let list = KeywordEngine.list(chrome: [["name": "GitHub", "keyword": "github.com", "detected": true]],
                                      discovered: [OpenSearchDiscovery.engine(.init(name: "GitHub search", template: "https://github.com/search?q=%s"),
                                                                              host: "github.com")])
        XCTAssertEqual(list.filter { $0.host == "github.com" }.map(\.name), ["GitHub"])
    }

    // MARK: OpenSearch

    let site = URL(string: "https://www.example.org/")!

    func testDescriptionLinks() {
        let html = """
        <html><head>
        <link rel="icon" href="/favicon.ico">
        <link rel="search" type="application/opensearchdescription+xml" title="Example" href="/opensearch.xml">
        <link type='application/opensearchdescription+xml' rel='search' href='http://insecure.example.org/os.xml'>
        <LINK REL=search TYPE=application/opensearchdescription+xml HREF=https://cdn.example.org/os2.xml>
        <link rel="alternate" type="application/rss+xml" href="/feed">
        """
        XCTAssertEqual(OpenSearchDiscovery.descriptionLinks(html: html, base: site).map(\.absoluteString),
                       ["https://www.example.org/opensearch.xml", "https://cdn.example.org/os2.xml"])
    }

    func testParseDescription() {
        let xml = """
        <?xml version="1.0" encoding="UTF-8"?>
        <OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
          <ShortName>Example Docs</ShortName>
          <Image width="16" height="16" type="image/x-icon">data:image/x-icon;base64,AAAA</Image>
          <Image width="64" height="64">https://www.example.org/icon-64.png</Image>
          <Url type="application/x-suggestions+json" template="https://www.example.org/suggest?q={searchTerms}"/>
          <Url type="text/html" method="post" template="https://www.example.org/post"/>
          <Url type="text/html" template="https://www.example.org/search?q={searchTerms}&amp;page={startPage?}&amp;ie={inputEncoding}"/>
        </OpenSearchDescription>
        """
        let d = OpenSearchDiscovery.parse(Data(xml.utf8))
        XCTAssertEqual(d?.shortName, "Example Docs")
        XCTAssertEqual(d?.template, "https://www.example.org/search?q={searchTerms}&page={startPage?}&ie={inputEncoding}")
        XCTAssertEqual(d?.image, "https://www.example.org/icon-64.png")
        let f = d.flatMap { OpenSearchDiscovery.found($0, site: "example.org") }
        XCTAssertEqual(f?.template, "https://www.example.org/search?q=%s&page=1&ie=UTF-8")
        XCTAssertEqual(f?.name, "Example Docs")
        // As an engine: searches the site, by its host.
        let e = OpenSearchDiscovery.engine(f!, host: "example.org")
        XCTAssertEqual(e.host, "example.org")
        XCTAssertEqual(e.fallbackURL("a b&c")?.absoluteString, "https://www.example.org/search?q=a%20b%26c&page=1&ie=UTF-8")
    }

    func testFoundRejectsOtherSitesInsecureAndUnfillableTemplates() {
        func d(_ t: String) -> OpenSearchDiscovery.Description { .init(shortName: "X", template: t, image: nil) }
        XCTAssertNil(OpenSearchDiscovery.found(d("https://evil.com/?q={searchTerms}"), site: "example.org"))
        XCTAssertNil(OpenSearchDiscovery.found(d("http://example.org/?q={searchTerms}"), site: "example.org"))
        XCTAssertNil(OpenSearchDiscovery.found(d("https://example.org/?q={searchTerms}&k={apiKey}"), site: "example.org"))
        XCTAssertNil(OpenSearchDiscovery.found(d("https://example.org/search"), site: "example.org"))
        XCTAssertNotNil(OpenSearchDiscovery.found(d("https://search.example.org/?q={searchTerms}&x={custom:thing?}"), site: "example.org"))
        XCTAssertNil(OpenSearchDiscovery.parse(Data("not xml".utf8)))
    }

    // MARK: Site icons

    func testSiteIconPrefersTheSharpestThenTheStoredOne() {
        typealias O = SiteIconChoice.Option
        // History's 16 px recording loses to a live tab's 32 px favicon…
        XCTAssertEqual(SiteIconChoice.best([O(source: .own, pixels: 16), O(source: .liveTab, pixels: 32)])?.source, .liveTab)
        // …and both to the stored touch icon.
        XCTAssertEqual(SiteIconChoice.best([O(source: .own, pixels: 16), O(source: .liveTab, pixels: 32),
                                            O(source: .stored, pixels: 120)])?.source, .stored)
        // Past 64 px it's a tie, which the stored icon (what the sidebar shows) wins; then a live tab over a recording.
        XCTAssertEqual(SiteIconChoice.best([O(source: .liveTab, pixels: 128), O(source: .stored, pixels: 64)])?.source, .stored)
        XCTAssertEqual(SiteIconChoice.best([O(source: .own, pixels: 32), O(source: .liveTab, pixels: 32)])?.source, .liveTab)
        // A bigger recording still beats a smaller stored favicon.
        XCTAssertEqual(SiteIconChoice.best([O(source: .own, pixels: 64), O(source: .stored, pixels: 32)])?.source, .own)
        XCTAssertNil(SiteIconChoice.best([O(source: .own, pixels: 0)]))
    }

    func testSiteIconHost() {
        XCTAssertEqual(SiteIconChoice.host("https://www.ChatGPT.com/c/1"), "chatgpt.com")
        XCTAssertEqual(SiteIconChoice.host("melon://terminal/"), "")
        XCTAssertEqual(SiteIconChoice.host(nil), "")
    }

    func testPixelsOfAnImage() {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 32, pixelsHigh: 32, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        let img = NSImage(size: NSSize(width: 16, height: 16))
        img.addRepresentation(rep)
        XCTAssertEqual(SiteIconChoice.pixels(img), 32)
    }
}

final class BuiltInSiteSearchTests: XCTestCase {
    /// chatgpt.com declares no OpenSearch; typing its address and Tab still searches it (owner report, 2026-11-22).
    func testChatGPTAddressTabsToItsSearch() {
        let engines = KeywordEngine.list(chrome: [])
        let e = KeywordEngine.tabTarget(text: "chatgpt.com", siteURL: "https://chatgpt.com/", in: engines)
        XCTAssertEqual(e?.name, "ChatGPT")
        XCTAssertEqual(e?.fallbackURL("what is melon")?.absoluteString, "https://chatgpt.com/?q=what%20is%20melon")
        XCTAssertEqual(KeywordEngine.tabTarget(text: "claude", siteURL: nil, in: engines)?.name, "Claude")
        XCTAssertEqual(KeywordEngine.tabTarget(text: "perplexity.ai", siteURL: "https://www.perplexity.ai/", in: engines)?.name, "Perplexity")
    }
}
