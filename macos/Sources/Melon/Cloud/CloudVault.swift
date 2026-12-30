import AppKit
import CryptoKit
import Foundation
import MelonVault

// Vault v1 (docs/SYNC-E2E.md): end-to-end encrypted sync. Melon Cloud stores records sealed with the account key, which
// only the account's devices hold (in the Keychain, `VaultKeyStore`). This Mac's device keys stay in the Core: the shell
// asks it to open envelopes sealed to this device (`vault.openEnvelope`) and to sign the envelopes it issues
// (`vault.signEnvelope`). `CloudVault` decides, before every sync round, whether this Mac may sync and with which keyring.

// MARK: - Pure logic (unit-tested)

/// A device envelope as Melon Cloud returns it.
struct VaultEnvelope: Equatable {
    var epoch: Int
    var sealed: String
    var issuer: String
    var sig: String

    init(epoch: Int, sealed: String, issuer: String, sig: String) {
        self.epoch = epoch; self.sealed = sealed; self.issuer = issuer; self.sig = sig
    }

    init?(_ d: [String: Any]?) {
        guard let d, let e = d["epoch"] as? Int, let s = d["sealed"] as? String, let i = d["issuer"] as? String,
              let g = d["sig"] as? String else { return nil }
        self.init(epoch: e, sealed: s, issuer: i, sig: g)
    }

    /// Short stable fingerprint of the sealed bytes, to notice a replaced envelope at the same epoch.
    var hash: String { B64U.encode(Data(SHA256.hash(data: Data(sealed.utf8)))) }
}

/// A device asking for the account key (`KeyRequest`, §3).
struct VaultKeyRequest: Equatable, Identifiable {
    static var unnamed: String { L10n.t("A new device") }

    var deviceId: String
    /// From its sealed `profile` once opened (§3a), else the plaintext name an older build sent, else `unnamed`.
    var name: String
    var platform: String?
    var publicKey: String?
    var encPublicKey: String?
    var requestedAt: Double
    /// The requester's name and platform, HPKE-sealed by it to THIS device (opened through the Core).
    var profile: String?
    /// The device's signature over its encryption key (`Vault.deviceKeyStatement`).
    var encSig: String?
    /// The new device runs a build that doesn't sign its encryption key: the approval screen says so.
    var unsigned = false
    var id: String { deviceId }

    init(deviceId: String, name: String, platform: String?, publicKey: String?, encPublicKey: String?, requestedAt: Double,
         profile: String? = nil, encSig: String? = nil) {
        self.deviceId = deviceId; self.name = name; self.platform = platform
        self.publicKey = publicKey; self.encPublicKey = encPublicKey; self.requestedAt = requestedAt; self.profile = profile
        self.encSig = encSig
    }

    init?(_ d: [String: Any]) {
        guard let id = d["deviceId"] as? String else { return nil }
        self.init(deviceId: id, name: d["name"] as? String ?? Self.unnamed, platform: d["platform"] as? String,
                  publicKey: d["publicKey"] as? String, encPublicKey: d["encPublicKey"] as? String,
                  requestedAt: (d["requestedAt"] as? NSNumber)?.doubleValue ?? 0, profile: d["profile"] as? String,
                  encSig: d["encSig"] as? String)
    }

    /// The three words the person compares, from the requesting device's Ed25519 key.
    var words: String? { publicKey.flatMap { Vault.deviceWords(edPublicKeyB64u: $0) } }
    var expiresAt: Date { Date(timeIntervalSince1970: requestedAt / 1000 + VaultLogic.requestTTL) }
}

/// A device holding the current key, as `GET /v1/vault` lists it: its envelope's signed statement parts.
struct VaultHolder: Equatable {
    var deviceId: String
    var epoch: Int
    var issuer: String
    var sig: String
    var sealedHash: String

    init(deviceId: String, epoch: Int, issuer: String, sig: String, sealedHash: String) {
        self.deviceId = deviceId; self.epoch = epoch; self.issuer = issuer; self.sig = sig; self.sealedHash = sealedHash
    }

    init?(_ d: [String: Any]) {
        guard let id = d["deviceId"] as? String, let e = d["epoch"] as? Int, let i = d["issuer"] as? String,
              let g = d["sig"] as? String, let h = d["sealedHash"] as? String else { return nil }
        self.init(deviceId: id, epoch: e, issuer: i, sig: g, sealedHash: h)
    }
}

/// `GET /v1/vault`.
struct VaultInfo: Equatable {
    var epoch: Int?
    var envelope: VaultEnvelope?
    var hasRecovery: Bool
    var requests: [VaultKeyRequest]
    /// Who holds the current key (listed only to a holder).
    var holders: [VaultHolder]
    /// No vault now, but the account had one.
    var hadVault = false
    /// Whether this device's envelope lets it manage the vault (nil: an older service).
    var trusted: Bool?
    var authority: String?

    init(epoch: Int?, envelope: VaultEnvelope?, hasRecovery: Bool = false, requests: [VaultKeyRequest] = [], holders: [VaultHolder] = []) {
        self.epoch = epoch; self.envelope = envelope; self.hasRecovery = hasRecovery; self.requests = requests; self.holders = holders
    }

    init(_ d: [String: Any]) {
        self.init(epoch: d["epoch"] as? Int, envelope: VaultEnvelope(d["envelope"] as? [String: Any]),
                  hasRecovery: d["hasRecovery"] as? Bool ?? false,
                  requests: (d["requests"] as? [[String: Any]] ?? []).compactMap(VaultKeyRequest.init),
                  holders: (d["holders"] as? [[String: Any]] ?? []).compactMap(VaultHolder.init))
        hadVault = d["hadVault"] as? Bool ?? false
        trusted = d["trusted"] as? Bool
        authority = (d["authority"] as? [String: Any])?["publicKey"] as? String
    }
}

enum VaultLogic {
    /// Key requests expire after 15 minutes (Melon Cloud's `REQUEST_TTL_MS`).
    static let requestTTL: TimeInterval = 15 * 60
    /// Collections whose natural ids would leak content: their record ids are keyed hashes (§2).
    static let opaqueCollections: Set<String> = ["history", "extensions", "prefs", "passwords"]

    enum Decision: Equatable {
        /// No vault: this device creates it (after merging what the cloud still has readable).
        case create
        /// The stored keyring is current.
        case ready
        /// An envelope for this device to open (new, or replaced at the same epoch).
        case open(VaultEnvelope)
        /// A vault without a current envelope for this device: ask the other devices.
        case request
    }

    static func decide(_ v: VaultInfo, stored: Keyring?, openedEnvelope: String?) -> Decision {
        guard let epoch = v.epoch else { return .create }
        guard let env = v.envelope, env.epoch == epoch else { return .request }
        if let k = stored, k.epoch == epoch, env.hash == openedEnvelope { return .ready }
        return .open(env)
    }

    /// Whether to (re)send a key request: never after a decline (the person asks again), else when none is pending.
    static func shouldRequest(lastRequestedAt: Date?, declined: Bool, now: Date = Date()) -> Bool {
        if declined { return false }
        guard let t = lastRequestedAt else { return true }
        return now.timeIntervalSince(t) > requestTTL - 30
    }

