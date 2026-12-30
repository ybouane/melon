#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import MelonVault

// Vault v1 for sync (docs/SYNC-E2E.md): the pure parts the phone's sync and key handling use. Sealing record data,
// opaque record ids, device envelopes and the decisions of the vault state machine. No I/O here: VaultService does that.

// MARK: - JSON ↔ JSONValue

extension JSON {
    /// MelonVault's JSON value (what is sealed: `canon` of it).
    var vaultValue: JSONValue {
        switch self {
        case .null: .null
        case .bool(let b): .bool(b)
        case .number(let n): .number(n)
        case .string(let s): .string(s)
        case .array(let a): .array(a.map(\.vaultValue))
        case .object(let o): .object(o.mapValues(\.vaultValue))
        }
    }

    init(_ v: JSONValue) {
        switch v {
        case .null: self = .null
        case .bool(let b): self = .bool(b)
        case .number(let n): self = .number(n)
        case .string(let s): self = .string(s)
        case .array(let a): self = .array(a.map(JSON.init))
        case .object(let o): self = .object(o.mapValues(JSON.init))
        }
    }
}

// MARK: - Wire shapes

/// `GET /v1/vault`.
struct VaultInfo: Equatable, Sendable {
    /// nil: the account has no vault yet.
    var epoch: Int?
    /// This device's envelope.
    var envelope: VaultEnvelope?
    var hasRecovery: Bool
    /// Pending key requests (only listed for devices that hold the key).
    var requests: [VaultKeyRequest]
    /// Who holds the current key, with each envelope's signed statement parts (only listed for holders).
    var holders: [VaultHolder]
    /// No vault now, but the account had one.
    var hadVault = false
    /// Whether this phone's envelope lets it manage the vault (nil: an older service).
    var trusted: Bool?
    /// The registered authority public key (b64u).
    var authority: String?

    init(epoch: Int?, envelope: VaultEnvelope?, hasRecovery: Bool = false, requests: [VaultKeyRequest] = [], holders: [VaultHolder] = []) {
        self.epoch = epoch
        self.envelope = envelope
        self.hasRecovery = hasRecovery
        self.requests = requests
        self.holders = holders
    }

    init(_ j: JSON) {
        epoch = j["epoch"]?.int
        envelope = j["envelope"].flatMap(VaultEnvelope.init)
        hasRecovery = j["hasRecovery"]?.bool ?? false
        requests = (j["requests"]?.array ?? []).compactMap(VaultKeyRequest.init)
        holders = (j["holders"]?.array ?? []).compactMap(VaultHolder.init)
        hadVault = j["hadVault"]?.bool ?? false
        trusted = j["trusted"]?.bool
        authority = j["authority"]?["publicKey"]?.string
    }
}

/// `GET /v1/vault` `holders[]`: a device holding an envelope, and what its issuer signed for it.
struct VaultHolder: Equatable, Sendable {
    var deviceId: String
    var epoch: Int
    var issuer: String
    var sig: String
    /// b64u(SHA-256(sealed)).
    var sealedHash: String

    init(deviceId: String, epoch: Int, issuer: String, sig: String, sealedHash: String) {
        self.deviceId = deviceId
        self.epoch = epoch
        self.issuer = issuer
        self.sig = sig
        self.sealedHash = sealedHash
    }

    init?(_ j: JSON) {
        guard let d = j["deviceId"]?.string, let e = j["epoch"]?.int, let i = j["issuer"]?.string, let s = j["sig"]?.string,
              let h = j["sealedHash"]?.string else { return nil }
        self.init(deviceId: d, epoch: e, issuer: i, sig: s, sealedHash: h)
    }
}

/// A device envelope: the keyring sealed to one device, signed by the device that made it.
struct VaultEnvelope: Equatable, Sendable {
    var epoch: Int
    var sealed: String
    var issuer: String
    var sig: String

