import XCTest
@testable import Melon

/// Browsing history is per web profile (GitHub #42). Run with an isolated MELON_APP_SUPPORT: the store writes there.
@MainActor
final class HistoryProfileTests: XCTestCase {
    func testEachProfileSeesItsOwnVisitsAndTheOldOnes() throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"] == nil, "needs an isolated MELON_APP_SUPPORT")
        let h = HistoryStore()
        h.clear()
        defer { h.clear() }
        h.record(url: "https://old.example/", title: "Old", favicon: nil, now: 1)
        h.record(url: "https://work.example/", title: "Work", favicon: nil, now: 2, profile: "work")
        h.record(url: "https://home.example/", title: "Home", favicon: nil, now: 3, profile: "home")
        h.record(url: "https://old.example/", title: "Old again", favicon: nil, now: 4, profile: "work")

        XCTAssertEqual(h.items(in: "work").map(\.url), ["https://old.example/", "https://work.example/"])
        XCTAssertEqual(h.items(in: "home").map(\.url), ["https://home.example/", "https://old.example/"])
        XCTAssertEqual(h.items(in: nil).count, 4)

        h.clear(profile: "work")
        XCTAssertEqual(h.items.map(\.url), ["https://home.example/"])
    }

    func testIntentLearnedElsewhereStaysThere() {
        let store = OmniIntentStore(file: URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString))
        store.writesToDisk = false
        let now = 1_000_000.0
        store.record(input: "w", url: "https://work.example/", source: .typed, space: "a", profile: "work", now: now)
        // From before events named a profile: the Space's profile stands in.
        store.record(input: "h", url: "https://home.example/", source: .typed, space: "b", now: now)
        let profile = { (space: String) in space == "b" ? "home" : "work" }

        XCTAssertEqual(store.snapshot(space: "a", profile: "work", spaceProfile: profile, now: now).destinations(limit: 5).map(\.url),
                       ["https://work.example/"])
        XCTAssertEqual(store.snapshot(space: "b", profile: "home", spaceProfile: profile, now: now).destinations(limit: 5).map(\.url),
                       ["https://home.example/"])

        store.clear(profile: "work", spaceProfile: profile)
        XCTAssertEqual(store.count, 1)
    }

    func testSyncedVisitGoesToTheProfileItNames() {
        let v = SyncExtras.syncedVisit(["url": "https://a.example/", "date": 5, "profileId": "default"], defaultId: "d", excluded: [])
        XCTAssertEqual(v?.profile, "d")
        XCTAssertNil(SyncExtras.syncedVisit(["url": "https://a.example/", "profileId": "x"], defaultId: "d", excluded: ["x"]))
        XCTAssertNil(SyncExtras.syncedVisit(["url": "https://a.example/"], defaultId: "d", excluded: [])?.profile)
        XCTAssertEqual(SyncExtras.historyKey(profile: "p", url: "u"), "p\nu")
        XCTAssertEqual(SyncExtras.historyKey(profile: nil, url: "u"), "u")
    }
}
