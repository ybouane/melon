import XCTest
@testable import Melon

/// A tab's custom name must survive a relaunch (session save → restore), for Today tabs as well as pinned ones.
@MainActor
final class RenameRestoreTests: XCTestCase {
    func testCustomTitleSurvivesRestore() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rename-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let a = BrowserModel()
        a.session = SessionStore(directory: dir)
        let today = a.newTab(url: URL(string: "https://example.com/a")!, activate: false)
        let pinned = a.newTab(url: URL(string: "https://example.com/b")!, activate: false)
        a.renameTab(today, to: "My Today")
        a.renameTab(pinned, to: "My Pinned")
        a.persistSession()

        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        XCTAssertTrue(b.restoreSession())
        XCTAssertEqual(b.info(today)?.displayTitle, "My Today")
        XCTAssertEqual(b.info(pinned)?.displayTitle, "My Pinned")
    }
}
