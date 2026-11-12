import Foundation
import Security
import XCTest
@testable import Melon

final class KeychainRenameTests: XCTestCase {
    private func put(_ service: String, _ account: String, _ value: String) {
        SecItemAdd([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                    kSecAttrAccount as String: account, kSecValueData as String: Data(value.utf8)] as CFDictionary, nil)
    }
    private func get(_ service: String, _ account: String) -> String? {
        var out: CFTypeRef?
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account, kSecReturnData as String: true,
                                kSecMatchLimit as String: kSecMatchLimitOne]
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
    private func drop(_ service: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
    }

    func testEveryItemMovesToTheNewNameAndTheOldOneGoes() {
        let old = "surf.melon.test.old.\(UUID().uuidString)", new = "surf.melon.test.new.\(UUID().uuidString)"
        defer { drop(old); drop(new) }
        put(old, "host-a", "pw-a")
        put(old, "host-b", "pw-b")
        put(new, "host-b", "kept")          // already moved once: left alone, old copy still removed
        KeychainRename.move(from: old, to: new)
        XCTAssertEqual(get(new, "host-a"), "pw-a")
        XCTAssertEqual(get(new, "host-b"), "kept")
        XCTAssertNil(get(old, "host-a"))
        XCTAssertNil(get(old, "host-b"))
        KeychainRename.move(from: old, to: new)   // nothing left: no-op
        XCTAssertEqual(get(new, "host-a"), "pw-a")
    }
}
