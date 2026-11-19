import CryptoKit
import Foundation
import MelonVault
import Security

/// The records CloudSync carries beyond Spaces, folders and tabs: recent history, each profile's extensions, and
/// passwords. They only sync once the server lists their collections (an older server ignores them).
///
/// Like every record they're sealed with the account keyring (docs/SYNC-E2E.md), and their ids are keyed hashes of
/// their natural keys (`Vault.opaqueId`), which travel inside the encrypted data:
/// - history: the last 500 visits from the past 30 days, one record per URL. Visits from other Macs are merged in;
///   clearing history isn't carried over.
/// - extensions: per profile (`<profileId>:<extensionId>`), so profiles never share extensions. A profile's list is
///   read while its Space is active, and only profiles read this run are compared, so a profile that isn't loaded
///   never looks like it lost its extensions. Missing Web Store extensions are installed when their Space is opened.
/// - passwords: one record per login (`<profile>\n<origin>\n<username>`). The sync state on disk keeps a login without
///   its password (see `VaultLogic.storedForm`).
@MainActor
final class SyncExtras: ObservableObject {
    static let shared = SyncExtras()
    static let collections: Set<String> = ["history", "extensions", "passwords"]

    weak var browser: BrowserModel?
    weak var model: AppModel?
    /// Asks CloudSync to look for changes again (a password or extension list arrived).
    var onChange: (() -> Void)?

    // MARK: Snapshot

    /// Records for the collections the server supports, and a test for which existing records this snapshot speaks for
    /// (records it doesn't cover are never read as deleted).
    func snapshot(server: Set<String>, keyring: Keyring) -> (records: [String: String], covers: (String, [String: Any]?) -> Bool) {
        var out: [String: String] = [:]
        var coveredProfiles: Set<String> = []
        let history = server.contains("history"), exts = server.contains("extensions")
        let pw = server.contains("passwords") && passwordsReady
        func rid(_ col: String, _ natural: String) -> String? { VaultLogic.recordId(keyring, collection: col, naturalKey: natural) }

        if history, let items = browser?.history?.items {
            let since = Date().timeIntervalSince1970 - 30 * 86_400
            for e in items.prefix(500) where e.date >= since {
                guard let id = rid("history", e.url) else { continue }
                var d: [String: Any] = ["url": e.url, "title": e.title, "date": Int(e.date)]
                if let v = e.visitCount { d["visits"] = v }
                out["history/\(id)"] = CloudSync.canonical(d)
            }
        }
        if exts {
            for (profile, list) in extensionsByProfile {
                coveredProfiles.insert(profile)
                for (ext, name) in list {
                    guard let id = rid("extensions", "\(profile):\(ext)") else { continue }
                    out["extensions/\(id)"] = CloudSync.canonical(["profileId": profile, "extId": ext, "name": name])
                }
            }
        }
        if pw {
            for (profile, logins) in passwordsByProfile {
                for l in logins {
                    guard let id = rid("passwords", VaultLogic.passwordNaturalKey(profile: profile, origin: l.origin, username: l.username))
                    else { continue }
                    seenPasswords.insert(id)
                    out["passwords/\(id)"] = CloudSync.canonical(["profileId": profile, "origin": l.origin, "username": l.username,
                                                                   "password": l.password, "blocked": l.blocked])
                }
            }
        }
        let covers: (String, [String: Any]?) -> Bool = { key, data in
            let (col, id) = CloudSync.split(key)
            switch col {
            case "history": return false   // never sent as deleted: Macs keep different recent visits
            case "extensions":
                // Gone only if this Mac had it: one still installing (or that can't install here) isn't a removal.
                guard exts, let profile = data?["profileId"] as? String, let ext = data?["extId"] as? String,
                      coveredProfiles.contains(profile) else { return false }
                return self.seenHere[profile]?.contains(ext) == true
            case "passwords": return pw && self.seenPasswords.contains(id)   // gone only if this Mac had it
            default: return false
            }
        }
        refreshPasswordsIfStale(server: server)
        return (out, covers)
    }

    // MARK: Applying remote changes

