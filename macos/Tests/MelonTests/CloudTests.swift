import XCTest
@testable import Melon

@MainActor
final class CloudTests: XCTestCase {
    func testGlob() {
        XCTAssertTrue(CloudMessages.glob("*://*.github.com/*", matches: "https://github.com/melon"))
        XCTAssertTrue(CloudMessages.glob("*://*.github.com/*", matches: "https://gist.github.com/x"))
        XCTAssertFalse(CloudMessages.glob("*://*.github.com/*", matches: "https://notgithub.com/"))
        XCTAssertFalse(CloudMessages.glob("*://*.github.com/*", matches: "https://github.com.evil.io/"))
        XCTAssertTrue(CloudMessages.glob("https://docs.example.com/*", matches: "https://docs.example.com/a?b=c"))
        XCTAssertFalse(CloudMessages.glob("https://docs.example.com/*", matches: "http://docs.example.com/a"))
    }

    func testMessageTimeWindowAndParagraphs() throws {
        let json = #"{"id":"m","rev":1,"placement":"dialog","kind":"notice","tone":"warning","body":"One.\n\n  Two.\n\n\n","startsAt":"2026-11-01T00:00:00.000Z","endsAt":"2026-11-02T00:00:00Z"}"#
        let m = try JSONDecoder().decode(CloudMessage.self, from: Data(json.utf8))
        XCTAssertEqual(m.paragraphs, ["One.", "Two."])
        XCTAssertEqual(m.tone, "warning")
        let at = { (s: String) in ISO8601DateFormatter().date(from: s)! }
        XCTAssertFalse(m.isCurrent(at("2026-10-31T23:59:59Z")))
        XCTAssertTrue(m.isCurrent(at("2026-11-01T12:00:00Z")))
        XCTAssertFalse(m.isCurrent(at("2026-11-02T00:00:00Z")))
        // Older feeds have no tone or window.
        let plain = try JSONDecoder().decode(CloudMessage.self, from: Data(#"{"id":"p","rev":1,"placement":"sidebar","kind":"notice"}"#.utf8))
        XCTAssertTrue(plain.isCurrent())
        XCTAssertEqual(plain.paragraphs, [])
        XCTAssertNil(CloudMessages.toneColor(plain.tone))
    }

    func testBase64url() {
        XCTAssertEqual(CloudMessages.base64url("aGk"), Data("hi".utf8))
        XCTAssertEqual(CloudMessages.base64url("-_8"), Data([0xFB, 0xFF]))
    }

    func testOrdersKeepAgreedValuesAndSlotNewOnes() {
        let agreed: [String: Double] = ["a": 1, "b": 2, "c": 3]
        // Unchanged order: nothing is rewritten.
        XCTAssertEqual(CloudSync.orders(["a", "b", "c"], agreed: { agreed[$0] }), agreed)
        // A new tab between a and b lands between them; the others keep their values.
        let o = CloudSync.orders(["a", "n", "b", "c"], agreed: { agreed[$0] })
        XCTAssertEqual(o["a"], 1); XCTAssertEqual(o["b"], 2); XCTAssertEqual(o["c"], 3)
        XCTAssertTrue(o["n"]! > 1 && o["n"]! < 2)
        // Moving c to the front rewrites only c.
        let m = CloudSync.orders(["c", "a", "b"], agreed: { agreed[$0] })
        XCTAssertEqual(m["a"], 1); XCTAssertEqual(m["b"], 2); XCTAssertTrue(m["c"]! < 1)
        // Fresh device: increasing values.
        let f = CloudSync.orders(["x", "y", "z"], agreed: { _ in nil })
        XCTAssertTrue(f["x"]! < f["y"]! && f["y"]! < f["z"]!)
    }

    func testCanonicalJSONIsStable() {
        XCTAssertEqual(CloudSync.canonical(["b": 1, "a": "x"]), CloudSync.canonical(["a": "x", "b": 1]))
    }

    func testDeclaredIconsPreferTouchIconsThenSize() {
        let html = """
        <link rel="icon" href="/favicon-16.png" sizes="16x16"><link rel="icon" href="/favicon-32.png" sizes="32x32">
        <link rel='apple-touch-icon' href='https://cdn.example.com/touch.png'>
        """
        let icons = FaviconStore.declaredIcons(html: html, base: URL(string: "https://example.com/page")!)
        XCTAssertEqual(icons.map(\.0.absoluteString),
                       ["https://cdn.example.com/touch.png", "https://example.com/favicon-32.png", "https://example.com/favicon-16.png"])
    }

    func testSiteName() {
        XCTAssertEqual(StartPage.siteName(title: "GitHub · Build and ship software", label: "github"), "GitHub")
        XCTAssertEqual(StartPage.siteName(title: "Hacker News", label: "ycombinator"), "Hacker News")
        XCTAssertEqual(StartPage.siteName(title: "A very long article title about many things", label: "nytimes"), "Nytimes")
    }
}