    /// The existing-data check (§4) over one page of pulled records: true when a record opens, false when there were
    /// sealed records and none opened, nil when the page held only tombstones (look further).
    static func opensExistingData(_ k: Keyring, records: [[String: Any]]) -> Bool? {
        var sawData = false
        for r in records {
            guard let col = r["collection"] as? String, let id = r["id"] as? String,
                  let d = r["data"] as? [String: Any] else { continue }
            sawData = true
            if let j = json(d), Vault.openRecord(k, collection: col, id: id, record: j) != nil { return true }
        }
        return sawData ? false : nil
    }

    /// A record's data as sent: sealed under the current epoch, or `NSNull` for a tombstone. Data already sealed (a
    /// password the scan sealed so its plaintext never sits in the outbox on disk) goes as it is.
    static func outgoing(_ k: Keyring, collection: String, id: String, data: String?) throws -> Any {
        guard let data, let j = JSONValue.parse(data) else { return NSNull() }
        if Vault.isSealed(j) { return object(j) ?? NSNull() }
        return object(try Vault.sealRecord(k, collection: collection, id: id, data: j).jsonValue) ?? NSNull()
    }

    /// A pulled record with its data opened, the sealed epoch, or nil when it can't be opened (never applied).
    static func incoming(_ k: Keyring, _ r: [String: Any]) -> (record: [String: Any], epoch: Int?)? {
        guard let col = r["collection"] as? String, let id = r["id"] as? String else { return nil }
        guard let d = r["data"] as? [String: Any] else { return (r, nil) }      // a tombstone
        guard let j = json(d), let sealed = SealedRecord(json: j),
              let plain = Vault.openRecord(k, collection: col, id: id, sealed: sealed), let o = object(plain) else { return nil }
        var out = r
        out["data"] = o
        return (out, sealed.e)
    }

    /// The record id for a natural key: a keyed hash for the collections that need one, else the key itself.
    static func recordId(_ k: Keyring, collection: String, naturalKey: String) -> String? {
        opaqueCollections.contains(collection) ? Vault.opaqueId(k, collection: collection, naturalKey: naturalKey) : naturalKey
    }

    static func passwordNaturalKey(profile: String, origin: String, username: String) -> String { "\(profile)\n\(origin)\n\(username)" }

    /// What the sync state on disk keeps for a password: the login without its password (a keyed digest stands in, so a
    /// changed password is still noticed). Other records are kept as they are.
    static func storedForm(_ k: Keyring?, collection: String, data: String?) -> String? {
        guard collection == "passwords", let data, var o = CloudSync.object(data) else { return data }
        if let pw = o.removeValue(forKey: "password") as? String {
            let ik = k.flatMap { B64U.decode($0.idKey) } ?? Data()
            let mac = HMAC<SHA256>.authenticationCode(for: Data("melon-pw/1\n\(pw)".utf8), using: SymmetricKey(data: ik))
            o["pwd"] = B64U.encode(Data(mac))
        }
        return CloudSync.canonical(o)
    }

    /// `"melon-envelope/1\n" ‖ canon({ accountId, deviceId, epoch, sealedHash, issuer })` from an already-hashed envelope
    /// (what `Vault.envelopeStatement` builds from the sealed bytes).
    static func envelopeStatement(accountId: String, deviceId: String, epoch: Int, sealedHash: String, issuer: String) -> Data {
        let body: JSONValue = [
            "accountId": .string(accountId), "deviceId": .string(deviceId), "epoch": .number(Double(epoch)),
            "sealedHash": .string(sealedHash), "issuer": .string(issuer),
        ]
        return Data("melon-envelope/1\n".utf8) + body.canonicalData
    }

    /// The verified holders (docs/SYNC-E2E.md "Verified holders"): start from this device and the devices it knows hold
    /// the key, then repeatedly add a listed holder whose issuer is already trusted, who didn't issue its own envelope,
    /// and whose envelope statement verifies with the issuer's registered key. `publicKeys`: device id → Ed25519 key
    /// (base64url) from `GET /v1/account`. The removed device is never in it.
    static func verifiedHolders(_ holders: [VaultHolder], known: Set<String>, me: String, accountId: String,
                                publicKeys: [String: String], removed: String?) -> Set<String> {
        var trusted = known.union([me])
        var changed = true
        while changed {
            changed = false
            for h in holders where !trusted.contains(h.deviceId) && trusted.contains(h.issuer) && h.issuer != h.deviceId {
                guard let pk = publicKeys[h.issuer], let raw = B64U.decode(pk),
                      let pub = try? Curve25519.Signing.PublicKey(rawRepresentation: raw), let sig = B64U.decode(h.sig) else { continue }
                let stmt = envelopeStatement(accountId: accountId, deviceId: h.deviceId, epoch: h.epoch, sealedHash: h.sealedHash, issuer: h.issuer)
                if pub.isValidSignature(sig, for: stmt) { trusted.insert(h.deviceId); changed = true }
            }
        }
        if let removed { trusted.remove(removed) }
        return trusted
    }

    /// The devices a rotation seals the new keyring to: the remaining devices with an encryption key that are verified
    /// holders (a device that never got the key, or was declined, isn't given it by a rotation), always including this one.
    static func rotationTargets(devices: [[String: Any]], holders: Set<String>, me: String, removed: String?) -> [String: String] {
        var out: [String: String] = [:]
        for d in devices {
            guard let id = d["id"] as? String, id != removed, let enc = d["encPublicKey"] as? String,
                  id == me || holders.contains(id) else { continue }
            out[id] = enc
        }
        return out
    }

    /// An Ed25519 signature (base64url) by `publicKey` over `message`.
    static func signed(by publicKey: String?, _ message: Data, _ signature: String) -> Bool {
        guard let raw = publicKey.flatMap(B64U.decode), let pub = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
              let sig = B64U.decode(signature) else { return false }
        return pub.isValidSignature(sig, for: message)
    }

    /// Key requests with a signature that doesn't bind their encryption key to their identity key are dropped; ones
    /// without a signature (an older build) are marked, so the person is told.
    static func checked(_ requests: [VaultKeyRequest], accountId: String) -> [VaultKeyRequest] {
        requests.compactMap { r in
            var out = r
            guard let sig = r.encSig else { out.unsigned = true; return out }
            let statement = Vault.deviceKeyStatement(accountId: accountId, deviceId: r.deviceId, encPublicKey: r.encPublicKey ?? "")
            return signed(by: r.publicKey, statement, sig) ? out : nil
        }
    }

    /// Another device's keys as this one approved or sealed to them.
    struct Pin: Codable, Equatable { var ed: String; var enc: String }

    /// A rotation target without a sealed profile naming its keys: the keys approved earlier, else a valid signature;
    /// an older build has neither.
    static func keyStillTrusted(accountId: String, device d: [String: Any], pin: Pin?) -> Bool {
        let ed = d["publicKey"] as? String, enc = d["encPublicKey"] as? String
        if let pin { return pin.enc == enc && pin.ed == ed }
        guard let id = d["id"] as? String, let sig = d["encSig"] as? String else { return true }
        return signed(by: ed, Vault.deviceKeyStatement(accountId: accountId, deviceId: id, encPublicKey: enc ?? ""), sig)
    }

