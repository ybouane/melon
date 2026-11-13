import CryptoKit
import Foundation
import Security

/// The records CloudSync carries beyond Spaces, folders and tabs: recent history, each profile's extensions, and
/// passwords. They only sync once the server lists their collections (an older server ignores them).
///
/// - history: the last 500 visits from the past 30 days, one record per URL. Visits from other Macs are merged in;
///   clearing history isn't carried over.
/// - extensions: per profile (`<profileId>:<extensionId>`), so profiles never share extensions. A profile's list is
///   read while its Space is active, and only profiles read this run are compared, so a profile that isn't loaded
///   never looks like it lost its extensions. Missing Web Store extensions are installed when their Space is opened.
/// - passwords: end-to-end encrypted. The key never leaves the user's devices: it lives in the Keychain (in iCloud
///   Keychain when the build may use it) and can be copied to another Mac from Settings ▸ Account. Record ids are
///   HMACs, and the encryption is deterministic for a given login, so an unchanged login is never re-uploaded.
@MainActor
final class SyncExtras: ObservableObject {
    static let shared = SyncExtras()
    static let collections: Set<String> = ["history", "extensions", "passwords"]

    weak var browser: BrowserModel?
    weak var model: AppModel?
    /// Asks CloudSync to look for changes again (a password or extension list arrived).
    var onChange: (() -> Void)?

    // MARK: Snapshot

