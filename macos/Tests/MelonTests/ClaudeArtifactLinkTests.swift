import XCTest
@testable import Melon

/// Claude artifact links open in a split; other links don't.
final class ClaudeArtifactLinkTests: XCTestCase {
    func testArtifactLinks() {
        XCTAssertTrue(BrowserModel.isClaudeArtifact("https://claude.ai/public/artifacts/0b6f-4c1e"))
        XCTAssertTrue(BrowserModel.isClaudeArtifact("https://claude.ai/artifacts/abc"))
        XCTAssertTrue(BrowserModel.isClaudeArtifact("https://claude.site/artifacts/abc"))
        XCTAssertTrue(BrowserModel.isClaudeArtifact("https://abc.claudeusercontent.com/index.html"))
        XCTAssertFalse(BrowserModel.isClaudeArtifact("https://claude.ai/chat/123"))
        XCTAssertFalse(BrowserModel.isClaudeArtifact("https://example.com/artifacts/x"))
        XCTAssertFalse(BrowserModel.isClaudeArtifact("http://claude.ai/artifacts/abc"))
    }
}