    /// The profile in an entry of `GET /v1/account` that only a key holder could have written, matching the keys the
    /// account lists for that device (else nil).
    static func sealedProfile(_ k: Keyring, device d: [String: Any]) -> DeviceProfile? {
        guard let id = d["id"] as? String, let sealed = d["profile"].flatMap({ $0 is NSNull ? nil : json($0) }),
              let p = Vault.openDeviceProfile(k, deviceId: id, sealed: sealed) else { return nil }
        if p.edPub != nil, p.edPub != d["publicKey"] as? String || p.encPub != d["encPublicKey"] as? String { return nil }
        return p
    }

    /// Verifies an envelope's issuer signature (`envelopeStatement`) with the issuer's Ed25519 key (base64url).
    static func verify(_ env: VaultEnvelope, accountId: String, deviceId: String, issuerPublicKey: String) -> Bool {
        guard let raw = B64U.decode(issuerPublicKey), let pub = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
              let sig = B64U.decode(env.sig),
              let stmt = Vault.envelopeStatement(accountId: accountId, deviceId: deviceId, epoch: env.epoch,
                                                 sealed: env.sealed, issuer: env.issuer) else { return false }
        return pub.isValidSignature(sig, for: stmt)
    }

    static func json(_ o: Any) -> JSONValue? {
        SafeJSON.data(o).flatMap(JSONValue.parse)
    }

    static func object(_ j: JSONValue) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: j.canonicalData)) as? [String: Any]
    }
}

enum VaultFailure: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let m) = self { return m }; return nil }
}

// MARK: - The controller

@MainActor
final class CloudVault: ObservableObject {
    static let shared = CloudVault()

    enum Phase: Equatable {
        case off
        case checking
        case ready
        /// No vault yet: this Mac sets it up once the person has seen the recovery key.
        case setup
        /// Waiting for another device to approve this one.
        case waiting
        /// Another device declined.
        case declined
        /// The account's sync was set up again elsewhere: nothing syncs until the person accepts the new key.
        case changed
        /// A key that couldn't be trusted, or a failure the person should see.
        case failed(String)
    }

    enum Gate { case ready(Keyring), legacy, locked }

    @Published private(set) var phase: Phase = .off
    /// The recovery key was shown but not yet confirmed as saved (Settings ▸ Account keeps reminding).
    @Published private(set) var recoveryReminder = false
    /// Key requests from other devices (on a device holding the key).
    @Published private(set) var requests: [VaultKeyRequest] = []
    private(set) var keyring: Keyring?

    /// This Mac's three words while it waits for approval.
    @Published private(set) var myWords: String?
    /// A failure that doesn't stop sync (a rotation that didn't go through), shown in Settings ▸ Account.
    @Published var notice: String?

    // MARK: Persistent (non-secret) state

    struct Meta: Codable {
        var accountId: String
        var recoveryConfirmed = true
        /// Devices known locally to hold the key (this one, ones it approved, ones approved elsewhere that it heard of, the
        /// issuers of its envelopes): where a rotation's verified holders start from.
        var holders: [String] = []
        var envelopeHash: String?
        var requestedAt: Date?
        var declined = false
        /// Recovered with the words but its own envelope isn't stored on Melon Cloud yet (`PUT /v1/vault/self`).
        var needsSelfEnvelope = false
        /// What this Mac's sealed profile on Melon Cloud was last made from (`epoch|name`), so it's re-sealed only on change.
        var profileStamp: String?
        // Optional: a vault.json written before them still decodes.
        /// Other devices' keys as this one approved or sealed to them: a key that changes afterwards gets nothing.
        var pins: [String: VaultLogic.Pin]?
        /// A device was removed and the key hasn't changed since: retried until it has.
        var pendingRotation: PendingRotation?
        /// Who Melon Cloud listed as holding the current epoch's key: one vanishing from it (and the account) was removed.
        var seenHolders: SeenHolders?
    }
    struct PendingRotation: Codable { var removed: [String]; var epoch: Int }
    struct SeenHolders: Codable { var epoch: Int; var ids: [String] }
    private var meta: Meta?

    // MARK: Continuity: what this Mac held before, kept through sign-outs

