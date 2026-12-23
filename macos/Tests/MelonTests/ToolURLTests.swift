import XCTest
@testable import Melon

@MainActor
final class ToolURLTests: XCTestCase {
    func testOnlyMelonAddressesAreTools() {
        XCTAssertEqual(BrowserModel.toolKind(for: "melon://terminal/?sid=1"), "terminal")
        XCTAssertEqual(BrowserModel.toolKind(for: "melon://app/?tool=files"), "files")
        for url in ["https://example.com/?tool=git&repo=/", "http://127.0.0.1:8787/?tool=editor",
                    "data:text/html,x?tool=history", "melon://history?tool=git", "melon://app/?tool=nope",
                    "melon://pair?tool=terminal"] {
            XCTAssertNil(BrowserModel.toolKind(for: url), url)
        }
    }
}
