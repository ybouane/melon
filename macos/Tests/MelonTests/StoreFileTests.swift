import XCTest
@testable import Melon

/// Open tabs and history survive a damaged file, and saving doesn't wait for the disk.
@MainActor
final class StoreFileTests: XCTestCase {
    private var dir: URL!
    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("store-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        relaunch()
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir) }

    private func relaunch() { StoreFile.flush(); StoreFile.copied = []; StoreFile.setAside = [] }
    private func tab(_ n: Int) -> SavedTab { SavedTab(id: "\(n)", url: "https://a.dev/\(n)", pinned: false, folderId: nil, spaceId: "s", toolKind: nil) }
    private var file: URL { dir.appendingPathComponent("session.json") }
    private func kept() throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.contains(".damaged-") } }

    func testAnUnreadableFileComesBackFromTheCopyAndIsKept() throws {
        SessionStore(directory: dir).save([tab(1), tab(2)])
        XCTAssertEqual(SessionStore(directory: dir).load().map(\.url), ["https://a.dev/1", "https://a.dev/2"])
        relaunch()
        try Data("[{\"url\":\"https://a.d".utf8).write(to: file)
        let store = SessionStore(directory: dir)
        XCTAssertEqual(store.load().count, 2)
        store.save([tab(3)])
        XCTAssertEqual(SessionStore(directory: dir).load().map(\.url), ["https://a.dev/3"])
        XCTAssertEqual(try kept().count, 1)
    }

    func testOneBadEntryDoesNotCostTheOthers() throws {
        SessionStore(directory: dir).save([tab(1)])
        StoreFile.flush()
        try Data("[{\"url\":\"https://a.dev/1\",\"pinned\":false},{\"url\":7},{\"url\":\"https://a.dev/2\",\"pinned\":true}]".utf8).write(to: file)
        for _ in 0..<3 { XCTAssertEqual(SessionStore(directory: dir).load().map(\.url), ["https://a.dev/1", "https://a.dev/2"]) }
        XCTAssertEqual(try kept().count, 1, "kept once, however often it is read")
    }

    func testNoFileIsAnEmptyListEvenWithACopy() throws {
        SessionStore(directory: dir).save([tab(1)])
        _ = SessionStore(directory: dir).load()
        try FileManager.default.removeItem(at: file)
        XCTAssertTrue(SessionStore(directory: dir).load().isEmpty)
    }

    func testManySavesAreOneWriteOfTheNewest() throws {
        let store = SessionStore(directory: dir)
        for n in 0..<200 { store.save([tab(n)]) }
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "nothing is written while the caller goes on")
        XCTAssertEqual(SessionStore(directory: dir).load().map(\.url), ["https://a.dev/199"], "a read sees the newest")
    }

    func testDeletedHistoryIsInNoCopy() throws {
        let h = HistoryStore()
        h.clear()
        h.record(url: "https://secret.example/x", title: "x", favicon: nil, now: 1)
        relaunch()
        _ = HistoryStore()   // makes the copy
        h.items.first.map { h.remove($0) }
        StoreFile.flush()
        for n in try FileManager.default.contentsOfDirectory(atPath: AppPaths.support.path) where n.hasPrefix("history") {
            let text = try String(contentsOf: AppPaths.support.appendingPathComponent(n), encoding: .utf8)
            XCTAssertFalse(text.contains("secret.example"), n)
        }
    }

    func testVisitsAreCountedAndANewTitleIsNotAVisit() {
        let h = HistoryStore()
        h.clear()
        h.record(url: "https://a.dev/", title: "", favicon: nil, now: 1)
        h.record(url: "https://a.dev/", title: "A", favicon: nil, now: 2, visit: false)
        XCTAssertEqual(h.items.map(\.visitCount), [1])
        h.record(url: "https://b.dev/", title: "B", favicon: nil, now: 3)
        h.record(url: "https://a.dev/", title: "A", favicon: nil, now: 4)
        XCTAssertEqual(h.items.map(\.title), ["A", "B"])
        XCTAssertEqual(h.items.map(\.visitCount), [2, 1])
    }

    func testTestsNeverSeeTheRealFolder() {
        guard ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"] == nil else { return }
        XCTAssertTrue(AppPaths.support.path.hasPrefix(FileManager.default.temporaryDirectory.path))
    }

    func testTheHistoryPageRunsNothingFromATitleOrAddress() {
        let page = MelonScheme.embeddedRows([LinkEntry(url: "https://a.dev/'onmouseover='x", title: "</script><script>x()</script>", faviconURL: nil, date: 1)])
        XCTAssertFalse(page.contains("<"))
    }
}