    private func anchorFile(_ account: String) -> URL {
        let safe = String(account.map { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") ? $0 : "_" })
        return AppPaths.support.appendingPathComponent("sync/anchor-\(safe).json")
    }
    private func anchor(_ account: String) -> KeyringAnchor? {
        (try? Data(contentsOf: anchorFile(account))).flatMap { try? JSONDecoder().decode(KeyringAnchor.self, from: $0) }
    }
    private func saveAnchor(_ k: Keyring) {
        let file = anchorFile(k.accountId)
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let d = try? JSONEncoder().encode(KeyringAnchor(k)) { try? d.write(to: file, options: .atomic) }
    }
    /// Whether this Mac ever held this account's key: from then on nothing unsealed is taken.
    var heldVault: Bool { accountId.map { anchor($0) != nil } ?? false }
    /// The offered key that isn't the one held before, and the one the person accepted.
    private var changedKey: String?
    private var acceptedKey: String?
    private struct KeyringChanged: Error { let id: String }

    /// "Sync was reset on another device": the person accepts the new key.
    func acceptNewKey() {
        guard phase == .changed, let id = changedKey else { return }
        acceptedKey = id
        dirty = true
        CloudSync.shared.syncSoon()
    }
    private var metaFile: URL { AppPaths.support.appendingPathComponent("sync/vault.json") }

    private var accountId: String? { CloudAccount.shared.session?.accountId }
    private var deviceId: String? { CloudAccount.shared.session?.deviceId }

    private var lastChecked = Date.distantPast
    private var dirty = true
    private var lastFailure = Date.distantPast
    /// The recovery key of a vault being set up (first device), until the setup dialog is answered.
    private var setupKey: Data?
    private var setupShown = false
    private var waitingShown = false

    private func loadMeta(_ account: String) -> Meta {
        if let m = meta, m.accountId == account { return m }
        if let d = try? Data(contentsOf: metaFile), let m = try? JSONDecoder().decode(Meta.self, from: d), m.accountId == account {
            meta = m
        } else {
            meta = Meta(accountId: account)
        }
        return meta!
    }

    private func updateMeta(_ f: (inout Meta) -> Void) {
        guard let a = accountId else { return }
        var m = loadMeta(a)
        f(&m)
        meta = m
        try? FileManager.default.createDirectory(at: metaFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let d = try? JSONEncoder().encode(m) { try? d.write(to: metaFile, options: .atomic) }
        recoveryReminder = !m.recoveryConfirmed
    }

    // MARK: Gate (before each sync round)

    /// Decides whether this sync round may run. `.legacy`: no vault exists yet — pull and merge what the cloud still has
    /// readable, push nothing; the setup dialog follows. `.locked`: no key yet — nothing is pushed or applied.
    func gate() async throws -> Gate {
        guard let account = accountId, let me = deviceId else { phase = .off; return .locked }
        let m = loadMeta(account)
        recoveryReminder = !m.recoveryConfirmed
        if keyring?.accountId != account { keyring = VaultKeyStore.keyring(accountId: account) }
        if let k = keyring, anchor(account) == nil { saveAnchor(k) }   // held since before anchors
        if let k = keyring, phase == .ready, !dirty, Date().timeIntervalSince(lastChecked) < 30 { return .ready(k) }
        if case .failed = phase, !dirty, Date().timeIntervalSince(lastFailure) < 300 { return .locked }
        if phase == .off { phase = .checking }

        let info = VaultInfo(try await CloudClient.shared.json("GET", "/v1/vault", auth: true))
        dirty = false
        lastChecked = Date()
        let decision = VaultLogic.decide(info, stored: keyring, openedEnvelope: m.envelopeHash)
        switch decision {
        case .create:
            if keyring != nil { lostKey() }
            phase = .setup
            // An account that had a vault has nothing readable left that this Mac should take in.
            return info.hadVault || heldVault ? .locked : .legacy
        case .ready:
            phase = .ready
            updatePrompts(info.requests)
            await publishProfile(keyring!)
            await upkeep(info)
            return .ready(keyring!)
        case .open(let env):
            do {
                try await open(env, account: account, me: me)
            } catch let e as KeyringChanged {
                changedKey = e.id
                if keyring != nil { lostKey() }
                phase = .changed
                return .locked
            } catch {
                fail(error.localizedDescription)
            }
            // Only a keyring of the vault's current epoch writes (an older one would seal to a removed device's key).
            guard let k = keyring, k.epoch == info.epoch else { return .locked }
            phase = .ready
            updatePrompts(info.requests)
            await publishProfile(k)
            await upkeep(info)
            return .ready(keyring ?? k)
        case .request:
            // Recovered with the words, own envelope not stored yet: keep the key and store it now.
            if m.needsSelfEnvelope, let k = keyring, k.epoch == info.epoch {
                await storeSelfEnvelope(k)
                phase = .ready
                updatePrompts(info.requests)
                return .ready(k)
            }
            if keyring != nil { lostKey() }
            if VaultLogic.shouldRequest(lastRequestedAt: m.requestedAt, declined: m.declined) {
                try await request()
            } else {
                phase = m.declined ? .declined : .waiting
            }
            await loadMyWords()
            if phase == .waiting { showWaiting() }
            scheduleRerequest()
            return .locked
        }
    }

    /// After a round with the key: become trusted, register the authority key, finish a rotation that is owed.
    private func upkeep(_ info: VaultInfo) async {
        guard let k = keyring, let me = deviceId, k.epoch == info.epoch else { return }
        // Recovered on an older build: the envelope is stored again, now with proof that this Mac holds the key.
        if info.trusted == false, info.authority != nil {
            await storeSelfEnvelope(k)
        } else if info.trusted == true, info.authority == nil, let authority = Vault.authorityKey(k) {
            do {
                _ = try await CloudClient.shared.json("PUT", "/v1/vault/authority",
                                                      body: ["epoch": k.epoch, "publicKey": B64U.encode(authority.publicKey.rawRepresentation)], auth: true)
            } catch { Log.warn("register the vault authority", error) }
        }
        // A holder that vanished at this epoch and from the account was removed by someone who couldn't change the key.
        let listed = info.holders.filter { $0.epoch == k.epoch }.map(\.deviceId)
        let seen = meta?.seenHolders
        let missing = seen?.epoch == k.epoch ? seen!.ids.filter { $0 != me && !listed.contains($0) } : []
        var gone: [String] = []
        if !missing.isEmpty {
            guard let acct = try? await CloudClient.shared.json("GET", "/v1/account", auth: true),
                  let devices = acct["devices"] as? [[String: Any]] else { return }   // look again next round
            gone = missing.filter { id in !devices.contains { $0["id"] as? String == id } }
        }
        updateMeta { m in
            m.seenHolders = SeenHolders(epoch: k.epoch, ids: listed)
            if !gone.isEmpty {
                m.pendingRotation = PendingRotation(removed: Array(Set((m.pendingRotation?.removed ?? []) + gone)), epoch: k.epoch)
            }
        }
        await rotateIfOwed()
    }

    private func rotateIfOwed() async {
        guard let k = keyring, let owed = meta?.pendingRotation else { return }
        if k.epoch > owed.epoch {
            updateMeta { $0.pendingRotation = nil }   // changed since, by this Mac or another device
            return
        }
        do {
            try await rotate(k.rotated(), removed: owed.removed.first)
            notice = nil
        } catch {
            Log.warn("rotate the sync key", error)
            notice = L10n.t("Couldn't change the sync key after signing the device out (Melon will try again): {error}", ["error": error.localizedDescription])
        }
    }

    private func fail(_ message: String) {
        phase = .failed(message)
        lastFailure = Date()
        NSLog("%@", "[Melon] vault: \(message)")
    }

    /// The stored keyring stopped being valid (the vault was reset, or this device was left out of a rotation): forget
    /// it, and forget what sync last agreed with the cloud so nothing local is read as deleted.
    private func lostKey() {
        guard let a = accountId else { return }
        keyring = nil
        VaultKeyStore.forget(accountId: a)
        updateMeta { $0.envelopeHash = nil; $0.holders = []; $0.recoveryConfirmed = true }
        CloudSync.shared.vaultKeyringChanged(fresh: true)
    }

    // MARK: Opening an envelope

    private func open(_ env: VaultEnvelope, account: String, me: String) async throws {
        let data = try await MelonClient().callRaw("vault.openEnvelope", params: [
            "sealed": env.sealed, "accountId": account, "deviceId": me, "epoch": env.epoch,
        ], timeout: 30)
        guard let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let kj = res["keyring"].flatMap({ $0 is NSNull ? nil : VaultLogic.json($0) }), let k = Keyring(json: kj),
              k.accountId == account, k.epoch == env.epoch else {
            throw VaultFailure.message(L10n.t("The sync key sent to this Mac couldn't be opened."))
        }
        // The issuer must be a device of the account, and its signature must verify with its registered key (for this
        // Mac's own envelope, with the key the Core holds rather than what the cloud lists).
        let issuerKey: String?
        if env.issuer == me {
            issuerKey = await identity()?.publicKey
        } else {
            let acct = try await CloudClient.shared.json("GET", "/v1/account", auth: true)
            issuerKey = (acct["devices"] as? [[String: Any]])?.first { $0["id"] as? String == env.issuer }?["publicKey"] as? String
        }
        guard let issuerKey, VaultLogic.verify(env, accountId: account, deviceId: me, issuerPublicKey: issuerKey) else {
            throw VaultFailure.message(L10n.t("The sync key sent to this Mac isn't signed by one of your devices. It wasn't used."))
        }
        try await adopt(k, envelopeHash: env.hash, issuer: env.issuer)
    }

    /// Takes a keyring that was just opened: the existing-data check, then the Keychain.
    private func adopt(_ k: Keyring, envelopeHash: String?, issuer: String?, checked: Bool = false,
                       needsSelfEnvelope: Bool = false, recovered: Bool = false) async throws {
        let previous = keyring
        // A rotation of the keyring this Mac already trusts needs no check: same account, same id key, every old epoch.
        let rotation = previous.map { p in p.accountId == k.accountId && p.idKey == k.idKey && p.keys.allSatisfy { k.keys[$0.key] == $0.value } } ?? false
        let held = anchor(k.accountId)
        let continues = held?.continues(k) ?? false
        // Another keyring than the one held before is taken only when the person says so, or typed its recovery words.
        let id = KeyringAnchor(k).idKey
        if held != nil, !continues, !recovered, acceptedKey != id { throw KeyringChanged(id: id) }
        if !rotation, !continues, !checked, try await !opensExistingData(k) {
            throw Self.opensNothing
        }
        guard VaultKeyStore.save(k) else { throw VaultFailure.message(L10n.t("Melon couldn't save the sync key in the Keychain.")) }
        saveAnchor(k)
        acceptedKey = nil
        changedKey = nil
        keyring = k
        updateMeta { m in
            m.envelopeHash = envelopeHash
            m.requestedAt = nil
            m.declined = false
            m.needsSelfEnvelope = needsSelfEnvelope
            var h = Set(m.holders)
            if let me = deviceId { h.insert(me) }
            if let issuer { h.insert(issuer) }
            m.holders = h.sorted()
        }
        phase = .ready
        myWords = nil
        dismissWaiting()
        SyncExtras.forgetLegacyKey()
        CloudSync.shared.vaultKeyringChanged(fresh: !rotation)
        CloudAccount.shared.loadDevices()       // the other devices' names open with this keyring
    }

    /// §4: when the account has any non-tombstone record, at least one must open with this keyring.
    private func opensExistingData(_ k: Keyring) async throws -> Bool {
        var cursor = 0
        for _ in 0..<10 {
            let r = try await CloudClient.shared.json("GET", "/v1/sync/pull?cursor=\(cursor)&limit=200", auth: true)
            if r["reset"] as? Bool == true { return true }   // nothing readable to check against
            if let ok = VaultLogic.opensExistingData(k, records: r["records"] as? [[String: Any]] ?? []) { return ok }
            guard r["more"] as? Bool == true, let c = r["cursor"] as? Int else { return true }
            cursor = c
        }
        return false
    }

    // MARK: Device profiles (§3a)

    /// This Mac's name and platform as the other devices show them. Melon Cloud only ever gets them sealed.
    private var myProfile: DeviceProfile { DeviceProfile(name: CloudConfig.deviceName, platform: "mac") }

    /// Stores this Mac's profile sealed with the account key (`PUT /v1/account/device-profile`): the device list the
    /// other devices show reads it there. Re-sealed when the epoch or the name changes (a removed device can't read a
    /// profile sealed after it left). Also clears any plaintext name an older build left on Melon Cloud.
    private func publishProfile(_ k: Keyring) async {
        guard let me = deviceId else { return }
        let stamp = "\(k.epoch)|\(myProfile.name)|keys"
        if meta?.profileStamp == stamp { return }
        guard let ident = await identity() else { return }
        do {
            var profile = myProfile
            profile.edPub = ident.publicKey
            profile.encPub = ident.encPublicKey
            let sealed = try Vault.sealDeviceProfile(k, deviceId: me, profile: profile)
            _ = try await CloudClient.shared.json("PUT", "/v1/account/device-profile", body: ["profile": VaultLogic.object(sealed.jsonValue) ?? [:]], auth: true)
            updateMeta { $0.profileStamp = stamp }
        } catch {
            Log.warn("store the sealed device profile", error)
        }
    }

    /// A device's name and platform from an entry of `GET /v1/account`: its sealed profile opened with the account key,
    /// else the plaintext copy a device on an older build still has there. nil when neither is readable.
    func profile(of deviceId: String, in d: [String: Any]) -> DeviceProfile? {
        let k = keyring ?? accountId.flatMap { VaultKeyStore.keyring(accountId: $0) }
        if let k, let sealed = d["profile"].flatMap({ $0 is NSNull ? nil : VaultLogic.json($0) }),
           let p = Vault.openDeviceProfile(k, deviceId: deviceId, sealed: sealed) { return p }
        if let n = d["name"] as? String, !n.isEmpty { return DeviceProfile(name: n, platform: d["platform"] as? String ?? "") }
        return nil
    }

    /// Whether a device in `GET /v1/account` may be given access, and under which name: once the account has a vault,
    /// only one whose profile is sealed with the sync key (a sign-in alone, or the service, can't make one).
    func grantProfile(of d: [String: Any]) -> (allowed: Bool, profile: DeviceProfile?) {
        let k = keyring ?? accountId.flatMap { VaultKeyStore.keyring(accountId: $0) }
        guard k != nil || heldVault else { return (true, (d["id"] as? String).flatMap { profile(of: $0, in: d) }) }
        let p = k.flatMap { VaultLogic.sealedProfile($0, device: d) }
        return (p != nil, p)
    }

    /// This Mac's profile sealed to each other device of the account that has an encryption key, for its key request:
    /// the approving device shows the name; Melon Cloud sees only ciphertext.
    private func joinProfiles() async -> [String: String] {
        guard let account = accountId, let me = deviceId,
              let acct = try? await CloudClient.shared.json("GET", "/v1/account", auth: true) else { return [:] }
        var out: [String: String] = [:]
        for d in acct["devices"] as? [[String: Any]] ?? [] {
            guard let id = d["id"] as? String, id != me, let enc = (d["encPublicKey"] as? String).flatMap(B64U.decode),
                  let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: enc) else { continue }
            out[id] = try? Vault.sealJoinProfile(myProfile, accountId: account, from: me, to: id, encPublicKey: pub)
        }
        return out
    }

    /// Requests whose sealed profile was opened (or tried), by `requestKey`.
    private var openedProfiles: [String: DeviceProfile?] = [:]

    /// The request with its name and platform from the profile sealed to this Mac (opened by the Core, which holds this
    /// device's private key); nil while that's still to be tried.
    private func named(_ r: VaultKeyRequest) -> VaultKeyRequest? {
        guard r.profile != nil else { return r }
        guard let opened = openedProfiles[Self.requestKey(r)] else { return nil }
        guard let p = opened else { return r }
        var out = r
        out.name = p.name
        out.platform = p.platform.isEmpty ? nil : p.platform
        return out
    }

    private func openProfiles(_ list: [VaultKeyRequest]) async {
        guard let account = accountId, let me = deviceId else { return }
        for r in list {
            guard let sealed = r.profile, openedProfiles[Self.requestKey(r)] == nil else { continue }
            var p: DeviceProfile?
            if let data = try? await MelonClient().callRaw("vault.openJoinProfile", params: ["sealed": sealed, "accountId": account, "from": r.deviceId, "to": me], timeout: 15),
               let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let pj = res["profile"].flatMap({ $0 is NSNull ? nil : VaultLogic.json($0) }) {
                p = DeviceProfile(json: pj)
            }
            openedProfiles[Self.requestKey(r)] = .some(p)
        }
    }

    // MARK: Asking for the key

    private func request() async throws {
        await CloudSync.shared.ensureDeviceKey()
        do {
            let profiles = await joinProfiles()
            _ = try await CloudClient.shared.json("POST", "/v1/vault/request", body: profiles.isEmpty ? [:] : ["profiles": profiles], auth: true)
            updateMeta { $0.requestedAt = Date(); $0.declined = false }
            phase = .waiting
        } catch let e as CloudError where e.status == 404 {
            dirty = true                         // the vault went away meanwhile
            phase = .checking
        }
    }

    /// The person asks again after a decline.
    func askAgain() {
        updateMeta { $0.declined = false; $0.requestedAt = nil }
        dirty = true
        waitingShown = false
        CloudSync.shared.syncSoon()
    }

    private var rerequest: DispatchWorkItem?
    /// Requests expire after 15 minutes: while still waiting, ask again just before.
    private func scheduleRerequest() {
        rerequest?.cancel()
        guard phase == .waiting, let t = meta?.requestedAt else { return }
        let w = DispatchWorkItem { [weak self] in
            guard let self, self.phase == .waiting else { return }
            self.dirty = true
            CloudSync.shared.syncSoon()
        }
        rerequest = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(5, t.addingTimeInterval(VaultLogic.requestTTL - 20).timeIntervalSinceNow), execute: w)
    }

    private func loadMyWords() async {
        if myWords == nil, let id = await identity() { myWords = Vault.deviceWords(edPublicKeyB64u: id.publicKey) }
    }

    private func identity() async -> DeviceIdentityInfo? {
        guard let d = try? await MelonClient().callRaw("remote.deviceIdentity") else { return nil }
        return try? JSONDecoder().decode(DeviceIdentityInfo.self, from: d)
    }

    private func showWaiting() {
        guard !waitingShown, let words = myWords else { return }
        waitingShown = true
        ApprovalPanels.show(id: "vault-wait", VaultWaitingCard(words: words, close: { ApprovalPanels.dismiss(id: "vault-wait") }))
    }

    private func dismissWaiting() { ApprovalPanels.dismiss(id: "vault-wait") }

    // MARK: Recovery

    /// Opens the account keyring with the 24 recovery words, then stores this Mac's own envelope.
    func recover(words: String) async throws {
        guard let account = accountId, let me = deviceId else { throw VaultFailure.message(L10n.t("Sign in first.")) }
        let r = try Vault.parseRecoveryWords(words)
        let res: [String: Any]
        do { res = try await CloudClient.shared.json("GET", "/v1/vault/recovery", auth: true) }
        catch let e as CloudError where e.status == 404 { throw VaultFailure.message(L10n.t("Your account has no recovery key.")) }
        guard let bj = res["recovery"].flatMap(VaultLogic.json), let box = RecoveryBox(json: bj) else {
            throw VaultFailure.message(L10n.t("Melon Cloud sent an unexpected answer."))
        }
        guard let k = Vault.openRecovery(box, recoveryKey: r, accountId: account) else {
            throw VaultFailure.message(L10n.t("These words aren't the recovery key of this account."))
        }
        guard try await opensExistingData(k) else { throw Self.opensNothing }
        // This Mac's own envelope first, so the next round finds it (without it, it would ask the other devices again).
        let hash = await storeSelfEnvelope(k, me: me)
        try await adopt(k, envelopeHash: hash, issuer: nil, checked: true, needsSelfEnvelope: hash == nil, recovered: true)
        CloudSync.shared.syncSoon()
    }

    private static var opensNothing: VaultFailure { VaultFailure.message(
        L10n.t("The sync key this Mac received doesn't open your synced data, so it wasn't used. Try again, or use your recovery key.")) }

    /// `PUT /v1/vault/self`: the keyring sealed to this Mac, signed by it. Returns the stored envelope's hash.
    @discardableResult
    private func storeSelfEnvelope(_ k: Keyring, me: String? = nil) async -> String? {
        guard let me = me ?? deviceId else { return nil }
        do {
            let env = try await sealedEnvelope(k, to: me, encPublicKey: nil)
            // Proof that this Mac holds the account key, not only a sign-in.
            var body = env.body
            if let statement = Vault.selfStatement(accountId: k.accountId, deviceId: me, epoch: k.epoch, sealed: env.sealed),
               let proof = try Vault.authorityKey(k)?.signature(for: statement) {
                body["proof"] = B64U.encode(proof)
            }
            _ = try await CloudClient.shared.json("PUT", "/v1/vault/self", body: body, auth: true)
            let hash = VaultEnvelope(epoch: k.epoch, sealed: env.sealed, issuer: me, sig: env.sig).hash
            if keyring != nil { updateMeta { $0.envelopeHash = hash; $0.needsSelfEnvelope = false } }
            return hash
        } catch {
            Log.warn("store this Mac's envelope", error)   // retried on the next round
            return nil
        }
    }

    /// Everything is lost (no other device, no recovery key): delete the synced data and start over as the first device.
    func resetSync(email: String) async throws {
        do {
            _ = try await CloudClient.shared.call("DELETE", "/v1/vault", body: ["confirm": email], auth: true)
        } catch let e as CloudError where e.code == "confirm_mismatch" {
            throw VaultFailure.message(L10n.t("That isn't your account's email."))
        }
        // This person reset it: the next key is expected to be a new one.
        if let a = accountId { try? FileManager.default.removeItem(at: anchorFile(a)) }
        resetLocal()
    }

    private func resetLocal() {
        if keyring != nil { lostKey() } else { CloudSync.shared.vaultKeyringChanged(fresh: true) }
        updateMeta { $0 = Meta(accountId: $0.accountId) }
        dismissWaiting()
        waitingShown = false
        setupShown = false
        dirty = true
        phase = .checking
        CloudSync.shared.syncSoon()
    }

    // MARK: Setting up the vault (first device)

    /// The legacy merge finished: show the recovery key, then create the vault.
    func offerSetup() {
        guard phase == .setup, !setupShown, let account = accountId else { return }
        setupShown = true
        let r = setupKey ?? Vault.newRecoveryKey()
        setupKey = r
        if VaultTestHook.enabled {          // an isolated test run: the words count as saved
            VaultTestHook.recordRecoveryKey(r)
            Task { try? await createVault(recoveryKey: r, confirmed: true, account: account) }
            return
        }
        VaultDialogs.showRecoveryKey(r, mode: .setup) { [weak self] saved in
            guard let self else { return }
            try await self.createVault(recoveryKey: r, confirmed: saved, account: account)
        } onCancel: { [weak self] in
            self?.setupShown = false
        }
    }

    /// Settings ▸ Account: "Set Up Sync…" after the dialog was closed.
    func showSetup() { setupShown = false; offerSetup() }

    private func createVault(recoveryKey r: Data, confirmed: Bool, account: String) async throws {
        guard let me = deviceId else { return }
        await CloudSync.shared.ensureDeviceKey()
        let k = Keyring.new(accountId: account, recoveryKey: r)
        let env = try await sealedEnvelope(k, to: me, encPublicKey: nil)
        let recovery = try Vault.sealRecovery(k)
        do {
            _ = try await CloudClient.shared.json("POST", "/v1/vault/init", body: [
                "epoch": 1, "envelope": ["sealed": env.sealed, "issuer": me, "sig": env.sig],
                "recovery": VaultLogic.object(recovery.jsonValue) ?? [:],
                "authority": Vault.authorityKey(k).map { B64U.encode($0.publicKey.rawRepresentation) } ?? "",
            ], auth: true)
        } catch let e as CloudError where e.code == "vault_exists" {
            // Another device set it up first: ask it for the key instead.
            setupKey = nil
            dirty = true
            phase = .checking
            CloudSync.shared.syncSoon()
            return
        }
        guard VaultKeyStore.save(k) else { throw VaultFailure.message(L10n.t("Melon couldn't save the sync key in the Keychain.")) }
        saveAnchor(k)
        keyring = k
        setupKey = nil
        if !confirmed { VaultKeyStore.savePendingRecoveryKey(r, accountId: account) }
        updateMeta { m in
            m.envelopeHash = VaultEnvelope(epoch: 1, sealed: env.sealed, issuer: me, sig: env.sig).hash
            m.holders = [me]
            m.recoveryConfirmed = confirmed
            m.requestedAt = nil
            m.declined = false
        }
        phase = .ready
        SyncExtras.forgetLegacyKey()
        CloudSync.shared.vaultKeyringChanged(fresh: true)
        CloudSync.shared.syncSoon()
    }

    // MARK: Recovery key reminder / new recovery key

    /// Shows the recovery key that wasn't confirmed yet.
    func showPendingRecoveryKey() {
        guard let a = accountId, let r = VaultKeyStore.pendingRecoveryKey(accountId: a) else {
            createNewRecoveryKey()
            return
        }
        VaultDialogs.showRecoveryKey(r, mode: .reminder) { [weak self] saved in
            guard saved else { return }
            VaultKeyStore.deletePendingRecoveryKey(accountId: a)
            self?.updateMeta { $0.recoveryConfirmed = true }
        } onCancel: {}
    }

    /// A new recovery key replaces the old one: a rotation whose keyring names the new key.
    func createNewRecoveryKey() {
        guard keyring != nil, let a = accountId else { return }
        let r = Vault.newRecoveryKey()
        VaultDialogs.showRecoveryKey(r, mode: .replace) { [weak self] saved in
            guard let self, saved, let k = self.keyring else { return }
            try await self.rotate(k.withNewRecovery(recoveryKey: r), removed: nil)
            VaultKeyStore.deletePendingRecoveryKey(accountId: a)
            self.updateMeta { $0.recoveryConfirmed = true }
        } onCancel: {}
    }

    // MARK: Rotation

    /// This Mac signed another device out: a new account key for everyone else.
    func deviceRemoved(_ id: String, publicKey: String? = nil) async {
        guard let k = keyring else { return }
        updateMeta { m in
            m.holders.removeAll { $0 == id }
            m.pins?[id] = nil
            m.pendingRotation = PendingRotation(removed: Array(Set((m.pendingRotation?.removed ?? []) + [id])), epoch: k.epoch)
        }
        await rotateIfOwed()
        // Account access (docs/ACCOUNT-ACCESS.md §4): the new epoch's key reaches the servers with the next cloud session
        // (the Core pushes it where this Mac holds credentials); its device row is revoked there too, queued when offline.
        if let publicKey {
            do { _ = try await MelonClient().callRaw("remote.accountDeviceRemoved", params: ["edPub": publicKey], timeout: 60) }
            catch { Log.warn("revoke the removed device on its servers", error) }
        }
    }

    private func rotate(_ next: Keyring, removed: String?) async throws {
        guard let me = deviceId, let current = keyring, next.epoch == current.epoch + 1 else { return }
        let acct = try await CloudClient.shared.json("GET", "/v1/account", auth: true)
        let devices = acct["devices"] as? [[String: Any]] ?? []
        let info = VaultInfo(try await CloudClient.shared.json("GET", "/v1/vault", auth: true))
        let pins = loadMeta(current.accountId).pins ?? [:]
        var keys: [String: String] = [:]
        // Keys written inside a profile sealed with the current key: only a holder of it can have said so.
        var sealedKeys: [String: VaultLogic.Pin] = [:]
        for d in devices {
            guard let id = d["id"] as? String else { continue }
            if let pk = d["publicKey"] as? String { keys[id] = pins[id]?.ed ?? pk }
            if (d["profile"] as? [String: Any])?["e"] as? Int == current.epoch,
               let sealed = d["profile"].flatMap(VaultLogic.json),
               let p = Vault.openDeviceProfile(current, deviceId: id, sealed: sealed), let ed = p.edPub, let enc = p.encPub {
                sealedKeys[id] = VaultLogic.Pin(ed: ed, enc: enc)
            }
        }
        let holders = info.holders.filter { $0.epoch == info.epoch }
        // A device that recovered with the words signed its own envelope: its sealed profile shows it holds the key.
        var known = Set(meta?.holders ?? [])
        for h in holders where h.issuer == h.deviceId && sealedKeys[h.deviceId] != nil { known.insert(h.deviceId) }
        let verified = VaultLogic.verifiedHolders(holders, known: known, me: me, accountId: current.accountId, publicKeys: keys, removed: removed)
        var targets = VaultLogic.rotationTargets(devices: devices, holders: verified, me: me, removed: removed)
        for d in devices {
            guard let id = d["id"] as? String, id != me, targets[id] != nil else { continue }
            if let sealed = sealedKeys[id] {
                targets[id] = sealed.enc
            } else if !VaultLogic.keyStillTrusted(accountId: current.accountId, device: d, pin: pins[id]) {
                targets[id] = nil
                NSLog("%@", "[Melon] vault: the key of \(id) changed since it was approved; it has to ask for the sync key again")
            }
        }
        var envelopes: [String: Any] = [:]
        var mine: (sealed: String, sig: String)?
        for (id, enc) in targets {
            let e = try await sealedEnvelope(next, to: id, encPublicKey: id == me ? nil : enc)
            envelopes[id] = ["sealed": e.sealed, "issuer": me, "sig": e.sig]
            if id == me { mine = (e.sealed, e.sig) }
        }
        if mine == nil {
            let e = try await sealedEnvelope(next, to: me, encPublicKey: nil)
            envelopes[me] = ["sealed": e.sealed, "issuer": me, "sig": e.sig]
            mine = (e.sealed, e.sig)
        }
        let recovery = try Vault.sealRecovery(next)
        do {
            _ = try await CloudClient.shared.json("POST", "/v1/vault/rotate", body: [
                "epoch": next.epoch, "envelopes": envelopes, "recovery": VaultLogic.object(recovery.jsonValue) ?? [:],
                "authority": Vault.authorityKey(next).map { B64U.encode($0.publicKey.rawRepresentation) } ?? "",
            ], auth: true)
        } catch let e as CloudError where e.code == "stale_epoch" {
            dirty = true
            CloudSync.shared.syncSoon()
            throw VaultFailure.message(L10n.t("Your sync key changed on another device meanwhile. Try again in a moment."))
        }
        guard VaultKeyStore.save(next) else { throw VaultFailure.message(L10n.t("Melon couldn't save the sync key in the Keychain.")) }
        saveAnchor(next)
        keyring = next
        updateMeta { m in
            m.envelopeHash = VaultEnvelope(epoch: next.epoch, sealed: mine!.sealed, issuer: me, sig: mine!.sig).hash
            m.holders = Array(targets.keys).sorted()
            m.pendingRotation = nil
            m.profileStamp = nil   // re-seal this Mac's profile under the new epoch
            var p = m.pins ?? [:]
            for d in devices {
                guard let id = d["id"] as? String, id != me, let enc = targets[id], let pk = d["publicKey"] as? String else { continue }
                p[id] = VaultLogic.Pin(ed: sealedKeys[id]?.ed ?? pk, enc: enc)
            }
            m.pins = p
        }
        CloudSync.shared.vaultKeyringChanged(fresh: false)
        CloudSync.shared.syncSoon()
    }

    /// The keyring sealed to a device (this one when `encPublicKey` is nil) and signed by this Mac (through the Core).
    private func sealedEnvelope(_ k: Keyring, to target: String, encPublicKey: String?) async throws
        -> (sealed: String, sig: String, body: [String: Any]) {
        guard let me = deviceId else { throw VaultFailure.message(L10n.t("Sign in first.")) }
        let enc: String
        if let encPublicKey { enc = encPublicKey }
        else {
            guard let id = await identity() else { throw VaultFailure.message(L10n.t("Melon's background service isn't ready yet. Try again in a moment.")) }
            enc = id.encPublicKey
        }
        guard let raw = B64U.decode(enc), let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw) else {
            throw VaultFailure.message(L10n.t("That device has no valid encryption key."))
        }
        let sealed = try Vault.sealEnvelope(k, deviceId: target, encPublicKey: pub)
        let data = try await MelonClient().callRaw("vault.signEnvelope", params: [
            "accountId": k.accountId, "deviceId": target, "epoch": k.epoch, "sealed": sealed, "issuer": me,
        ], timeout: 30)
        guard let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let sig = res["sig"] as? String else {
            throw VaultFailure.message(L10n.t("This Mac couldn't sign the sync key."))
        }
        return (sealed, sig, ["epoch": k.epoch, "sealed": sealed, "issuer": me, "sig": sig])
    }

