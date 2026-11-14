import XCTest
@testable import Melon

final class PinnedOrderTests: XCTestCase {
    private let f1 = UUID(), f2 = UUID(), t1 = UUID(), t2 = UUID(), t3 = UUID()

    func testUnlistedSiblingsKeepFoldersFirst() {
        let items = PinnedOrder.children(folders: [f1, f2], tabs: [t1, t2], rank: [:])
        XCTAssertEqual(items.map(\.id), [f1, f2, t1, t2], "a section saved before folders and tabs could mix keeps its look")
    }

    func testListedOrderMixesFoldersAndTabs() {
        let rank = PinnedOrder.rank([t2, f1, t1])
        let items = PinnedOrder.children(folders: [f1, f2], tabs: [t1, t2], rank: rank)
        XCTAssertEqual(items.map(\.id), [t2, f1, t1, f2], "listed siblings first, in their order; the rest after")
    }

    func testPlacingBeforeAFolderPutsATabAboveIt() {
        let siblings = [f1, f2, t1]
        let order = PinnedOrder.placing(t3, among: siblings, before: f2, in: [])
        let items = PinnedOrder.children(folders: [f1, f2], tabs: [t1, t3], rank: PinnedOrder.rank(order))
        XCTAssertEqual(items.map(\.id), [f1, t3, f2, t1])
    }

    func testPlacingLastAndMovingWithinTheSameContainer() {
        var order = PinnedOrder.placing(t1, among: [f1, t1, t2], before: nil, in: [])
        XCTAssertEqual(PinnedOrder.children(folders: [f1], tabs: [t1, t2], rank: PinnedOrder.rank(order)).map(\.id), [f1, t2, t1])
        order = PinnedOrder.placing(t1, among: [f1, t2, t1], before: f1, in: order)
        XCTAssertEqual(PinnedOrder.children(folders: [f1], tabs: [t1, t2], rank: PinnedOrder.rank(order)).map(\.id), [t1, f1, t2])
    }

    func testPlacingBeforeItselfOrAMissingSiblingGoesLast() {
        let order = PinnedOrder.placing(t1, among: [t1, t2, f1], before: t1, in: [])
        XCTAssertEqual(PinnedOrder.children(folders: [f1], tabs: [t1, t2], rank: PinnedOrder.rank(order)).map(\.id), [t2, f1, t1])
    }

    func testPlacingLeavesOtherContainersAlone() {
        let other = [UUID(), UUID()]
        let order = PinnedOrder.placing(t1, among: [f1, t1], before: f1, in: other + [f1, t1])
        XCTAssertEqual(order.filter(other.contains), other)
        XCTAssertLessThan(order.firstIndex(of: t1)!, order.firstIndex(of: f1)!)
    }

    func testSyncedPositionsReorderOnlyWhatTheyKnow() {
        let local = UUID()   // a tool tab: never synced, so it has no position
        let merged = PinnedOrder.merging(synced: [f1: 3, t1: 1, t2: 2], into: [f1, local, t1, t2])
        XCTAssertEqual(merged, [t1, local, t2, f1], "synced ids take their slots in position order; the local one stays put")
        let added = PinnedOrder.merging(synced: [t1: 1, t3: 0.5], into: [t1])
        XCTAssertEqual(added, [t3, t1], "an id only the other device had joins in its place")
    }

    func testDropZones() {
        XCTAssertEqual(SidebarDropZone.at(y: 2, height: 30, hasMiddle: true), .before)
        XCTAssertEqual(SidebarDropZone.at(y: 15, height: 30, hasMiddle: true), .middle)
        XCTAssertEqual(SidebarDropZone.at(y: 28, height: 30, hasMiddle: true), .after)
        XCTAssertEqual(SidebarDropZone.at(y: 14, height: 30, hasMiddle: false), .before)
        XCTAssertEqual(SidebarDropZone.at(y: 16, height: 30, hasMiddle: false), .after)
        XCTAssertEqual(SidebarDropZone.at(y: 25, height: 0, hasMiddle: true), .before, "a row with no measured height takes drops above it")
    }
}