    init(epoch: Int, sealed: String, issuer: String, sig: String) {
        self.epoch = epoch
        self.sealed = sealed
        self.issuer = issuer
        self.sig = sig
    }

    init?(_ j: JSON) {
        guard let e = j["epoch"]?.int, let s = j["sealed"]?.string, let i = j["issuer"]?.string, let g = j["sig"]?.string else { return nil }
        self.init(epoch: e, sealed: s, issuer: i, sig: g)
    }

    /// `{ epoch, sealed, issuer, sig }` (the body of `PUT /v1/vault/envelopes/:id` and `/v1/vault/self`).
    var json: JSON { ["epoch": .number(Double(epoch)), "sealed": .string(sealed), "issuer": .string(issuer), "sig": .string(sig)] }
    /// `{ sealed, issuer, sig }` (inside `init` and `rotate`).
    var bareJSON: JSON { ["sealed": .string(sealed), "issuer": .string(issuer), "sig": .string(sig)] }
}

/// `KeyRequest = { deviceId, profile, publicKey, encPublicKey, requestedAt }` (+ `name`/`platform` from older builds).
struct VaultKeyRequest: Equatable, Sendable {
    static let ttl: TimeInterval = 15 * 60
    static var unnamed: String { L("A new device") }

    var deviceId: String
    /// From the sealed `profile` once opened (§3a), else a plaintext name an older build sent, else `unnamed`.
    var name: String
    var platform: String
    var publicKey: String?
    var encPublicKey: String?
    /// Unix milliseconds.
    var requestedAt: Double
    /// The requester's name and platform, HPKE-sealed by it to this device.
    var profile: String?
    /// The requester's signature binding `encPublicKey` to it (nil: an older build).
    var encSig: String?

    /// false: a signature that doesn't check out. The request is then not shown and never approved.
    func keysAuthentic(accountId: String) -> Bool {
        guard let encSig else { return true }
        return VaultSync.deviceKeySigned(accountId: accountId, deviceId: deviceId, publicKey: publicKey, encPublicKey: encPublicKey, encSig: encSig)
    }

    init?(_ j: JSON) {
        guard let id = j["deviceId"]?.string else { return nil }
        deviceId = id
        name = j["name"]?.string ?? Self.unnamed
        platform = j["platform"]?.string ?? ""
        publicKey = j["publicKey"]?.string
        encPublicKey = j["encPublicKey"]?.string
        requestedAt = j["requestedAt"]?.number ?? 0
        profile = j["profile"]?.string
        encSig = j["encSig"]?.string
    }

    /// With the name and platform from the profile sealed to this device (`to`), when it opens.
    func opened(accountId: String, to: String, encryption: Curve25519.KeyAgreement.PrivateKey) -> VaultKeyRequest {
        guard let profile, let p = Vault.openJoinProfile(profile, encPrivateKey: encryption, accountId: accountId, from: deviceId, to: to)
        else { return self }
        var out = self
        out.name = p.name
        out.platform = p.platform
        return out
    }

    var expiresAt: Date { Date(timeIntervalSince1970: requestedAt / 1000 + Self.ttl) }
    /// The three short codes both screens show.
    var words: String? { publicKey.flatMap { Vault.deviceWords(edPublicKeyB64u: $0) } }
}

// MARK: - Records

enum VaultSync {
    /// Collections whose natural id would leak content: their record id is `opaqueId(collection, naturalKey)`.
    static let opaqueCollections: Set<String> = ["history", "extensions", "prefs", "passwords"]

    /// The natural key a record of an opaque collection is addressed by (it also travels inside the sealed data).
    static func naturalKey(collection: String, data: JSON) -> String? {
        switch collection {
        case "history": return data["url"]?.string
        case "extensions":
            guard let p = data["profileId"]?.string, let e = data["extId"]?.string else { return nil }
            return "\(p):\(e)"
        case "passwords":
            guard let p = data["profileId"]?.string, let o = data["origin"]?.string else { return nil }
            return "\(p)\n\(o)\n\(data["username"]?.string ?? "")"
        case "prefs": return data["name"]?.string ?? data["key"]?.string
        default: return nil
        }
    }

