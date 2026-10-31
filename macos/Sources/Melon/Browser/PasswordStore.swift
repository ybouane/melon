import Foundation
import CryptoKit
import Security

/// A saved website login (PLAN.md §6C "password manager"). Scoped by `origin` (scheme://host[:port]),
/// matching how a browser fills credentials per security origin.
struct Credential: Codable, Identifiable, Equatable {
    var id: String { origin + "\u{1}" + username }
    var origin: String
    var username: String
    var password: String
    var updated: Double
}

/// Melon's password manager. Credentials are stored ENCRYPTED at rest (AES-GCM) with a 256-bit key kept
/// in the macOS Keychain — the OS-proven secret store — so the on-disk blob is useless without the
/// Keychain (which is itself gated by the login keychain / Secure Enclave). This mirrors how Chromium
/// protects its login DB with an OS-held key, reusing Apple's Keychain rather than rolling our own.
///
/// Autofill + capture run as a content script injected into each page (PasswordAutofill); this type is
/// just the store + the per-site "never save" list. The melon://passwords page renders + manages it.
@MainActor
final class PasswordStore: ObservableObject {
    @Published private(set) var items: [Credential] = []
    /// Origins the user chose "Never save" for — we won't offer to save logins on these.
    private(set) var neverOrigins: Set<String> = []

    private let file = AppPaths.support.appendingPathComponent("passwords.dat")
    private let neverFile = AppPaths.support.appendingPathComponent("passwords-never.json")
    private let keyService = "com.melon.browser.passwords"
    private let keyAccount = "master-key-v1"

    init() { loadNever(); loadAsync() }

    // MARK: - Query

    /// Credentials whose origin matches exactly, most-recently-updated first (the fill order).
    func matches(origin: String) -> [Credential] {
        items.filter { $0.origin == origin }.sorted { $0.updated > $1.updated }
    }
    func isNever(_ origin: String) -> Bool { neverOrigins.contains(origin) }

    // MARK: - Mutate

    /// Upsert a credential (by origin + username). Returns true if anything changed.
    @discardableResult
    func save(origin: String, username: String, password: String) -> Bool {
        guard !origin.isEmpty, !password.isEmpty else { return false }
        if let i = items.firstIndex(where: { $0.origin == origin && $0.username == username }) {
            if items[i].password == password { return false }
            items[i].password = password
            items[i].updated = Date().timeIntervalSince1970
        } else {
            items.append(Credential(origin: origin, username: username, password: password,
                                    updated: Date().timeIntervalSince1970))
        }
        persist()
        return true
    }

    func remove(_ cred: Credential) { items.removeAll { $0.id == cred.id }; persist() }
    func remove(origin: String, username: String) {
        items.removeAll { $0.origin == origin && $0.username == username }; persist()
    }
    func clear() { items = []; persist() }

    func setNever(_ origin: String, _ on: Bool) {
        if on { neverOrigins.insert(origin); items.removeAll { $0.origin == origin } }
        else { neverOrigins.remove(origin) }
        saveNever(); persist()
    }

    // MARK: - Persistence (encrypted)

    private func persist() {
        guard let key = masterKey() else { return }
        do {
            let plain = try JSONEncoder().encode(items)
            let sealed = try AES.GCM.seal(plain, using: key)
            if let combined = sealed.combined { try combined.write(to: file, options: .atomic) }
        } catch { NSLog("[Melon] password persist failed: \(error)") }
    }

    /// Decrypt saved logins OFF the main thread: the Keychain read can block on an ACL prompt and must
    /// never stall window construction (the window must come up first). When there's no blob on disk we
    /// skip the Keychain entirely, so a user who never saved a password is never prompted at launch.
    private func loadAsync() {
        let file = self.file
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self,
                  let blob = try? Data(contentsOf: file), !blob.isEmpty,
                  let key = self.masterKey(),
                  let creds = Self.decrypt(blob, with: key) else { return }
            Task { @MainActor [weak self] in self?.items = creds }
        }
    }

    private nonisolated static func decrypt(_ blob: Data, with key: SymmetricKey) -> [Credential]? {
        guard let box = try? AES.GCM.SealedBox(combined: blob),
              let plain = Log.attempt("password store decrypt", { try AES.GCM.open(box, using: key) }) else { return nil }
        return Log.attempt("password store decode") { try JSONDecoder().decode([Credential].self, from: plain) }
    }

    private func loadNever() {
        guard let data = try? Data(contentsOf: neverFile),
              let list = try? JSONDecoder().decode([String].self, from: data) else { return }
        neverOrigins = Set(list)
    }
    private func saveNever() { Log.attempt("save never-save list") { try JSONEncoder().encode(Array(neverOrigins)).write(to: neverFile, options: .atomic) } }

    // MARK: - Master key (macOS Keychain)

    /// Fetch (or, first run, generate + store) the 256-bit AES key from the login Keychain. `nonisolated`
    /// so `loadAsync` can run it on a background queue (the Keychain call may block on an ACL prompt).
    private nonisolated func masterKey() -> SymmetricKey? {
        if let existing = keychainRead() { return SymmetricKey(data: existing) }
        let key = SymmetricKey(size: .bits256)
        let raw = key.withUnsafeBytes { Data($0) }
        return keychainWrite(raw) ? key : nil
    }

    private nonisolated func keychainRead() -> Data? {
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

    @discardableResult
    private nonisolated func keychainWrite(_ data: Data) -> Bool {
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keyService,
            kSecAttrAccount as String: keyAccount,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemDelete(add as CFDictionary)
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }
}
