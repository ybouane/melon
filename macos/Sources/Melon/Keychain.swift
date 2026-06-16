import Foundation
import Security

/// macOS Keychain helper (PLAN.md §2.5, §16). The native shell is the only stably-signed process, so it
/// owns the keychain: it holds a single random MASTER KEY and hands it to the Core at spawn, which uses it
/// to encrypt the on-disk secret blob (VS Code's `safeStorage` envelope model — see core/secrets-store.ts).
/// We store one generic-password item; the value is a 32-byte key, base64-encoded. The stable self-signed
/// dev identity (and the Developer ID identity in release) keeps the item's ACL valid across rebuilds, so
/// macOS doesn't re-prompt on every launch.
enum Keychain {
    private static let service = "com.melon.secrets"
    private static let account = "master-key"

    /// Read the existing master key, or create + store a fresh 32-byte one. Returns it base64-encoded for
    /// passing to the Core via the `MELON_SECRET_KEY` env var. Returns nil only if the keychain is
    /// unavailable (e.g. an unsigned binary on a locked keychain) — the Core then falls back to a 0600 file.
    static func masterKeyBase64() -> String? {
        if let existing = read() { return existing.base64EncodedString() }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let key = Data(bytes)
        return store(key) ? key.base64EncodedString() : nil
    }

    private static func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func read() -> Data? {
        var q = baseQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        return status == errSecSuccess ? (out as? Data) : nil
    }

    @discardableResult
    private static func store(_ data: Data) -> Bool {
        var add = baseQuery()
        add[kSecValueData as String] = data
        // Available after the first unlock (so a background-launched Core can read it), this device only.
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecDuplicateItem {
            return SecItemUpdate(baseQuery() as CFDictionary,
                                 [kSecValueData as String: data] as CFDictionary) == errSecSuccess
        }
        return status == errSecSuccess
    }
}
