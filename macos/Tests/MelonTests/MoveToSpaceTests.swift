import XCTest
@testable import Melon

/// Moving tabs between Spaces: a web page goes anywhere; a tool (an agent, a terminal…) only to a Space on the same
/// computer, since it runs there.
@MainActor
final class MoveToSpaceTests: XCTestCase {
    private func browser() -> (BrowserModel, web: UUID, agent: UUID, notes: UUID, refused: () -> [String]) {
        let b = BrowserModel()
        b.currentSpaceId = "vpsA-1"
        // Two Spaces on server A, one on server B, one on this Mac.
        let machine = ["vpsA-1": "env:A", "vpsA-2": "env:A", "vpsB": "env:B", "mac": "local"]
        b.spaceMachine = { machine[$0] ?? "local" }
        var refused: [String] = []
        b.onMoveRefused = { _, sid in refused.append(sid) }
        let web = UUID(), agent = UUID(), notes = UUID()
        b.insertSyncedTab(id: web, url: "https://example.com/", title: "Example", spaceId: "vpsA-1", pinned: false, folderId: nil)
        b.insertSyncedToolTab(id: agent, kind: "agents", params: ["run": "r1"], title: "Agent", spaceId: "vpsA-1", folderId: nil)
        b.insertSyncedToolTab(id: notes, kind: "notes", params: [:], title: "Notes", spaceId: "vpsA-1", folderId: nil)
        return (b, web, agent, notes, { refused })
    }

    func testAToolOnlyMovesToASpaceOnItsComputer() {
        let (b, web, agent, notes, refused) = browser()
        XCTAssertTrue(b.canMove(web, toSpace: "vpsB"))
        XCTAssertTrue(b.canMove(agent, toSpace: "vpsA-2"), "another Space on the same server")
        XCTAssertFalse(b.canMove(agent, toSpace: "vpsB"), "an agent on server A can't become one on server B")
        XCTAssertFalse(b.canMove(agent, toSpace: "mac"))
        XCTAssertTrue(b.canMove(notes, toSpace: "vpsB"), "notes live on this Mac whatever the Space")

        b.moveTab(agent, toSpace: "vpsB")
        XCTAssertEqual(b.info(agent)?.spaceId, "vpsA-1", "refused: it stays")
        XCTAssertEqual(refused(), ["vpsB"], "and the person is told")
        b.moveTab(agent, toSpace: "vpsA-2")
        XCTAssertEqual(b.info(agent)?.spaceId, "vpsA-2")
    }

    func testMovingSeveralMovesWhatCanGoAndSaysWhatCant() {
        let (b, web, agent, _, refused) = browser()
        b.moveTabs([web, agent], toSpace: "vpsB")
        XCTAssertEqual(b.info(web)?.spaceId, "vpsB")
        XCTAssertEqual(b.info(agent)?.spaceId, "vpsA-1")
        XCTAssertEqual(refused(), ["vpsB"])
    }

    func testAnotherDevicesMoveStillApplies() {
        let (b, _, agent, _, refused) = browser()
        b.moveTab(agent, toSpace: "vpsB", force: true)
        XCTAssertEqual(b.info(agent)?.spaceId, "vpsB")
        XCTAssertTrue(refused().isEmpty)
    }
}
