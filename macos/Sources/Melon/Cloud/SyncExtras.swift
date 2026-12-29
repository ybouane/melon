import CryptoKit
import Foundation
import MelonVault
import Security
import SwiftUI

/// The records CloudSync carries beyond Spaces, folders and tabs: recent history, each profile's extensions, and
/// passwords. They only sync once the server lists their collections (an older server ignores them).
///
/// Like every record they're sealed with the account keyring (docs/SYNC-E2E.md), and their ids are keyed hashes of
/// their natural keys (`Vault.opaqueId`), which travel inside the encrypted data:
/// - history: the last 500 visits from the past 30 days, one record per profile and URL (`<profile>\n<url>`; visits from
///   before history was per profile: the URL alone, no profileId). Visits from other devices are merged into the
///   profile they name; clearing history isn't carried over.
/// - extensions: per profile (`<profileId>:<extensionId>`), so profiles never share extensions. A profile's list is
///   read while its Space is active, and only profiles read this run are compared, so a profile that isn't loaded
///   never looks like it lost its extensions. Missing Web Store extensions are installed when their Space is opened.
/// - passwords: one record per login (`<profile>\n<origin>\n<username>`). The sync state on disk keeps a login without
///   its password (see `VaultLogic.storedForm`).
///
/// Every device's Default profile has an id of its own, so records name it "default" (as Windows, Linux and iOS do);
/// other profiles keep their id, which is the Space's for a Space with its own profile.
@MainActor
final class SyncExtras: ObservableObject {
    static let shared = SyncExtras()
    static let collections: Set<String> = ["history", "extensions", "passwords"]

    weak var browser: BrowserModel?
    weak var model: AppModel?
    /// Asks CloudSync to look for changes again (a password or extension list arrived).
    var onChange: (() -> Void)?

    nonisolated static func historyKey(profile wire: String?, url: String) -> String { wire.map { "\($0)\n\(url)" } ?? url }

    /// A synced visit as this Mac keeps it; nil for one that doesn't come in (not a web address, or a profile whose
    /// Spaces don't sync).
    nonisolated static func syncedVisit(_ d: [String: Any], defaultId: String, excluded: Set<String>) -> LinkEntry? {
        guard let url = d["url"] as? String, CloudSync.isSyncableURL(url) else { return nil }
        let profile = (d["profileId"] as? String).map { localProfile($0, defaultId: defaultId) }
        if let profile, excluded.contains(profile) { return nil }
        return LinkEntry(url: url, title: d["title"] as? String ?? url, faviconURL: nil,
                         date: (d["date"] as? Double) ?? Double(d["date"] as? Int ?? 0), visitCount: d["visits"] as? Int,
                         profile: profile)
    }

    // MARK: The Default profile

    /// This Mac's Default profile (nil until the Core answers: passwords and extensions wait for it).
    private var defaultProfileId: String?
    private var waiting: [(String, String, [String: Any]?, [String: Any]?)] = []
    private var readingDefault = false

    nonisolated static func wireProfile(_ profile: String, defaultId: String) -> String { profile == defaultId ? "default" : profile }
    nonisolated static func localProfile(_ profile: String, defaultId: String) -> String { profile == "default" ? defaultId : profile }

    private func readDefaultProfile() {
        guard defaultProfileId == nil, !readingDefault, let client = model?.client else { return }
        readingDefault = true
        Task { @MainActor in
            let list = await client.tryCall("profiles.list", params: [:], as: [ProfileInfo].self) ?? []
            readingDefault = false
            guard let id = (list.first { $0.name == "Default" } ?? list.first)?.id else { return }
            defaultProfileId = id
            for (col, rid, data, previous) in waiting { apply(col: col, id: rid, data: data, previous: previous) }
            waiting = []
            finishApply()
            onChange?()
        }
    }

    // MARK: Snapshot

