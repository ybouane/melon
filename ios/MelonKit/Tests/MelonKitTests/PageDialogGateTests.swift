import Foundation
import XCTest
@testable import MelonKit

final class PageDialogGateTests: XCTestCase {
    private func url(_ s: String) -> URL { URL(string: s)! }

    func testNamesTheSiteThatAsks() {
        var gate = PageDialogGate()
        let page = url("https://shop.example/cart")
        XCTAssertEqual(gate.next(frame: url("https://shop.example/frame"), page: page)?.title, "shop.example says")
        XCTAssertEqual(gate.next(frame: url("https://shop.example:443"), page: page)?.title, "shop.example says")
        XCTAssertEqual(gate.next(frame: url("https://ads.example/x"), page: page)?.title, "An embedded page at ads.example says")
        XCTAssertEqual(gate.next(frame: url("http://shop.example/x"), page: page)?.title, "An embedded page at shop.example says")
        XCTAssertEqual(gate.next(frame: url("about:blank"), page: page)?.title, "An embedded page says")
        let local = url("data:text/html,hi")
        XCTAssertEqual(gate.next(frame: local, page: local)?.title, "This page says")
    }

    func testOffersToStopFromTheSecondOneAndKeepsToItOnThatSite() {
        var gate = PageDialogGate()
        let page = url("https://loop.example/")
        XCTAssertEqual(gate.next(frame: page, page: page)?.canStop, false)
        XCTAssertEqual(gate.next(frame: page, page: page)?.canStop, true)
        gate.stop()
        XCTAssertNil(gate.next(frame: page, page: page))
        XCTAssertNil(gate.next(frame: page, page: url("https://loop.example/again")))
        let other = url("https://other.example/")
        XCTAssertEqual(gate.next(frame: other, page: other)?.canStop, false)
    }
}