    /// The record id on the wire: the opaque id for history/extensions/prefs/passwords, the record's own (random) id
    /// otherwise. nil when an opaque collection's data has no natural key.
    static func recordId(_ k: Keyring, collection: String, id: String, data: JSON?) -> String? {
        guard opaqueCollections.contains(collection) else { return id }
        guard let data, let nk = naturalKey(collection: collection, data: data) else { return nil }
        return Vault.opaqueId(k, collection: collection, naturalKey: nk)
    }

    /// A record's `data` for the wire: sealed under the current epoch, `null` for a tombstone.
    static func seal(_ k: Keyring, collection: String, id: String, data: JSON?) throws -> JSON {
        guard let data, data != .null else { return .null }
        return JSON(try Vault.sealRecord(k, collection: collection, id: id, data: data.vaultValue).jsonValue)
    }

    /// Opened record data and the epoch it was sealed under; nil when it doesn't open (never apply such a record).
    static func open(_ k: Keyring, collection: String, id: String, data: JSON) -> (data: JSON, epoch: Int)? {
        guard let sealed = SealedRecord(json: data.vaultValue),
              let v = Vault.openRecord(k, collection: collection, id: id, sealed: sealed) else { return nil }
        return (JSON(v), sealed.e)
    }

    static func isSealed(_ data: JSON) -> Bool { Vault.isSealed(data.vaultValue) }

    /// The existing-data check (§4): a keyring is accepted only if, when the account has any live record, at least one
    /// of them opens with it. `records` are pull records (`collection`, `id`, `data`).
    enum DataCheck: Equatable { case noData, opens, refused }

    static func check(_ k: Keyring, records: [JSON]) -> DataCheck {
        var live = false
        for r in records {
            guard let c = r["collection"]?.string, let id = r["id"]?.string, let d = r["data"], d != .null else { continue }
            live = true
            if open(k, collection: c, id: id, data: d) != nil { return .opens }
        }
        return live ? .refused : .noData
    }

    /// A keyring that replaces `old` (after a rotation) must keep every older account key and the id/discovery keys:
    /// then it opens everything the old one did, which is what the existing-data check would prove.
    static func continues(_ new: Keyring, from old: Keyring) -> Bool {
        new.accountId == old.accountId && new.idKey == old.idKey && new.discoveryKey == old.discoveryKey
            && new.epoch >= old.epoch && old.keys.allSatisfy { new.keys[$0.key] == $0.value }
    }

    // MARK: Envelopes

