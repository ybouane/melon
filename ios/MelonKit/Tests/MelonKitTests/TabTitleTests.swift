import XCTest
@testable import MelonKit

final class TabTitleTests: XCTestCase {
    private func tool(_ kind: ToolKind, title: String, params: [String: String]? = nil) -> SyncedTab {
        SyncedTab(id: "t", spaceId: "s", content: .tool(kind: kind, sid: nil, runId: nil, path: nil), title: title, toolParams: params)
    }

    func testAMiniAppSavedUnderItsAddressGoesByItsName() {
        XCTAssertEqual(tool(.notes, title: "melon://notes").shownTitle, "Notes")
        XCTAssertEqual(tool(.agents, title: "melon://agents/?run=x").shownTitle, "Agent")
        XCTAssertEqual(tool(.files, title: "melon://files", params: ["dir": "src/server"]).shownTitle, "server")
        XCTAssertEqual(tool(.notes, title: "Todo").shownTitle, "Todo")
    }
}