    // MARK: Approving other devices

    private var prompting: [String: DispatchWorkItem] = [:]
    /// Requests the person closed without answering, by device AND request time: the same device asking again (a new
    /// request) prompts again — before, a dismissed device was never prompted again.
    private var deferred: Set<String> = []
    private static func requestKey(_ r: VaultKeyRequest) -> String { "\(r.deviceId)@\(Int(r.requestedAt))" }

    private func updatePrompts(_ list: [VaultKeyRequest]) {
        let now = Date()
        let all = VaultLogic.checked(list, accountId: accountId ?? "").filter { $0.expiresAt > now && $0.deviceId != deviceId }
        // A request whose sealed name isn't opened yet waits for it (a moment), then shows.
        if all.contains(where: { named($0) == nil }) {
            Task { [weak self] in
                await self?.openProfiles(all)
                self?.updatePrompts(list)
            }
        }
        let live = all.compactMap(named)
        requests = live
        let ids = Set(live.map(\.deviceId))
        for id in prompting.keys where !ids.contains(id) { closePrompt(id) }
        for r in live where prompting[r.deviceId] == nil && !deferred.contains(Self.requestKey(r)) {
            if VaultTestHook.enabled {      // an isolated test run approves key requests itself
                deferred.insert(Self.requestKey(r))
                Task { do { try await approve(r) } catch { Log.warn("test approve", error) } }
                continue
            }
            prompt(r)
        }
    }

