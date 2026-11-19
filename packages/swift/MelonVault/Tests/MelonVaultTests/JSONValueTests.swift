import Foundation
import XCTest
@testable import MelonVault

final class JSONValueTests: XCTestCase {
    func testNumbersMatchJSONStringify() {
        // Expected strings from Node's JSON.stringify.
        let cases: [(Double, String)] = [
            (1e21, "1e+21"), (1e-7, "1e-7"), (1.5e-7, "1.5e-7"), (0.1, "0.1"), (-0.0, "0"), (123456789012345680000.0, "123456789012345680000"),
            (5e-324, "5e-324"), (1.7976931348623157e308, "1.7976931348623157e+308"), (-1.25, "-1.25"), (100, "100"),
            (1e20, "100000000000000000000"), (0.000001, "0.000001"), (9007199254740994, "9007199254740994"), (.infinity, "null"),
        ]
        for (n, s) in cases { XCTAssertEqual(JSONValue.number(n).canonical, s, "\(n)") }
    }

    func testCanonical() {
        let v: JSONValue = ["b": [1, true, .null, "x"], "a": ["z": 1, "é": 2, "😀": 3, "｡": 4, "A": 5], "c": "q\"\\\n\u{1}\u{7f}/é—"]
        // Keys in UTF-16 order: "😀" (U+D83D…) sorts before "｡" (U+FF61), unlike scalar order.
        XCTAssertEqual(v.canonical, "{\"a\":{\"A\":5,\"z\":1,\"é\":2,\"😀\":3,\"｡\":4},\"b\":[1,true,null,\"x\"],\"c\":\"q\\\"\\\\\\n\\u0001\u{7f}/é—\"}")
    }

    func testParse() throws {
        XCTAssertEqual(JSONValue.parse(" {\"a\" : [1, -2.5e3, \"\\u00e9\\ud83d\\ude00\\n\\/\"], \"a\": null, \"b\": false} "),
                       ["a": .null, "b": false])
        XCTAssertEqual(JSONValue.parse("[\"\\u00e9\\ud83d\\ude00\\n\\/\", -0, 1E2]"), ["é😀\n/", .number(-0.0), 100])
        for bad in ["", "{", "[1,]", "{\"a\":1,}", "01", "1.", ".5", "+1", "tru", "\"\\x\"", "\"\u{1}\"", "\"\\ud800\"", "1 2", "NaN", "{a:1}"] {
            XCTAssertNil(JSONValue.parse(bad), bad)
        }
        let deep = String(repeating: "[", count: 1000) + String(repeating: "]", count: 1000)
        XCTAssertNil(JSONValue.parse(deep))
        let v: JSONValue = ["s": "x\u{0}y", "n": 0.1, "a": [[], [:]]]
        XCTAssertEqual(JSONValue.parse(v.canonical), v)
    }

    func testSafeInteger() {
        XCTAssertEqual(JSONValue.number(2).safeIntegerValue, 2)
        XCTAssertNil(JSONValue.number(1.5).safeIntegerValue)
        XCTAssertNil(JSONValue.number(9007199254740992).safeIntegerValue)
        XCTAssertNil(JSONValue.string("2").safeIntegerValue)
    }
}
