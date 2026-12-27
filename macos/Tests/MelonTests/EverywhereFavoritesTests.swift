import XCTest
@testable import Melon

/// Favorites of every Space: one page per Chrome profile, the same page across the Spaces that share one.
@MainActor
final class EverywhereFavoritesTests: XCTestCase {
    /// Spaces A and B share profile 1; Space C has its own.
    private func browser() -> (BrowserModel, fav: UUID) {
        let b = BrowserModel()
        var spaces = ["A": "p1", "B": "p1", "C": "p2"]
        b.knownSpaces = { Set(spaces.keys) }
        b.spaceProfile = { spaces[$0] ?? $0 }
        removeSpace = { spaces[$0] = nil }
        b.currentSpaceId = "A"
        let fav = UUID()
        b.insertSyncedTab(id: fav, url: "https://mail.example.com/", title: "Mail", spaceId: "A", pinned: true, folderId: nil)
        b.setEverywhere(fav, true)
        return (b, fav)
    }
    private var removeSpace: (String) -> Void = { _ in }

    private func favorites(_ b: BrowserModel) -> [TabInfo] { b.visibleTabs.filter(\.pinned) }

    func testSpacesOfOneProfileShareThePageAndAnotherProfileGetsItsOwn() {
        let (b, fav) = browser()
        XCTAssertEqual(favorites(b).map(\.id), [fav])
        b.currentSpaceId = "B"
        XCTAssertEqual(favorites(b).map(\.id), [fav], "the very same tab, so the same page")
        b.currentSpaceId = "C"
        let other = favorites(b)
        XCTAssertEqual(other.count, 1)
        XCTAssertNotEqual(other[0].id, fav, "another profile: its own page")
        XCTAssertEqual(other[0].mirrorOf, fav)
        XCTAssertEqual(other[0].url, "https://mail.example.com/")
        b.currentSpaceId = "A"
        XCTAssertEqual(favorites(b).map(\.id), [fav])
        b.currentSpaceId = "C"
        XCTAssertEqual(favorites(b).map(\.id), [other[0].id], "kept, not made again")
    }

    func testComeFirstAndRenameTogether() {
        let (b, fav) = browser()
        b.currentSpaceId = "C"
        let own = UUID()
        b.insertSyncedTab(id: own, url: "https://c.example.com/", title: "C", spaceId: "C", pinned: true, folderId: nil)
        let mirror = favorites(b)[0].id
        XCTAssertEqual(favorites(b).map(\.id), [mirror, own])
        b.renameTab(mirror, to: "Inbox")
        XCTAssertEqual(b.info(fav)?.customTitle, "Inbox")
    }

    func testTurningItOffKeepsOnlyTheOneItWasDoneTo() {
        let (b, fav) = browser()
        b.currentSpaceId = "C"
        let mirror = favorites(b)[0].id
        b.setEverywhere(mirror, false)
        XCTAssertNil(b.info(fav))
        XCTAssertEqual(b.info(mirror)?.spaceId, "C")
        XCTAssertEqual(b.info(mirror)?.pinned, true, "still a Favorite of that Space")
        b.currentSpaceId = "A"
        XCTAssertTrue(favorites(b).isEmpty)
    }

    func testRemovingItFromFavoritesDropsTheOtherPages() {
        let (b, fav) = browser()
        b.currentSpaceId = "C"
        b.currentSpaceId = "B"
        b.setPinned(fav, false)
        XCTAssertEqual(b.tabs.filter { $0.url == "https://mail.example.com/" }.map(\.id), [fav])
        XCTAssertEqual(b.info(fav)?.everywhere, false)
        XCTAssertEqual(b.info(fav)?.spaceId, "B", "where it was taken out")
    }

    func testRemovingTheTabRemovesItEverywhere() {
        let (b, fav) = browser()
        b.currentSpaceId = "C"
        b.requestCloseTab(favorites(b)[0].id, force: true)
        XCTAssertNil(b.info(fav))
        XCTAssertFalse(b.tabs.contains { $0.everywhere || $0.mirrorOf == fav })
    }

    func testDeletingASpaceClosesItsTabs() {
        let (b, fav) = browser()
        let own = UUID(), kept = UUID()
        b.insertSyncedTab(id: own, url: "https://a.example.com/", title: "A", spaceId: "A", pinned: true, folderId: nil)
        b.insertSyncedTab(id: kept, url: "https://b.example.com/", title: "B", spaceId: "B", pinned: false, folderId: nil)
        b.currentSpaceId = "B"
        b.releaseSpace("A")
        XCTAssertFalse(b.tabs.contains { $0.spaceId == "A" })
        XCTAssertNil(b.info(own))
        XCTAssertNotNil(b.info(kept))
        XCTAssertNotNil(b.info(fav))
        XCTAssertEqual(b.orphanSpaces(stored: ["B", "C"]), [])
    }

    func testTabsOfASpaceNoLongerStoredAreOrphans() {
        let (b, _) = browser()
        XCTAssertTrue(b.orphanSpaces(stored: ["B", "C"]).contains("A"))
        XCTAssertEqual(b.orphanSpaces(stored: []), [])
    }

    func testDeletingItsSpaceKeepsIt() {
        let (b, fav) = browser()
        b.releaseSpace("A")
        XCTAssertNotEqual(b.info(fav)?.spaceId, "A")
        XCTAssertNotEqual(b.info(fav)?.homeSpaceId, "A")
        removeSpace("A")
        b.currentSpaceId = "B"
        XCTAssertEqual(favorites(b).map(\.id), [fav])
    }
}