    /// Test hook: forget which envelope was opened, so the next round opens this Mac's envelope again (through the Core).
    func testReopenEnvelope() {
        updateMeta { $0.envelopeHash = nil }
        dirty = true
        CloudSync.shared.syncSoon()
    }

    private func prompt(_ r: VaultKeyRequest) {
        guard let words = r.words, r.encPublicKey != nil else {
            NSLog("%@", "[Melon] vault: key request from \(r.deviceId) has no registered keys")
            return
        }
        let id = r.deviceId
        let expire = DispatchWorkItem { [weak self] in self?.closePrompt(id) }
        prompting[id] = expire
        DispatchQueue.main.asyncAfter(deadline: .now() + max(1, r.expiresAt.timeIntervalSinceNow), execute: expire)
        let view = VaultApprovalView(request: r, words: words,
                                     approve: { [weak self] in try await self?.approve(r) },
                                     decline: { [weak self] in try await self?.decline(r) },
                                     close: { ApprovalPanels.dismiss(id: "vault:\(id)", byUser: true) })
        ApprovalPanels.show(id: "vault:\(id)", view) { [weak self] in
            self?.prompting.removeValue(forKey: id)?.cancel()
            self?.deferred.insert(Self.requestKey(r))
        }
        // Melon in the background, full screen on another desktop, or the Mac locked: a notification too.
        if !NSApp.isActive {
            Notifier.post(title: L10n.t("Approve {name}?", ["name": r.name]), body: L10n.t("It wants to sync with your Melon account. Open Melon to compare the codes: {words}", ["words": words]))
        }
    }

