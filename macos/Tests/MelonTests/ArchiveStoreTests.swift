import XCTest
@testable import Melon

@MainActor
final class ArchiveStoreTests: XCTestCase {
    private func tmpFile() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("melon-archive-\(UUID().uuidString).json")
    }
    private func tab(_ url: String, space: String? = "s1") -> ArchivedTab {
        ArchivedTab(title: url, url: url, spaceId: space, archivedAt: Date())
    }

    func testStaleness() {
        let now = Date()
        XCTAssertTrue(ArchiveStore.isStale(lastActive: now.addingTimeInterval(-13 * 3600), now: now, hours: 12))
        XCTAssertFalse(ArchiveStore.isStale(lastActive: now.addingTimeInterval(-11 * 3600), now: now, hours: 12))
        XCTAssertFalse(ArchiveStore.isStale(lastActive: now.addingTimeInterval(-9999 * 3600), now: now, hours: 0), "0 = never")
    }

    func testAddDedupesPerSpaceAndPersists() {
        let f = tmpFile()
        let s = ArchiveStore(file: f)
        s.add(tab("https://a.example"))
        s.add(tab("https://b.example"))
        s.add(tab("https://a.example"))            // same page, same Space: replaces
        s.add(tab("https://a.example", space: "s2")) // another Space keeps its own copy
        XCTAssertEqual(s.items.count, 3)
        XCTAssertEqual(s.items.first?.spaceId, "s2")
        let reloaded = ArchiveStore(file: f)
        XCTAssertEqual(reloaded.items.map(\.url), s.items.map(\.url))
    }

    func testCapAndClearPerSpace() {
        let s = ArchiveStore(file: tmpFile())
        for i in 0..<(ArchiveStore.cap + 20) { s.add(tab("https://x.example/\(i)")) }
        XCTAssertEqual(s.items.count, ArchiveStore.cap)
        XCTAssertEqual(s.items.first?.url, "https://x.example/\(ArchiveStore.cap + 19)", "newest first")
        s.add(tab("https://other.example", space: "s2"))
        s.clear(spaceId: "s1")
        XCTAssertEqual(s.items.map(\.url), ["https://other.example"])
    }

    func testADamagedFileIsKeptAside() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-saved-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let f = dir.appendingPathComponent("archive.json")
        try Data("[{\"cut".utf8).write(to: f)
        let s = ArchiveStore(file: f)
        XCTAssertTrue(s.items.isEmpty)
        s.add(tab("https://a.example"))
        let copy = try XCTUnwrap(try FileManager.default.contentsOfDirectory(atPath: dir.path).first { $0.hasPrefix("archive.json.corrupt-") })
        XCTAssertEqual(try String(contentsOf: dir.appendingPathComponent(copy), encoding: .utf8), "[{\"cut")
    }
}