    /// The keyring sealed to `deviceId`'s X25519 key, signed by this device (`issuer` = this device's cloud id).
    static func makeEnvelope(_ k: Keyring, accountId: String, deviceId: String, encPublicKey: String, issuer: String,
                             signing: Curve25519.Signing.PrivateKey) throws -> VaultEnvelope {
        guard let raw = MelonVault.B64U.decode(encPublicKey),
              let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw) else { throw VaultSyncError.badDeviceKey }
        let sealed = try Vault.sealEnvelope(k, deviceId: deviceId, encPublicKey: pub)
        guard let statement = Vault.envelopeStatement(accountId: accountId, deviceId: deviceId, epoch: k.epoch, sealed: sealed, issuer: issuer)
        else { throw VaultSyncError.badEnvelope }
        let sig = try signing.signature(for: statement)
        return VaultEnvelope(epoch: k.epoch, sealed: sealed, issuer: issuer, sig: MelonVault.B64U.encode(sig))
    }

    /// Opens this device's envelope after checking the issuer's signature with its registered Ed25519 key
    /// (`issuerKeys`: cloud device id → b64u public key, from `GET /v1/account`). The caller still runs the
    /// existing-data check (or `continues`).
    static func openEnvelope(_ env: VaultEnvelope, accountId: String, deviceId: String, issuerKeys: [String: String],
                             encryption: Curve25519.KeyAgreement.PrivateKey) throws -> Keyring {
        guard let pubB64 = issuerKeys[env.issuer], let pubRaw = MelonVault.B64U.decode(pubB64),
              let pub = try? Curve25519.Signing.PublicKey(rawRepresentation: pubRaw) else { throw VaultSyncError.unknownIssuer }
        guard let statement = Vault.envelopeStatement(accountId: accountId, deviceId: deviceId, epoch: env.epoch, sealed: env.sealed,
                                                      issuer: env.issuer),
              let sig = MelonVault.B64U.decode(env.sig), pub.isValidSignature(sig, for: statement) else { throw VaultSyncError.badSignature }
        guard let k = Vault.openEnvelope(env.sealed, encPrivateKey: encryption, accountId: accountId, deviceId: deviceId, epoch: env.epoch)
        else { throw VaultSyncError.badEnvelope }
        return k
    }

    // MARK: Device keys

    static func deviceKeySigned(accountId: String, deviceId: String, publicKey: String?, encPublicKey: String?, encSig: String) -> Bool {
        guard let encPublicKey, let raw = publicKey.flatMap(MelonVault.B64U.decode),
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
              let sig = MelonVault.B64U.decode(encSig) else { return false }
        return key.isValidSignature(sig, for: Vault.deviceKeyStatement(accountId: accountId, deviceId: deviceId, encPublicKey: encPublicKey))
    }

    /// The X25519 key a rotation may seal the new key to for one device of `GET /v1/account`, or nil: the key in its
    /// profile sealed at the current epoch; else the one this phone approved or sealed to before (it mustn't have
    /// changed); else the listed one, unless its signature is wrong.
    static func rotationKey(accountId: String, device d: JSON, sealed: DeviceProfile?, pin: DevicePin?) -> String? {
        if let enc = sealed?.encPub { return enc }
        guard let id = d["id"]?.string, let enc = d["encPublicKey"]?.string, !enc.isEmpty else { return nil }
        if let pin { return pin.enc == enc && pin.ed == d["publicKey"]?.string ? enc : nil }
        if let sig = d["encSig"]?.string,
           !deviceKeySigned(accountId: accountId, deviceId: id, publicKey: d["publicKey"]?.string, encPublicKey: enc, encSig: sig) { return nil }
        return enc
    }

    // MARK: Record proofs

    static func proof(_ k: Keyring, collection: String, id: String, hlc: String, data: JSON) -> JSON {
        Vault.recordProof(k, collection: collection, id: id, hlc: hlc, data: data.vaultValue).map { JSON($0.jsonValue) } ?? .null
    }

    /// `record` as the service sent it (`collection`, `id`, `hlc`, `data`, `proof`).
    static func checkProof(_ k: Keyring, _ record: JSON) -> RecordProofCheck {
        guard let c = record["collection"]?.string, let id = record["id"]?.string, let hlc = record["hlc"]?.string else { return .none }
        return Vault.checkRecordProof(k, collection: c, id: id, hlc: hlc, data: (record["data"] ?? .null).vaultValue,
                                      proof: record["proof"].flatMap { RecordProof(json: $0.vaultValue) })
    }

    // MARK: Verified holders

    /// `"melon-envelope/1\n" ‖ canon({ accountId, deviceId, epoch, sealedHash, issuer })`.
    static func holderStatement(accountId: String, _ h: VaultHolder) -> Data {
        let body: JSONValue = ["accountId": .string(accountId), "deviceId": .string(h.deviceId), "epoch": .number(Double(h.epoch)),
                               "sealedHash": .string(h.sealedHash), "issuer": .string(h.issuer)]
        return Data("melon-envelope/1\n".utf8) + body.canonicalData
    }

    /// The devices a rotation may seal the new key to (docs/SYNC-E2E.md "Verified holders"): this device and the ones it
    /// knows hold the key, then, to a fixed point, every listed holder whose envelope was signed (with the key
    /// `deviceKeys` registers for it) by an already trusted device other than itself. A holder the cloud added on its own,
    /// a self-issued envelope nobody here knows of, or a forged signature gets nothing.
    static func verifiedHolders(accountId: String, selfId: String, known: Set<String>, holders: [VaultHolder],
                                deviceKeys: [String: String]) -> Set<String> {
        var trusted = known.union([selfId])
        var changed = true
        while changed {
            changed = false
            for h in holders where !trusted.contains(h.deviceId) && h.issuer != h.deviceId && trusted.contains(h.issuer) {
                guard let pk = deviceKeys[h.issuer].flatMap(MelonVault.B64U.decode),
                      let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pk),
                      let sig = MelonVault.B64U.decode(h.sig),
                      key.isValidSignature(sig, for: holderStatement(accountId: accountId, h)) else { continue }
                trusted.insert(h.deviceId)
                changed = true
            }
        }
        return trusted
    }

    // MARK: State machine

    enum Decision: Equatable {
        /// The account has no vault: this is its first device (any keyring held is from a reset vault: drop it).
        case create
        /// The keyring held is current.
        case ready
        /// There is an envelope for this device to open (first time, or after a rotation).
        case openEnvelope(VaultEnvelope)
        /// No envelope for this device: ask another device (or use the recovery key).
        case request
    }

    static func decide(_ info: VaultInfo, keyring: Keyring?, accountId: String) -> Decision {
        guard let epoch = info.epoch else { return .create }
        let held = keyring.flatMap { $0.accountId == accountId ? $0 : nil }
        if let held, held.epoch == epoch { return .ready }
        if let env = info.envelope, env.epoch == epoch { return .openEnvelope(env) }
        return .request
    }

    /// Records the first device re-uploads after `init` (which deleted every readable record): its local state, with
    /// history/extensions/prefs moved to their opaque ids. Legacy password records (sealed with the old Mac-only key)
    /// can't be opened here and are dropped; the Macs re-upload theirs.
    static func reupload(_ k: Keyring, records: [(collection: String, id: String, data: JSON, hlc: String)]) -> [(collection: String, id: String, data: JSON, hlc: String)] {
        records.compactMap { r in
            if r.collection == "passwords" && r.data["box"] != nil { return nil }
            guard let id = recordId(k, collection: r.collection, id: r.id, data: r.data) else { return nil }
            return (r.collection, id, r.data, r.hlc)
        }
    }
}

/// Another device's keys as this phone approved or sealed to them: a key that changes afterwards gets nothing.
struct DevicePin: Codable, Equatable, Sendable {
    var ed: String
    var enc: String
}

enum VaultSyncError: Error, Equatable, LocalizedError {
    case badDeviceKey, unknownIssuer, badSignature, badEnvelope, refused, badRecovery, noRecovery
    /// The key offered isn't the one this phone held (or a rotation of it). `id`: its anchor's.
    case changed(id: String)

    var errorDescription: String? {
        switch self {
        case .changed: L("Sync was reset on another device.")
        case .badDeviceKey: L("That device's keys aren't registered.")
        case .unknownIssuer: L("The key came from a device that isn't on your account.")
        case .badSignature: L("The key's signature doesn't check out, so Melon didn't use it.")
        case .badEnvelope: MelonPlatform.name == "ios" ? L("The key couldn't be opened on this iPhone.") : L("The key couldn't be opened on this device.")
        case .refused: L("The key doesn't open your synced data, so Melon didn't use it.")
        case .badRecovery: L("These words don't open this account's sync. Check that they're the latest recovery key.")
        case .noRecovery: L("This account has no recovery key.")
        }
    }
}
