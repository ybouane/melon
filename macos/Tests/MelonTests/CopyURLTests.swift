import AppKit
import XCTest
@testable import Melon

final class CopyURLTests: XCTestCase {
    func testCopiedURLIsOneCleanLine() {
        let pb = NSPasteboard(name: NSPasteboard.Name("melon-test-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        pb.copyURL("  https://example.com/a\n/b\r\n?q=1\t \n")
        XCTAssertEqual(pb.string(forType: .string), "https://example.com/a/b?q=1")
        pb.copyURL("https://example.com/my file.pdf")
        XCTAssertEqual(pb.string(forType: .string), "https://example.com/my%20file.pdf")
        pb.copyURL(" \n ")
        XCTAssertEqual(pb.string(forType: .string), "https://example.com/my%20file.pdf") // nothing to copy: unchanged
    }
}
