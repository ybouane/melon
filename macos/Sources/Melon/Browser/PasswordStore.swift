import Foundation
import CryptoKit
import Security

/// A login from Melon's LEGACY Keychain-backed store (pre-Chrome-engine). Read-only now: it exists only so
/// `PasswordMigration` can import these into Chrome's login database.
struct Credential: Codable, Identifiable, Equatable {
    var id: String { origin + "\u{1}" + username }
    var origin: String
    var username: String
    var password: String
    var updated: Double
}

/// Read-only reader for the legacy store (AES-GCM blob in `passwords.dat`, key in the macOS Keychain, plus the
/// "never save" origins list). Chrome's own password manager (engine) is the single source of truth now;
/// this is used once by `PasswordMigration` and never written to.
enum LegacyPasswordStore {
    static let file = AppPaths.support.appendingPathComponent("passwords.dat")
    static let neverFile = AppPaths.support.appendingPathComponent("passwords-never.json")
    // Its old name on purpose: this reader exists only to find the item a pre-2026 Melon saved under it.
    private static let keyService = "com.melon.browser.passwords"
    private static let keyAccount = "master-key-v1"

    static var exists: Bool {
        FileManager.default.fileExists(atPath: file.path) || FileManager.default.fileExists(atPath: neverFile.path)
    }

    /// Decrypt the saved logins. Reads the Keychain only when a blob exists (a user who never saved a
    /// password is never prompted). Call off the main thread: the Keychain read can block on an ACL prompt.
    static func load() -> (items: [Credential], never: [String]) {
        var items: [Credential] = []
        if let blob = try? Data(contentsOf: file), !blob.isEmpty, let key = keychainRead().map({ SymmetricKey(data: $0) }),
           let box = try? AES.GCM.SealedBox(combined: blob),
           let plain = Log.attempt("legacy password decrypt", { try AES.GCM.open(box, using: key) }) {
            items = Log.attempt("legacy password decode") { try JSONDecoder().decode([Credential].self, from: plain) } ?? []
        }
        let never = (try? Data(contentsOf: neverFile)).flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? []
        return (items, never)
    }

    private static func keychainRead() -> Data? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keyService,
            kSecAttrAccount as String: keyAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? (out as? Data) : nil
    }
}