    func apply(col: String, id: String, data: [String: Any]?, previous: [String: Any]?) {
        switch col {
        case "history":
            guard let d = data, let url = d["url"] as? String else { return }   // a trimmed or cleared visit stays here
            let e = LinkEntry(url: url, title: d["title"] as? String ?? url, faviconURL: nil,
                              date: (d["date"] as? Double) ?? Double(d["date"] as? Int ?? 0), visitCount: d["visits"] as? Int)
            pendingHistory.append(e)
        case "extensions":
            let d = data ?? previous
            guard let profile = d?["profileId"] as? String, let ext = d?["extId"] as? String else { return }
            if data != nil { pendingInstalls[profile, default: []].insert(ext); pendingRemovals[profile]?.remove(ext) }
            else { pendingRemovals[profile, default: []].insert(ext); pendingInstalls[profile]?.remove(ext) }
            applyExtensionChanges()
        case "passwords":
            // Before the vault (the one merge a first device does), records are `{v:1, box}` under the old password sync key.
            let login = data.flatMap { d in d["box"] is String ? Self.openLegacy(d) : d }
            if let p = login {
                guard let profile = p["profileId"] as? String, let origin = p["origin"] as? String else { return }
                let entry = ["origin": origin, "username": p["username"] as? String ?? "", "password": p["password"] as? String ?? "",
                             "blocked": (p["blocked"] as? Bool ?? false) ? "1" : "0"]
                _ = EngineBridge.shared.engine?.importPasswords?([entry], intoProfileId: profile)
            } else if data == nil, let p = previous.flatMap({ $0["box"] is String ? Self.openLegacy($0) : $0 }),
                      let profile = p["profileId"] as? String, let origin = p["origin"] as? String {
                EngineBridge.shared.engine?.removePasswords?([["origin": origin, "username": p["username"] as? String ?? "",
                                                               "blocked": (p["blocked"] as? Bool ?? false) ? "1" : "0"]],
                                                             fromProfileId: profile)
            }
            passwordsFetchedAt = .distantPast   // read the store again so the snapshot matches
        default: break
        }
    }

    /// Visits merged in one go after a pull (merging one at a time would rewrite the history file per visit).
    private var pendingHistory: [LinkEntry] = []
    func finishApply() {
        if !pendingHistory.isEmpty { _ = browser?.history?.merge(pendingHistory); pendingHistory = [] }
    }

    // MARK: Extensions

    /// Extension ids and names per profile, read while that profile is the active one.
    private var extensionsByProfile: [String: [(String, String)]] = [:]
    private var pendingInstalls: [String: Set<String>] = [:]
    private var pendingRemovals: [String: Set<String>] = [:]
    /// Extensions this Mac has had installed, per profile, this run.
    private var seenHere: [String: Set<String>] = [:]
    private(set) var activeProfile = "default"

    /// The active Space's profile changed, or its extensions did: re-read its list and act on queued changes.
    func extensionsChanged(activeProfile pid: String) {
        activeProfile = pid
        guard let engine = EngineBridge.shared.engine else { return }
        let list = engine.listExtensions().compactMap { d -> (String, String)? in
            guard let id = d["id"] as? String else { return nil }
            return (id, d["name"] as? String ?? id)
        }
        let before = extensionsByProfile[pid].map { $0.map(\.0) }
        extensionsByProfile[pid] = list
        seenHere[pid, default: []].formUnion(list.map(\.0))
        applyExtensionChanges()
        if before != list.map(\.0) { onChange?() }
    }

    private func applyExtensionChanges() {
        guard let engine = EngineBridge.shared.engine, let have = extensionsByProfile[activeProfile].map({ Set($0.map(\.0)) }) else { return }
        for id in pendingInstalls[activeProfile] ?? [] where !have.contains(id) { engine.installExtension(fromWebStoreId: id) }
        for id in pendingRemovals[activeProfile] ?? [] where have.contains(id) { engine.removeExtension(id) }
        pendingInstalls[activeProfile] = nil
        pendingRemovals[activeProfile] = nil
    }

    // MARK: Passwords

    struct Login: Equatable { var origin, username, password: String; var blocked: Bool }
    private var passwordsByProfile: [String: [Login]] = [:]
    private var passwordsReady = false
    /// Password records this Mac's store has had this run (only those can be sent as deleted).
    private var seenPasswords: Set<String> = []
    private var passwordsFetchedAt = Date.distantPast
    private var fetching = false

