import XCTest
@testable import Melon

/// An unloaded tab keeps the icon its page last had, set from script or not (owner report, 2026-11-23).
final class TabFaviconKeepTests: XCTestCase {
    let badge = "data:image/png;base64,AAAA"

    func testNoIconReportOnTheSamePageKeepsTheIcon() {
        XCTAssertEqual(BrowserModel.keptFavicon(reported: nil, previous: badge, urlChanged: false), badge)
    }
    func testANewPageWithoutAnIconClearsIt() {
        XCTAssertNil(BrowserModel.keptFavicon(reported: nil, previous: badge, urlChanged: true))
    }
    func testAReportedIconAlwaysWins() {
        XCTAssertEqual(BrowserModel.keptFavicon(reported: "data:new", previous: badge, urlChanged: false), "data:new")
    }
    func testTheSessionKeepsSmallIconsOnly() throws {
        var t = SavedTab(url: "https://mail.example.com/", pinned: true, folderId: nil, spaceId: "s", toolKind: nil)
        t.favicon = badge
        let back = try JSONDecoder().decode(SavedTab.self, from: JSONEncoder().encode(t))
        XCTAssertEqual(back.favicon, badge)
        XCTAssertGreaterThan(SavedTab.maxFaviconBytes, 4096)
    }
}
