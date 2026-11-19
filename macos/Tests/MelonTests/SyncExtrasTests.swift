import CryptoKit
import XCTest
@testable import Melon

@MainActor
final class SyncExtrasTests: XCTestCase {
    /// The one-time migration opens records the old password sync sealed (AES-GCM, `combined`, base64).
    func testLegacyPasswordBoxOpens() throws {
        let key = SymmetricKey(size: .bits256)
        let plain = #"{"origin":"https://example.com/","password":"hunter2","profileId":"p","username":"me"}"#
        let box = try XCTUnwrap(AES.GCM.seal(Data(plain.utf8), using: key).combined).base64EncodedString()
        XCTAssertEqual(SyncExtras.open(box, key: key), plain)
        XCTAssertNil(SyncExtras.open(box, key: SymmetricKey(size: .bits256)), "another key can't open it")
        XCTAssertNil(SyncExtras.open("not a box", key: key))
    }

    func testKeyComboIgnoresShiftedCharacter() {
        XCTAssertEqual(KeyCombo("t", [.command, .shift]).display, "⇧⌘T")
        XCTAssertTrue(KeyCombo("t", [.command]).isAssignable)
        XCTAssertFalse(KeyCombo("t", []).isAssignable)
    }
}