    /// Records for the collections the server supports, and a test for which existing keys this snapshot speaks for
    /// (keys it doesn't cover are never read as deleted).
    func snapshot(server: Set<String>) -> (records: [String: String], covers: (String) -> Bool) {
        var out: [String: String] = [:]
        var coveredProfiles: Set<String> = []
        let history = server.contains("history"), exts = server.contains("extensions")
        let pw = server.contains("passwords") && passwordsReady && keyState == .ready

        if history, let items = browser?.history?.items {
            let since = Date().timeIntervalSince1970 - 30 * 86_400
            for e in items.prefix(500) where e.date >= since {
                var d: [String: Any] = ["url": e.url, "title": e.title, "date": Int(e.date)]
                if let v = e.visitCount { d["visits"] = v }
                out["history/\(Self.hex(Insecure.SHA1.hash(data: Data(e.url.utf8))).prefix(32))"] = CloudSync.canonical(d)
            }
        }
        if exts {
            for (profile, list) in extensionsByProfile {
                coveredProfiles.insert(profile)
                for (id, name) in list {
                    out["extensions/\(profile):\(id)"] = CloudSync.canonical(["profileId": profile, "extId": id, "name": name])
                }
            }
        }
        if pw, let key = syncKey {
            for (profile, logins) in passwordsByProfile {
                for l in logins {
                    let plain: [String: Any] = ["profileId": profile, "origin": l.origin, "username": l.username,
                                                "password": l.password, "blocked": l.blocked]
                    guard let box = Self.seal(CloudSync.canonical(plain), key: key) else { continue }
                    let rid = Self.recordId(profile: profile, origin: l.origin, username: l.username, key: key)
                    seenPasswords.insert(rid)
                    out["passwords/\(rid)"] = CloudSync.canonical(["v": 1, "box": box])
                }
            }
        }
        let covers: (String) -> Bool = { key in
            let (col, id) = CloudSync.split(key)
            switch col {
            case "history": return false   // never sent as deleted: Macs keep different recent visits
            case "extensions":
                // Gone only if this Mac had it: one still installing (or that can't install here) isn't a removal.
                let parts = id.split(separator: ":", maxSplits: 1).map(String.init)
                guard exts, parts.count == 2, coveredProfiles.contains(parts[0]) else { return false }
                return self.seenHere[parts[0]]?.contains(parts[1]) == true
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
            guard let key = syncKey else { if data != nil { keyState = .needsKey }; return }
            if let box = data?["box"] as? String {
                guard let plain = Self.open(box, key: key), let p = CloudSync.object(plain),
                      let profile = p["profileId"] as? String, let origin = p["origin"] as? String else {
                    keyState = .needsKey   // sealed with another key: this Mac needs the key from the others
                    return
                }
                let entry = ["origin": origin, "username": p["username"] as? String ?? "", "password": p["password"] as? String ?? "",
                             "blocked": (p["blocked"] as? Bool ?? false) ? "1" : "0"]
                _ = EngineBridge.shared.engine?.importPasswords?([entry], intoProfileId: profile)
            } else if let box = previous?["box"] as? String, let plain = Self.open(box, key: key), let p = CloudSync.object(plain),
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

    /// The first pull finished: decide about the password key (see `keyState`).
    func pulledOnce(server: Set<String>, havePasswordRecords: Bool) {
        guard server.contains("passwords"), keyState == .unknown else { return }
        if syncKey != nil { keyState = .ready }
        else if !havePasswordRecords { syncKey = Self.makeKey(); keyState = syncKey == nil ? .unknown : .ready }
        else { keyState = .needsKey }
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

    enum KeyState { case unknown, ready, needsKey }
    /// `needsKey`: other Macs sync passwords with a key this one doesn't have; passwords wait until it's entered.
    @Published private(set) var keyState: KeyState = .unknown

    /// Read every profile's saved logins about once a minute (Chrome's store has no change feed Melon can use here).
    private func refreshPasswordsIfStale(server: Set<String>) {
        guard server.contains("passwords"), keyState == .ready, !fetching,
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

    // MARK: Key

    private static let keyService = "surf.melon.sync"
    private static let keyAccount = "password-sync-key"

    var syncKey: SymmetricKey? {
        get { Self.readKey() }
        set {
            Self.deleteKey()
            if let k = newValue { Self.storeKey(k) }
        }
    }

    /// The key as text to paste on another Mac.
    var exportedKey: String? { syncKey.map { $0.withUnsafeBytes { Data($0).base64EncodedString() } } }

    /// Use the key copied from another Mac. False when it doesn't look like a key.
    func importKey(_ text: String) -> Bool {
        guard let d = Data(base64Encoded: text.trimmingCharacters(in: .whitespacesAndNewlines)), d.count == 32 else { return false }
        syncKey = SymmetricKey(data: d)
        keyState = .ready
        passwordsFetchedAt = .distantPast
        onChange?()
        return true
    }

    private static func makeKey() -> SymmetricKey? {
        let k = SymmetricKey(size: .bits256)
        storeKey(k)
        return readKey() == nil ? nil : k
    }

    private static func query(synchronizable: Bool) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: keyService,
         kSecAttrAccount as String: keyAccount,
         kSecAttrSynchronizable as String: synchronizable ? kCFBooleanTrue! : kSecAttrSynchronizableAny]
    }

    private static func readKey() -> SymmetricKey? {
        var q = query(synchronizable: false)
        q[kSecReturnData as String] = true
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data, d.count == 32 else { return nil }
        return SymmetricKey(data: d)
    }

    /// In iCloud Keychain when this build may use it (it then reaches the user's other Macs by itself), else locally.
    private static func storeKey(_ k: SymmetricKey) {
        let data = k.withUnsafeBytes { Data($0) }
        var q = query(synchronizable: true)
        q[kSecValueData as String] = data
        q[kSecAttrLabel as String] = "Melon password sync key"
        if SecItemAdd(q as CFDictionary, nil) != errSecSuccess {
            q[kSecAttrSynchronizable as String] = kCFBooleanFalse
            SecItemAdd(q as CFDictionary, nil)
        }
    }

    private static func deleteKey() { SecItemDelete(query(synchronizable: false) as CFDictionary) }

    // MARK: Crypto

    static func recordId(profile: String, origin: String, username: String, key: SymmetricKey) -> String {
        hex(HMAC<SHA256>.authenticationCode(for: Data("\(profile)\n\(origin)\n\(username)".utf8), using: key))
    }

    /// AES-GCM with a nonce derived from the content, so the same login always encrypts to the same box.
    static func seal(_ plain: String, key: SymmetricKey) -> String? {
        let mac = Data(HMAC<SHA256>.authenticationCode(for: Data(("nonce\n" + plain).utf8), using: key))
        guard let nonce = try? AES.GCM.Nonce(data: mac.prefix(12)),
              let box = try? AES.GCM.seal(Data(plain.utf8), using: key, nonce: nonce).combined else { return nil }
        return box.base64EncodedString()
    }

    static func open(_ box: String, key: SymmetricKey) -> String? {
        guard let d = Data(base64Encoded: box), let sb = try? AES.GCM.SealedBox(combined: d),
              let plain = try? AES.GCM.open(sb, using: key) else { return nil }
        return String(data: plain, encoding: .utf8)
    }

    private static func hex<D: Sequence>(_ bytes: D) -> String where D.Element == UInt8 { bytes.map { String(format: "%02x", $0) }.joined() }
}