    /// Read every profile's saved logins about once a minute (Chrome's store has no change feed Melon can use here).
    private func refreshPasswordsIfStale(server: Set<String>) {
        guard server.contains("passwords"), !fetching,
              Date().timeIntervalSince(passwordsFetchedAt) > 60, let engine = EngineBridge.shared.engine,
              engine.exportPasswords != nil else { return }
        fetching = true
        passwordsFetchedAt = Date()
        let profiles = knownProfiles()
        var result: [String: [Login]] = [:]
        var left = profiles.count
        for p in profiles {
            engine.exportPasswords?(forProfileId: p) { [weak self] list in
                DispatchQueue.main.async {
                    guard let self else { return }
                    result[p] = list.compactMap { d in
                        guard let o = d["origin"] as? String else { return nil }
                        return Login(origin: o, username: d["username"] as? String ?? "", password: d["password"] as? String ?? "",
                                     blocked: d["blocked"] as? String == "1")
                    }
                    left -= 1
                    guard left == 0 else { return }
                    self.fetching = false
                    let changed = result != self.passwordsByProfile || !self.passwordsReady
                    self.passwordsByProfile = result
                    self.passwordsReady = true
                    if changed { self.onChange?() }
                }
            }
        }
    }

    /// Every profile a Space uses (its own id unless it shares another profile), plus the default one.
    private func knownProfiles() -> [String] {
        var set: Set<String> = ["default"]
        for s in model?.spaces ?? [] { set.insert(SpaceProfiles.map[s.id] ?? s.id) }
        return set.sorted()
    }

    /// Read the stores again on the next snapshot (a record must be re-sealed from the store).
    func refreshPasswordsSoon() { passwordsFetchedAt = .distantPast }

    // MARK: The old password sync key (migration only)

    // Before vault v1, passwords synced sealed with a key of their own (Keychain `surf.melon.sync` /
    // `password-sync-key`, in iCloud Keychain when available). The first upgraded Mac opens the old records with it
    // once, before it sets up the vault; then every Mac deletes it.

    private static let keyService = "surf.melon.sync"
    private static let keyAccount = "password-sync-key"
    private static var mock: Bool { ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" }
    private static var mockKeyFile: URL { AppPaths.support.appendingPathComponent("cloud/password-sync-key") }

    private static var legacyQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService,
         kSecAttrAccount as String: keyAccount, kSecAttrSynchronizable as String: kSecAttrSynchronizableAny]
    }

    /// Read at most once per run (a miss is remembered too: no repeated keychain lookups).
    private static var legacyKeyCache: SymmetricKey??
    private static var legacyKey: SymmetricKey? {
        if let c = legacyKeyCache { return c }
        var data: Data?
        if mock { data = try? Data(contentsOf: mockKeyFile) }
        else {
            var q = legacyQuery
            q[kSecReturnData as String] = true
            var out: CFTypeRef?
            if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess { data = out as? Data }
        }
        let k = data.flatMap { $0.count == 32 ? SymmetricKey(data: $0) : nil }
        legacyKeyCache = .some(k)
        return k
    }

    /// The vault holds the passwords now: the old key goes (here and, through iCloud Keychain, on other Macs).
    static func forgetLegacyKey() {
        legacyKeyCache = .some(nil)
        if mock { try? FileManager.default.removeItem(at: mockKeyFile) } else { SecItemDelete(legacyQuery as CFDictionary) }
    }

    /// A pre-vault `{v:1, box}` password record opened with the old key; nil without the key or when it doesn't open.
    static func openLegacy(_ d: [String: Any]) -> [String: Any]? {
        guard let box = d["box"] as? String, let key = legacyKey, let plain = open(box, key: key) else { return nil }
        return CloudSync.object(plain)
    }

    /// AES-GCM, as the old password sync sealed (`combined` = nonce ‖ ciphertext ‖ tag, base64).
    static func open(_ box: String, key: SymmetricKey) -> String? {
        guard let d = Data(base64Encoded: box), let sb = try? AES.GCM.SealedBox(combined: d),
              let plain = try? AES.GCM.open(sb, using: key) else { return nil }
        return String(data: plain, encoding: .utf8)
    }
}