    private func closePrompt(_ id: String) {
        prompting.removeValue(forKey: id)?.cancel()
        ApprovalPanels.dismiss(id: "vault:\(id)")
    }

    func approve(_ r: VaultKeyRequest) async throws {
        guard let k = keyring, let enc = r.encPublicKey else { return }
        let env = try await sealedEnvelope(k, to: r.deviceId, encPublicKey: enc)
        do {
            _ = try await CloudClient.shared.json("PUT", "/v1/vault/envelopes/\(r.deviceId)", body: env.body, auth: true)
        } catch let e as CloudError where e.status == 404 {
            closePrompt(r.deviceId)
            throw VaultFailure.message(L10n.t("That request expired or was answered on another device."))
        } catch let e as CloudError where e.code == "stale_epoch" {
            dirty = true
            CloudSync.shared.syncSoon()
            throw VaultFailure.message(L10n.t("Your sync key just changed. Try again in a moment."))
        }
        updateMeta { m in
            if !m.holders.contains(r.deviceId) { m.holders.append(r.deviceId) }
            if let ed = r.publicKey {
                var p = m.pins ?? [:]
                p[r.deviceId] = VaultLogic.Pin(ed: ed, enc: enc)
                m.pins = p
            }
        }
        closePrompt(r.deviceId)
        RemoteAccessPrep.offerIfServingAccount()
        requests.removeAll { $0.deviceId == r.deviceId }
    }

