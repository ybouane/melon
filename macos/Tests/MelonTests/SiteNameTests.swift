import XCTest
@testable import Melon

@MainActor
final class SiteNameTests: XCTestCase {
    func testAddressIsReadableUnlessItCouldRearrangeTheText() {
        XCTAssertEqual(SiteName.readable("/caf%C3%A9%20menu"), "/café menu")
        XCTAssertEqual(SiteName.readable("/a%E2%80%AEgpj.exe"), "/a%E2%80%AEgpj.exe")
        XCTAssertEqual(SiteName.readable("/line%0Abreak"), "/line%0Abreak")
    }
}
