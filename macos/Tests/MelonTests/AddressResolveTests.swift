import XCTest
@testable import Melon

@MainActor
final class AddressResolveTests: XCTestCase {
    func url(_ s: String) -> String { BrowserModel.resolve(s).absoluteString }

    func testLocalAddressesOpenOverHTTP() {
        XCTAssertEqual(url("localhost"), "http://localhost")
        XCTAssertEqual(url("localhost:8931"), "http://localhost:8931")
        XCTAssertEqual(url("localhost:3000/api?x=1"), "http://localhost:3000/api?x=1")
        XCTAssertEqual(url("app.localhost:5173"), "http://app.localhost:5173")
        XCTAssertEqual(url("192.168.1.10:8080"), "http://192.168.1.10:8080")
        XCTAssertEqual(url("[::1]:8080"), "http://[::1]:8080")
    }

    func testHostsWithPortsAndDotsAreAddresses() {
        XCTAssertEqual(url("nas:5000"), "https://nas:5000")
        XCTAssertEqual(url("github.com/x"), "https://github.com/x")
    }

    func testWordsStaySearches() {
        XCTAssertFalse(url("melon").hasPrefix("https://melon"))
        XCTAssertNotEqual(URL(string: url("hello world"))?.host(), "hello")
    }
}
