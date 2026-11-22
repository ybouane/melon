import XCTest
@testable import Melon

/// A relaunch opens the last Space on the tab that was in front there (not its first tab), every other Space remembers
/// its own, and a split comes back whole. Synthetic fixture only; the session lives in a scratch folder.
@MainActor
final class SessionActiveTabTests: XCTestCase {
    private var dir: URL!

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-session-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir) }

    /// Two Spaces with a Favorite, a pinned tab and Today tabs each, saved to the scratch folder.
    private func model() -> (BrowserModel, [String: UUID]) {
        let m = BrowserModel()
        m.session = SessionStore(directory: dir)
        var ids: [String: UUID] = [:]
        m.performBatch {
            for sp in ["a", "b"] {
                for (n, kind) in [("fav", 0), ("pin", 1), ("t1", 2), ("t2", 2), ("t3", 2)] {
                    let id = UUID(); ids["\(sp)-\(n)"] = id
                    m.insertSyncedTab(id: id, url: "https://\(sp)-\(n).test/", title: "\(sp)-\(n)", spaceId: sp,
                                      pinned: kind == 0, folderId: nil, listPinned: kind == 1)
                }
            }
        }
        return (m, ids)
    }

    private func relaunch(on space: String) -> BrowserModel {
        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        b.restoreSession(activeSpace: space)
        return b
    }

    func testReopensOnTheTabThatWasInFront() {
        let (m, t) = model()
        m.currentSpaceId = "b"
        m.select(t["b-t2"]!)
        m.currentSpaceId = "a"
        m.select(t["a-t3"]!)
        let b = relaunch(on: "a")
        XCTAssertEqual(b.activeTabId, t["a-t3"]!)
        // The other Space opens on its own front tab, not its first.
        b.currentSpaceId = "b"
        XCTAssertEqual(b.activeTabId, t["b-t2"]!)
    }

    func testAFavoriteOrPinnedTabInFrontComesBackInFront() {
        let (m, t) = model()
        m.currentSpaceId = "a"
        m.select(t["a-fav"]!)
        XCTAssertEqual(relaunch(on: "a").activeTabId, t["a-fav"]!)
        m.select(t["a-pin"]!)
        let b = relaunch(on: "a")
        XCTAssertEqual(b.activeTabId, t["a-pin"]!)
        // Only the one in front loads (lazy restore).
        XCTAssertEqual(b.awakeTabs, [t["a-pin"]!])
    }

    func testASplitComesBackWholeOnItsFocusedPane() {
        let (m, t) = model()
        m.currentSpaceId = "a"
        m.splitTabs(t["a-t1"]!, with: t["a-t3"]!)
        m.focusPane(t["a-t3"]!)
        let b = relaunch(on: "a")
        XCTAssertEqual(b.activeTabId, t["a-t3"]!)
        XCTAssertEqual(Set(b.paneOrder), [t["a-t1"]!, t["a-t3"]!])
    }

    /// Sessions saved before the front tab was recorded open on the tab used most recently.
    func testOlderSessionsUseTheMostRecentTab() {
        let a = UUID(), b = UUID(), c = UUID()
        XCTAssertEqual(BrowserModel.launchTab(in: "s", saved: [(a, "s", false, 10), (b, "s", false, 30), (c, "x", false, 50)]), b)
        XCTAssertEqual(BrowserModel.launchTab(in: "s", saved: [(a, "s", false, 10), (b, "s", true, 5)]), b)
        XCTAssertEqual(BrowserModel.launchTab(in: "s", saved: [(a, "s", false, nil), (b, "s", false, nil)]), a)
        XCTAssertNil(BrowserModel.launchTab(in: "s", saved: [(c, "x", true, 1)]))
    }
}
