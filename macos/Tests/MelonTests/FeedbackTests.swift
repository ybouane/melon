import XCTest
@testable import Melon

/// Report a Problem sends only the person's message; Melon Cloud titles the issue from its first line.
@MainActor
final class FeedbackTests: XCTestCase {
    func testReportCarriesTheMessageAndNoTitle() {
        let body = Diagnostics.shared.feedbackBody(kind: "bug", comment: "Tabs vanish when I split.\nThen more.", email: "")
        XCTAssertNil(body["title"])
        XCTAssertEqual(body["comment"] as? String, "Tabs vanish when I split.\nThen more.")
        XCTAssertEqual(body["kind"] as? String, "bug")
        XCTAssertEqual(body["source"] as? String, "user")
        XCTAssertNil(body["email"])
        XCTAssertEqual(Diagnostics.shared.feedbackBody(kind: "feature", comment: "x", email: "a@b.example")["email"] as? String, "a@b.example")
    }
}
