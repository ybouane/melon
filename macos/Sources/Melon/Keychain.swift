import Foundation
import Security

/// macOS Keychain helper (PLAN.md §2.5, §16). The native shell is the only stably-signed process, so it
/// owns the keychain: it holds a single random MASTER KEY and hands it to the Core at spawn, which uses it
/// to encrypt the on-disk secret blob (VS Code's `safeStorage` envelope model — see core/secrets-store.ts).
/// We store one generic-password item; the value is a 32-byte key, base64-encoded. The stable self-signed
/// dev identity (and the Developer ID identity in release) keeps the item's ACL valid across rebuilds, so
/// macOS doesn't re-prompt on every launch.
enum Keychain {
    private static let service = "surf.melon.secrets"
    private static let account = "master-key"

    /// Read the existing master key, or create + store a fresh 32-byte one. Returns it base64-encoded for
    /// passing to the Core via the `MELON_SECRET_KEY` env var. Returns nil only if the keychain is
    /// unavailable (e.g. an unsigned binary on a locked keychain) — the Core then falls back to a 0600 file.
    /// Set when `masterKeyBase64()` had to create the key (none existed): the Core may then start its store over.
    private(set) static var createdFreshKey = false

    static func masterKeyBase64() -> String? {
        // Named after the bundle id since 2026-11; carry the key over from its old name first, or every stored secret
        // would become unreadable.
        KeychainRename.move(from: "com.melon.secrets", to: service)
        let (existing, status) = read()
        if let existing { return existing.base64EncodedString() }
        // Only a key that doesn't exist yet is made. A key that can't be read right now (access denied or cancelled
        // at the prompt, keychain locked) must never be replaced: every secret encrypted with it, this Mac's device
        // key for its remote computers among them, would become unreadable for good.
        guard status == errSecItemNotFound else {
            NSLog("%@", "[Melon] keychain: master key unreadable (status \(status)); not replacing it")
            return nil
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let key = Data(bytes)
        guard store(key) else { return nil }
        createdFreshKey = true
        return key.base64EncodedString()
    }

    private static func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func read() -> (Data?, OSStatus) {
        var q = baseQuery()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        return (status == errSecSuccess ? (out as? Data) : nil, status)
    }

    @discardableResult
    private static func store(_ data: Data) -> Bool {
        var add = baseQuery()
        add[kSecValueData as String] = data
        // Available after the first unlock (so a background-launched Core can read it), this device only.
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        // Add only: an existing item is never overwritten (see masterKeyBase64).
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }
}

/// Keychain items were named com.melon.* before the bundle id became surf.melon.browser. Moving one keeps what it holds:
/// each item under the old service is copied to the new service (same account, data and accessibility), then deleted.
/// Nothing happens when there is nothing under the old name; an item already under the new name is left as it is.
enum KeychainRename {
    static func move(from old: String, to new: String) {
        // The macOS keychain can't return several items' data in one query: list them, then read each.
        let find: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: old,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnAttributes as String: true,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(find as CFDictionary, &out) == errSecSuccess, let items = out as? [[String: Any]] else { return }
        for item in items {
            guard let account = item[kSecAttrAccount as String] as? String else { continue }
            let read: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: old,
                kSecAttrAccount as String: account,
                kSecMatchLimit as String: kSecMatchLimitOne,
                kSecReturnData as String: true,
            ]
            var value: CFTypeRef?
            guard SecItemCopyMatching(read as CFDictionary, &value) == errSecSuccess, let data = value as? Data else { continue }
            var add: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: new,
                kSecAttrAccount as String: account,
                kSecValueData as String: data,
            ]
            if let acc = item[kSecAttrAccessible as String] { add[kSecAttrAccessible as String] = acc }
            if let label = item[kSecAttrLabel as String] { add[kSecAttrLabel as String] = label }
            let status = SecItemAdd(add as CFDictionary, nil)
            // Only drop the old item once the new one exists (added now, or already there).
            guard status == errSecSuccess || status == errSecDuplicateItem else { continue }
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: old,
                           kSecAttrAccount as String: account] as CFDictionary)
        }
    }
}
