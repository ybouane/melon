import CryptoKit
import XCTest
@testable import Melon

@MainActor
final class SyncExtrasTests: XCTestCase {
    func testPasswordBoxIsDeterministicAndOpens() {
        let key = SymmetricKey(size: .bits256)
        let plain = #"{"origin":"https://example.com/","password":"hunter2","profileId":"p","username":"me"}"#
        let a = SyncExtras.seal(plain, key: key), b = SyncExtras.seal(plain, key: key)
        XCTAssertNotNil(a)
        XCTAssertEqual(a, b, "an unchanged login must encrypt to the same box, or it would be re-uploaded on every scan")
        XCTAssertEqual(SyncExtras.open(a!, key: key), plain)
        XCTAssertFalse(a!.contains("hunter2"))
        XCTAssertNil(SyncExtras.open(a!, key: SymmetricKey(size: .bits256)), "another key can't open it")
        XCTAssertNotEqual(SyncExtras.seal(plain + " ", key: key), a)
    }

    func testRecordIdDependsOnKeyAndLogin() {
        let k1 = SymmetricKey(size: .bits256), k2 = SymmetricKey(size: .bits256)
        let id = SyncExtras.recordId(profile: "p", origin: "https://a.com/", username: "u", key: k1)
        XCTAssertEqual(id.count, 64)
        XCTAssertEqual(id, SyncExtras.recordId(profile: "p", origin: "https://a.com/", username: "u", key: k1))
        XCTAssertNotEqual(id, SyncExtras.recordId(profile: "p", origin: "https://a.com/", username: "u", key: k2))
        XCTAssertNotEqual(id, SyncExtras.recordId(profile: "q", origin: "https://a.com/", username: "u", key: k1))
    }

    func testKeyComboIgnoresShiftedCharacter() {
        XCTAssertEqual(KeyCombo("t", [.command, .shift]).display, "⇧⌘T")
        XCTAssertTrue(KeyCombo("t", [.command]).isAssignable)
        XCTAssertFalse(KeyCombo("t", []).isAssignable)
    }
}
