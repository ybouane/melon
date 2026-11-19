import Foundation
import MelonVault
import Security

/// Where this Mac keeps the account keyring (docs/SYNC-E2E.md §1), and the recovery key while the person hasn't yet
/// confirmed they saved its 24 words: the Keychain, this device only, never synced by iCloud. The data-protection
/// keychain when the build has an application identifier (release builds), else the login keychain with the same
/// "this device only" accessibility. Isolated test runs (`MELON_MOCK_KEYCHAIN=1`) use 0600 files instead, so they never
/// prompt or touch the person's keychain.
enum VaultKeyStore {
    private static let service = "surf.melon.vault"
    private static var mock: Bool { ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" }

    // MARK: Keyring

    static func keyring(accountId: String) -> Keyring? {
        guard let d = read("keyring:\(accountId)"), let j = JSONValue.parse(d), let k = Keyring(json: j),
              k.accountId == accountId else { return nil }
        return k
    }

    @discardableResult
    static func save(_ k: Keyring) -> Bool { write("keyring:\(k.accountId)", k.canonicalData) }

    // MARK: Recovery key not yet confirmed as saved

    static func pendingRecoveryKey(accountId: String) -> Data? {
        read("recovery:\(accountId)").flatMap { $0.count == 32 ? $0 : nil }
    }

    @discardableResult
    static func savePendingRecoveryKey(_ r: Data, accountId: String) -> Bool { write("recovery:\(accountId)", r) }

    static func deletePendingRecoveryKey(accountId: String) { delete("recovery:\(accountId)") }

    /// Signed out (or sync reset): the keyring and any pending recovery key go.
    static func forget(accountId: String) {
        delete("keyring:\(accountId)")
        delete("recovery:\(accountId)")
    }

    // MARK: Storage

    private static func mockFile(_ account: String) -> URL {
        let safe = account.map { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" ? String($0) : "_" }.joined()
        return AppPaths.support.appendingPathComponent("cloud/vault-\(safe)")
    }

    private static func base(_ account: String, dataProtection: Bool) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account, kSecAttrSynchronizable as String: kCFBooleanFalse!]
        if dataProtection { q[kSecUseDataProtectionKeychain as String] = true }
        return q
    }

    private static func read(_ account: String) -> Data? {
        if mock { return try? Data(contentsOf: mockFile(account)) }
        for dp in [true, false] {
            var q = base(account, dataProtection: dp)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data { return d }
        }
        return nil
    }

    private static func write(_ account: String, _ data: Data) -> Bool {
        if mock {
            let f = mockFile(account)
            try? FileManager.default.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard (try? data.write(to: f, options: .atomic)) != nil else { return false }
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: f.path)
            return true
        }
        delete(account)
        for dp in [true, false] {
            var add = base(account, dataProtection: dp)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            add[kSecAttrLabel as String] = "Melon sync key"
            let s = SecItemAdd(add as CFDictionary, nil)
            if s == errSecSuccess { return true }
            // No application identifier (a development build): the data-protection keychain refuses; use the login one.
            if s != errSecMissingEntitlement { NSLog("[Melon] vault keychain write failed: %d", s) }
        }
        return false
    }

    private static func delete(_ account: String) {
        if mock { try? FileManager.default.removeItem(at: mockFile(account)); return }
        for dp in [true, false] { SecItemDelete(base(account, dataProtection: dp) as CFDictionary) }
    }
}
