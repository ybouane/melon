import MelonVault
import XCTest
@testable import Melon

/// turning sync on crashed (NSInvalidArgumentException "Invalid top-level type in JSON write") when the
/// account had deleted records: a tombstone's `data` is `NSNull`, and `try?` doesn't catch the Objective-C exception.
final class SafeJSONTests: XCTestCase {
    func testFragmentsAndInvalidValuesNeverRaise() {
        XCTAssertEqual(SafeJSON.string(NSNull()), "null")
        XCTAssertEqual(SafeJSON.string("a"), "\"a\"")
        XCTAssertEqual(SafeJSON.string(3), "3")
        XCTAssertEqual(SafeJSON.string(["k": 1]), "{\"k\":1}")
        XCTAssertNil(SafeJSON.data(Double.nan))
        XCTAssertNil(SafeJSON.data(["d": Date()]))
        XCTAssertNil(SafeJSON.data(Date()))
    }

    func testTombstonesFromTheCloudConvertWithoutCrashing() {
        XCTAssertEqual(VaultLogic.json(NSNull()), .null)
        XCTAssertEqual(VaultLogic.json("x"), .string("x"))
        // The pre-vault merge filter on a page with a deletion in it.
        let page: [[String: Any]] = [
            ["collection": "tabs", "id": "t1", "data": NSNull(), "hlc": "1"],
            ["collection": "tabs", "id": "t2", "data": ["url": "https://a.example"], "hlc": "2"],
            ["collection": "tabs", "id": "t3", "hlc": "3"],
        ]
        let kept = page.filter { !Vault.isSealed(VaultLogic.json($0["data"] ?? NSNull()) ?? .null) }
        XCTAssertEqual(kept.count, 3)
    }
}