    func decline(_ r: VaultKeyRequest) async throws {
        _ = try await CloudClient.shared.call("DELETE", "/v1/vault/requests/\(r.deviceId)", auth: true)
        closePrompt(r.deviceId)
        requests.removeAll { $0.deviceId == r.deviceId }
    }

    // MARK: Live frames

    /// Look at the vault again in the next round (something suggests it changed).
    func recheck() { dirty = true }

    /// A vault frame from `/v1/sync/live`. Returns whether it was one.
    @discardableResult
    func handleFrame(_ text: String) -> Bool {
        guard text.contains("\"vault-"), let d = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = d["type"] as? String, type.hasPrefix("vault-") else { return false }
        switch type {
        case "vault-request", "vault-envelope", "vault-rotated":
            // Check now: only marking it left a new device waiting until the next sync round, which an idle Mac might
            // not have for a long time.
            dirty = true
            CloudSync.shared.syncSoon()
        case "vault-declined":
            updateMeta { $0.declined = true }
            phase = .declined
            dismissWaiting()
        case "vault-resolved":
            if let id = d["deviceId"] as? String {
                closePrompt(id)
                requests.removeAll { $0.deviceId == id }
                if d["approved"] as? Bool == true { updateMeta { m in if !m.holders.contains(id) { m.holders.append(id) } } }
            }
        case "vault-reset":
            resetLocal()
            return true
        default: break
        }
        CloudSync.shared.syncSoon()
        return true
    }

    /// Sign-in changed or sync went off.
    func accountChanged(signedOutOf previous: String?) {
        if let previous {
            VaultKeyStore.forget(accountId: previous)
            if meta?.accountId == previous || meta == nil { try? FileManager.default.removeItem(at: metaFile) }
            meta = nil
        }
        keyring = nil
        phase = .off
        requests = []
        myWords = nil
        recoveryReminder = false
        dirty = true
        setupShown = false
        waitingShown = false
        setupKey = nil
        changedKey = nil
        acceptedKey = nil
        for id in prompting.keys { closePrompt(id) }
        deferred = []
        dismissWaiting()
    }
}