    /// Records for the collections the server supports, and a test for which existing records this snapshot speaks for
    /// (records it doesn't cover are never read as deleted).
    func snapshot(server: Set<String>, keyring: Keyring) -> (records: [String: String], covers: (String, [String: Any]?) -> Bool) {
        var out: [String: String] = [:]
        var coveredProfiles: Set<String> = []
        readDefaultProfile()
        let defaultId = defaultProfileId ?? ""
        let excluded = excludedProfiles()
        let history = server.contains("history"), exts = server.contains("extensions") && !defaultId.isEmpty
        let pw = server.contains("passwords") && passwordsReady && !defaultId.isEmpty
        func rid(_ col: String, _ natural: String) -> String? { VaultLogic.recordId(keyring, collection: col, naturalKey: natural) }

        if history, let items = browser?.history?.items {
            let since = Date().timeIntervalSince1970 - 30 * 86_400
            for e in items.prefix(500) where e.date >= since {
                // A profile's visits wait for the Default profile's id, which names it on other devices.
                if let p = e.profile, defaultId.isEmpty || excluded.contains(p) { continue }
                let wire = e.profile.map { Self.wireProfile($0, defaultId: defaultId) }
                guard let id = rid("history", Self.historyKey(profile: wire, url: e.url)) else { continue }
                var d: [String: Any] = ["url": e.url, "title": e.title, "date": Int(e.date)]
                if let wire { d["profileId"] = wire }
                if let v = e.visitCount { d["visits"] = v }
                out["history/\(id)"] = CloudSync.canonical(d)
            }
        }
        if exts {
            for (profile, list) in extensionsByProfile where !excluded.contains(profile) {
                coveredProfiles.insert(profile)
                let wire = Self.wireProfile(profile, defaultId: defaultId)
                for (ext, name) in list {
                    guard let id = rid("extensions", "\(wire):\(ext)") else { continue }
                    out["extensions/\(id)"] = CloudSync.canonical(["profileId": wire, "extId": ext, "name": name])
                }
            }
        }
        if pw {
            for (profile, logins) in passwordsByProfile where !excluded.contains(profile) {
                let wire = Self.wireProfile(profile, defaultId: defaultId)
                for l in logins {
                    guard let id = rid("passwords", VaultLogic.passwordNaturalKey(profile: wire, origin: l.origin, username: l.username))
                    else { continue }
                    seenPasswords.insert(id)
                    out["passwords/\(id)"] = CloudSync.canonical(["profileId": wire, "origin": l.origin, "username": l.username,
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
                guard exts, let wire = data?["profileId"] as? String, let ext = data?["extId"] as? String else { return false }
                let profile = Self.localProfile(wire, defaultId: defaultId)
                return coveredProfiles.contains(profile) && self.seenHere[profile]?.contains(ext) == true
            case "passwords":
                // Gone only if this Mac had it, and not because its Space's sync was switched off.
                if let wire = data?["profileId"] as? String, excluded.contains(Self.localProfile(wire, defaultId: defaultId)) { return false }
                return pw && self.seenPasswords.contains(id)
            default: return false
            }
        }
        refreshPasswordsIfStale(server: server)
        return (out, covers)
    }

    // MARK: Applying remote changes

    func apply(col: String, id: String, data: [String: Any]?, previous: [String: Any]?) {
        if defaultProfileId == nil, col != "history" || data?["profileId"] != nil {
            waiting.append((col, id, data, previous))
            readDefaultProfile()
            return
        }
        let defaultId = defaultProfileId ?? ""
        switch col {
        case "history":
            // A trimmed or cleared visit stays here; only web addresses come in.
            guard let d = data, let e = Self.syncedVisit(d, defaultId: defaultId, excluded: excludedProfiles()) else { return }
            pendingHistory.append(e)
        case "extensions":
            let d = data ?? previous
            guard let wire = d?["profileId"] as? String, let ext = d?["extId"] as? String else { return }
            let profile = Self.localProfile(wire, defaultId: defaultId)
            if data != nil { pendingInstalls[profile, default: []].insert(ext); pendingRemovals[profile]?.remove(ext); extensionNames[ext] = d?["name"] as? String }
            else { pendingRemovals[profile, default: []].insert(ext); pendingInstalls[profile]?.remove(ext) }
            applyExtensionChanges()
        case "passwords":
            // Before the vault (the one merge a first device does), records are `{v:1, box}` under the old password sync key.
            let login = data.flatMap { d in d["box"] is String ? Self.openLegacy(d) : d }
            if let p = login {
                guard let wire = p["profileId"] as? String, let origin = p["origin"] as? String else { return }
                let profile = Self.localProfile(wire, defaultId: defaultId)
                let entry = ["origin": origin, "username": p["username"] as? String ?? "", "password": p["password"] as? String ?? "",
                             "blocked": (p["blocked"] as? Bool ?? false) ? "1" : "0"]
                _ = EngineBridge.shared.engine?.importPasswords?([entry], intoProfileId: profile)
            } else if data == nil, let p = previous.flatMap({ $0["box"] is String ? Self.openLegacy($0) : $0 }),
                      let wire = p["profileId"] as? String, let origin = p["origin"] as? String {
                EngineBridge.shared.engine?.removePasswords?([["origin": origin, "username": p["username"] as? String ?? "",
                                                               "blocked": (p["blocked"] as? Bool ?? false) ? "1" : "0"]],
                                                             fromProfileId: Self.localProfile(wire, defaultId: defaultId))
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
        for id in pendingInstalls[activeProfile] ?? [] where !have.contains(id) { offerInstall(id, profile: activeProfile) }
        for id in pendingRemovals[activeProfile] ?? [] where have.contains(id) { engine.removeExtension(id) }
        pendingInstalls[activeProfile] = nil
        pendingRemovals[activeProfile] = nil
    }

    // MARK: Confirming synced installs

    /// An extension another device added is only installed once the person says so. Declining is remembered here and
    /// says nothing to the other devices (only extensions this Mac has had can be sent as removed).
    private var extensionNames: [String: String] = [:]
    private var asked: Set<String> = []
    private var declinedFile: URL { AppPaths.support.appendingPathComponent("sync/declined-extensions.json") }
    private var declined: Set<String> {
        get { (try? Data(contentsOf: declinedFile)).flatMap { try? JSONDecoder().decode(Set<String>.self, from: $0) } ?? [] }
        set {
            try? FileManager.default.createDirectory(at: declinedFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let d = try? JSONEncoder().encode(newValue) { try? d.write(to: declinedFile, options: .atomic) }
        }
    }

    private func offerInstall(_ ext: String, profile: String) {
        let key = "\(profile):\(ext)"
        guard !declined.contains(key), asked.insert(key).inserted else { return }
        let panel = "sync-ext:\(key)"
        let name = extensionNames[ext] ?? ext
        ApprovalPanels.show(id: panel, ApprovalCard(
            icon: "puzzlepiece.extension", title: t("Add “{name}” from another of your devices?", ["name": name]),
            subtitle: t("Extensions can read and change what you do on websites."), approveTitle: t("Add"),
            approve: {
                EngineBridge.shared.engine?.installExtension(fromWebStoreId: ext)
                ApprovalPanels.dismiss(id: panel)
            },
            decline: { [weak self] in
                self?.declined.insert(key)
                ApprovalPanels.dismiss(id: panel)
            },
            close: { ApprovalPanels.dismiss(id: panel, byUser: true) }, approveOnReturn: false) {
                Text(t("Extension ID: {ext}", ["ext": ext])).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(DialogTheme.label)
            })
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

    /// Every profile a synced Space uses (its own id unless it shares another profile), plus the default one.
    private func knownProfiles() -> [String] {
        var set: Set<String> = []
        if let id = defaultProfileId { set.insert(id) }
        for s in model?.spaces ?? [] where s.isSynced { set.insert(SpaceProfiles.map[s.id] ?? s.id) }
        return set.sorted()
    }

    /// Profiles only Spaces with sync switched off use: their passwords and extensions stay on this Mac.
    private func excludedProfiles() -> Set<String> {
        let spaces = model?.spaces ?? []
        let synced = Set(spaces.filter(\.isSynced).map { SpaceProfiles.map[$0.id] ?? $0.id })
        return Set(spaces.map { SpaceProfiles.map[$0.id] ?? $0.id }).subtracting(synced)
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
