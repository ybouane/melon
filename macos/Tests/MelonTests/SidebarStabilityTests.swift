import XCTest
@testable import Melon

/// What a page reports while it loads (title, icon, load state, the same state again) never changes which rows the
/// sidebar shows or their order, and an unchanged report doesn't redraw the sidebar. Synthetic fixture only.
@MainActor
final class SidebarStabilityTests: XCTestCase {
    func testPageReportsKeepRowsAndOrder() throws {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        let a = m.newTab(url: URL(string: "https://a.test/")!)
        let b = m.newTab(url: URL(string: "https://b.test/")!)
        m.placeInPinned(a, in: nil, before: nil)
        let units = m.sidebarUnits(), order = m.tabs.map(\.id)
        let host = try XCTUnwrap(m.lifecycleHost(b))
        var info = try XCTUnwrap(m.info(b))
        for step in 0..<4 {
            info.title = "Title \(step)"
            info.faviconURL = "https://b.test/icon\(step).png"
            info.isLoading = step % 2 == 0
            info.progress = Double(step) / 4
            host.onChange?(info)
            XCTAssertEqual(m.sidebarUnits(), units)
            XCTAssertEqual(m.tabs.map(\.id), order)
        }
        // The same report again publishes nothing.
        var redraws = 0
        let sub = m.objectWillChange.sink { redraws += 1 }
        host.onChange?(info)
        XCTAssertEqual(redraws, 0)
        sub.cancel()
    }

    func testOnlyADeliberateClickOnTheActiveRowRenames() {
        XCTAssertTrue(TabRowClick.renames(clickCount: 1, activeFor: 2))
        XCTAssertFalse(TabRowClick.renames(clickCount: 2, activeFor: 2))     // a double-click
        XCTAssertFalse(TabRowClick.renames(clickCount: 1, activeFor: 0.1))   // it just came to the front
        XCTAssertFalse(TabRowClick.renames(clickCount: 1, activeFor: nil))
    }
}
