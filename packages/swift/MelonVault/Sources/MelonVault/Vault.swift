import CryptoKit
import Foundation

// Vault v1 (docs/SYNC-E2E.md): the account keyring, record encryption, opaque record ids, device and recovery envelopes,
// and encrypted server addresses. The Swift twin of core/src/secure/vault.ts: every deterministic output is byte-for-byte
// identical, checked against core/test/fixtures/vault-vectors.json and by round trips with Node.

// MARK: - Keyring

/// The secret every device of an account holds (in the OS keychain, never synced by the OS):
/// `{ v: 1, epoch, keys: { "1": b64u(AK[1]), …, "e": b64u(AK[e]) }, idKey, discoveryKey, accountId, recoveryPublicKey }`.
/// Old epochs stay in it so older records still open.
public struct Keyring: Codable, Hashable, Sendable {
    /// Always 1.
    public var v: Int
    /// The current epoch: new records are sealed under `keys[String(epoch)]`.
    public var epoch: Int
    /// Account key per epoch, base64url (32 bytes each).
    public var keys: [String: String]
    /// Id key `IK` (base64url, 32 bytes), for `opaqueId`. Never rotated.
    public var idKey: String
    /// Discovery key `DK` (base64url, 32 bytes), for server lease keys. Never rotated.
    public var discoveryKey: String
    public var accountId: String
    /// The X25519 public key the recovery key stands for (base64url, `Vault.recoveryPublicKey(recoveryKey:)`): any
    /// device can re-seal the recovery envelope to it; only the 24 words open it.
    public var recoveryPublicKey: String

    public init(v: Int = 1, epoch: Int, keys: [String: String], idKey: String, discoveryKey: String, accountId: String,
                recoveryPublicKey: String) {
        self.v = v
        self.epoch = epoch
        self.keys = keys
        self.idKey = idKey
        self.discoveryKey = discoveryKey
        self.accountId = accountId
        self.recoveryPublicKey = recoveryPublicKey
    }

    /// A brand-new keyring (first device of an account): epoch 1, fresh random `AK[1]`, `IK`, `DK`, and the public key
    /// of `recoveryKey` (the 32-byte `R` the person is shown as 24 words; make it with `Vault.newRecoveryKey()`).
    public static func new(accountId: String, recoveryKey: Data) -> Keyring {
        Keyring(epoch: 1, keys: ["1": B64U.encode(randomBytes(32))], idKey: B64U.encode(randomBytes(32)),
                discoveryKey: B64U.encode(randomBytes(32)), accountId: accountId,
                recoveryPublicKey: Vault.recoveryPublicKey(recoveryKey: recoveryKey))
    }

    /// A new recovery key: `rotated()` (so every device gets a keyring naming the new recovery public key) with the
    /// public key of `recoveryKey`. Seal the recovery envelope again (`Vault.sealRecovery`) and the device envelopes.
    public func withNewRecovery(recoveryKey: Data) -> Keyring {
        var k = rotated()
        k.recoveryPublicKey = Vault.recoveryPublicKey(recoveryKey: recoveryKey)
        return k
    }

    /// A new epoch (after removing a device): a fresh account key; the id and discovery keys never change.
    public func rotated() -> Keyring {
        var k = self
        k.epoch = epoch + 1
        k.keys[String(k.epoch)] = B64U.encode(randomBytes(32))
        return k
    }

    /// `AK[e]`, nil when the keyring doesn't hold that epoch.
    public func accountKey(epoch e: Int) -> Data? {
        keys[String(e)].flatMap(B64U.decode)
    }

    /// `RK[e] = HKDF(AK[e], "records", 32)`, nil when the keyring doesn't hold that epoch.
    public func recordsKey(epoch e: Int) -> SymmetricKey? {
        recordsKeyData(epoch: e).map { SymmetricKey(data: $0) }
    }

    func recordsKeyData(epoch e: Int) -> Data? {
        accountKey(epoch: e).map { Vault.hkdf($0, "records") }
    }

    /// `NK[e] = HKDF(AK[e], "notes", 32)` (docs/NOTES.md §2): seals `notes` and `noteops` records, and is all a notes
    /// host (the Core) is given. nil when the keyring doesn't hold that epoch.
    public func notesKeyData(epoch e: Int) -> Data? {
        accountKey(epoch: e).map { Vault.hkdf($0, "notes") }
    }

    /// Every epoch's notes key, `{ "<epoch>": b64u(NK[epoch]) }`, for handing to the Core.
    public var notesKeys: [String: String] {
        var out: [String: String] = [:]
        for k in keys.keys { if let e = Int(k), let nk = notesKeyData(epoch: e) { out[k] = B64U.encode(nk) } }
        return out
    }

    /// The keyring as a JSON value (what `canon` is applied to when it is sealed).
    public var jsonValue: JSONValue {
        .object([
            "v": .number(Double(v)), "epoch": .number(Double(epoch)), "keys": .object(keys.mapValues(JSONValue.string)),
            "idKey": .string(idKey), "discoveryKey": .string(discoveryKey), "accountId": .string(accountId),
            "recoveryPublicKey": .string(recoveryPublicKey),
        ])
    }

    /// `canon(keyring)`, UTF-8: the exact plaintext of envelopes and the recovery box.
    public var canonicalData: Data { jsonValue.canonicalData }

    /// Reads a keyring from its JSON form; nil when a field is missing or has the wrong type. Extra fields are dropped.
    public init?(json: JSONValue) {
        guard let v = json["v"]?.safeIntegerValue, let epoch = json["epoch"]?.safeIntegerValue,
              let keysObj = json["keys"]?.objectValue, let idKey = json["idKey"]?.stringValue,
              let discoveryKey = json["discoveryKey"]?.stringValue, let accountId = json["accountId"]?.stringValue,
              let recoveryPublicKey = json["recoveryPublicKey"]?.stringValue
        else { return nil }
        var keys: [String: String] = [:]
        for (e, s) in keysObj {
            guard let s = s.stringValue else { return nil }
            keys[e] = s
        }
        self.init(v: v, epoch: epoch, keys: keys, idKey: idKey, discoveryKey: discoveryKey, accountId: accountId,
                  recoveryPublicKey: recoveryPublicKey)
    }
}

// MARK: - Sealed forms

/// A sealed record's `data`: `{ v: 2, e, n: b64u(12-byte nonce), c: b64u(ciphertext ‖ tag) }`.
public struct SealedRecord: Codable, Hashable, Sendable {
    /// Always 2.
    public var v: Int
    public var e: Int
    public var n: String
    public var c: String

    public init(v: Int = 2, e: Int, n: String, c: String) {
        self.v = v
        self.e = e
        self.n = n
        self.c = c
    }

    /// Reads `{v:2,e,n,c}` with the same checks as Node's `openRecord` (v === 2, e a safe integer, n and c strings).
    public init?(json: JSONValue) {
        guard json["v"] == .number(2), let e = json["e"]?.safeIntegerValue, let n = json["n"]?.stringValue,
              let c = json["c"]?.stringValue else { return nil }
        self.init(e: e, n: n, c: c)
    }

    public var jsonValue: JSONValue {
        .object(["v": .number(Double(v)), "e": .number(Double(e)), "n": .string(n), "c": .string(c)])
    }
}

/// The recovery envelope `{ e, c }`: `c = b64u(HPKE.seal(recoveryPublicKey, info "melon-recovery/1",
/// aad accountId ‖ "\n" ‖ e, canon(keyring)))` (`enc ‖ ct`, random ephemeral).
public struct RecoveryBox: Codable, Hashable, Sendable {
    public var e: Int
    public var c: String

    public init(e: Int, c: String) {
        self.e = e
        self.c = c
    }

    /// Reads `{ e, c }`; nil when `e` isn't a safe integer or `c` isn't a string.
    public init?(json: JSONValue) {
        guard let e = json["e"]?.safeIntegerValue, let c = json["c"]?.stringValue else { return nil }
        self.init(e: e, c: c)
    }

    public var jsonValue: JSONValue { .object(["e": .number(Double(e)), "c": .string(c)]) }
}

/// A lease's `box = { n, c }`: ChaCha20-Poly1305 with the server's lease key.
public struct SealedBox: Codable, Hashable, Sendable {
    public var n: String
    public var c: String

    public init(n: String, c: String) {
        self.n = n
        self.c = c
    }

    public init?(json: JSONValue) {
        guard let n = json["n"]?.stringValue, let c = json["c"]?.stringValue else { return nil }
        self.init(n: n, c: c)
    }

    public var jsonValue: JSONValue { .object(["n": .string(n), "c": .string(c)]) }
}

// MARK: - Device profile

/// A device's name and platform as the account's devices show it (docs/SYNC-E2E.md §3a). Melon Cloud only holds it sealed.
public struct DeviceProfile: Hashable, Sendable {
    public var name: String
    public var platform: String
    /// The device's encryption key (base64url), in the copy sealed with the account key: only the account's devices can
    /// write it, so a key change seals to this one and never to the one the cloud lists.
    public var enc: String?

    public init(name: String, platform: String, enc: String? = nil) {
        self.name = name
        self.platform = platform
        self.enc = enc
    }

    /// As readers accept it (the same rules as Node's `cleanProfile`): control characters removed, the name trimmed to
    /// 80 characters and non-empty, the platform reduced to `[a-z0-9._-]` (≤ 32).
    public init?(json: JSONValue) {
        guard let n = json["name"]?.stringValue, let p = json["platform"]?.stringValue else { return nil }
        let cleaned = String(String.UnicodeScalarView(n.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f }))
            .trimmingCharacters(in: .whitespaces)
        let name = String(cleaned.utf16.prefix(80)) ?? String(cleaned.prefix(80))
        guard !name.isEmpty else { return nil }
        let allowed = Set("abcdefghijklmnopqrstuvwxyz0123456789._-".unicodeScalars)
        self.name = name
        self.platform = String(String.UnicodeScalarView(p.unicodeScalars.filter { allowed.contains($0) }).prefix(32))
        if let e = json["enc"]?.stringValue, e.utf8.count == 43, B64U.decode(e)?.count == 32 { enc = e }
    }

    public var jsonValue: JSONValue {
        var o: [String: JSONValue] = ["name": .string(name), "platform": .string(platform)]
        if let enc { o["enc"] = .string(enc) }
        return .object(o)
    }
}

// MARK: - Vault

/// Vault v1 operations. All functions are pure (apart from random nonces) and thread-safe.
public enum Vault {
    /// The HPKE `info` and the HKDF salt.
    public static let label = "melon-vault/1"
    static let salt = Data(label.utf8)

    /// `HKDF-SHA256(ikm, salt "melon-vault/1", info, n)`.
    static func hkdf(_ ikm: Data, _ info: String, _ n: Int = 32) -> Data {
        Crypto.hkdf(ikm: ikm, salt: salt, info: Data(info.utf8), len: n)
    }

    // MARK: Account access (docs/ACCOUNT-ACCESS.md)

    /// The account access key for one server at one epoch: Ed25519 from seed `HKDF(AK[e], "access\n" ‖ serverId)`. Every
    /// device of the account derives the same key; the server stores its public key and admits a device that signs its
    /// handshake with it. nil when the keyring lacks that epoch.
    public static func accountAccessKey(_ keyring: Keyring, serverId: String, epoch: Int? = nil) -> Curve25519.Signing.PrivateKey? {
        guard let ak = keyring.accountKey(epoch: epoch ?? keyring.epoch) else { return nil }
        return try? Curve25519.Signing.PrivateKey(rawRepresentation: hkdf(ak, "access\n\(serverId)"))
    }

    /// What an account device signs in ClientHello: `"melon-account-access/1\n" ‖ h2 ‖ edPub` (edPub as its b64u text).
    public static func accountProofMessage(h2: Data, edPub: String) -> Data {
        Data("melon-account-access/1\n".utf8) + h2 + Data(edPub.utf8)
    }

    // MARK: Records

    static func recordAad(_ collection: String, _ id: String, _ e: Int) -> Data {
        Data("melon-rec/1\n\(collection)\n\(id)\n\(e)".utf8)
    }

    // MARK: Padding (docs/SYNC-E2E.md §2)

    /// Largest padded plaintext: its sealed record (base64url + wrapper) stays under Melon Cloud's 64 KB per-record limit.
    public static let padMax = 48_000

    /// The length a plaintext of `n` bytes is padded to: the next multiple of 256 bytes up to 4 KiB, of 4 KiB beyond,
    /// never past `padMax` (a longer plaintext isn't padded). Melon Cloud then sees size buckets, not exact sizes.
    public static func paddedLength(_ n: Int) -> Int {
        let b = n <= 4096 ? max(256, (n + 255) / 256 * 256) : (n + 4095) / 4096 * 4096
        return n >= padMax ? n : min(b, padMax)
    }

    /// `canon(value)` followed by spaces up to its bucket. Every JSON reader skips trailing whitespace, so a padded
    /// plaintext opens in older builds exactly as before.
    public static func paddedJSON(_ value: JSONValue) -> Data {
        var d = value.canonicalData
        d.append(Data(repeating: 0x20, count: paddedLength(d.count) - d.count))
        return d
    }

    /// Seals a record's `data` under the keyring's current epoch, bound to its collection and id
    /// (AAD `"melon-rec/1\n" ‖ collection ‖ "\n" ‖ id ‖ "\n" ‖ e`). `nonce` (12 bytes) is for test vectors only;
    /// leave it nil. Tombstones (`data: null`) aren't sealed: the caller sends `null`.
    public static func sealRecord(_ keyring: Keyring, collection: String, id: String, data: JSONValue,
                                  nonce: Data? = nil) throws -> SealedRecord {
        guard let key = keyring.recordsKeyData(epoch: keyring.epoch) else { throw VaultError.missingEpoch(keyring.epoch) }
        let n = nonce ?? randomBytes(12)
        guard n.count == 12 else { throw VaultError.badNonce }
        let c = try Crypto.aeadSeal(key: key, nonce: n, aad: recordAad(collection, id, keyring.epoch), plaintext: paddedJSON(data))
        return SealedRecord(e: keyring.epoch, n: B64U.encode(n), c: B64U.encode(c))
    }

    /// The record's data, or nil when it can't be opened: not a `{v:2,e,n,c}` object, an epoch the keyring doesn't
    /// hold, tampered, or moved to another id or collection. Never throws. Such a record must be ignored, not applied.
    public static func openRecord(_ keyring: Keyring, collection: String, id: String, record: JSONValue) -> JSONValue? {
        guard let r = SealedRecord(json: record) else { return nil }
        return openRecord(keyring, collection: collection, id: id, sealed: r)
    }

    /// `openRecord` for an already-decoded `SealedRecord`.
    public static func openRecord(_ keyring: Keyring, collection: String, id: String, sealed r: SealedRecord) -> JSONValue? {
        guard r.v == 2, let key = keyring.recordsKeyData(epoch: r.e), let n = B64U.decode(r.n), let c = B64U.decode(r.c),
              let pt = Crypto.aeadOpen(key: key, nonce: n, aad: recordAad(collection, id, r.e), ciphertext: c)
        else { return nil }
        return JSONValue.parse(pt)
    }

    /// Seals a notes record (`notes` / `noteops`) with `NK[e]` instead of `RK[e]`; otherwise exactly `sealRecord`.
    public static func sealNotesRecord(key: Data, epoch e: Int, collection: String, id: String, data: JSONValue,
                                       nonce: Data? = nil) throws -> SealedRecord {
        let n = nonce ?? randomBytes(12)
        guard n.count == 12 else { throw VaultError.badNonce }
        let c = try Crypto.aeadSeal(key: key, nonce: n, aad: recordAad(collection, id, e), plaintext: paddedJSON(data))
        return SealedRecord(e: e, n: B64U.encode(n), c: B64U.encode(c))
    }

    /// Opens a notes record with the notes key of its epoch (`keys[e]`); nil as `openRecord`.
    public static func openNotesRecord(keys: [Int: Data], collection: String, id: String, record: JSONValue) -> JSONValue? {
        guard let r = SealedRecord(json: record), r.v == 2, let key = keys[r.e], let n = B64U.decode(r.n),
              let c = B64U.decode(r.c),
              let pt = Crypto.aeadOpen(key: key, nonce: n, aad: recordAad(collection, id, r.e), ciphertext: c)
        else { return nil }
        return JSONValue.parse(pt)
    }

    /// Whether a record's `data` is in the sealed form (`v == 2` with string `n` and `c`), as Node's `isSealed`.
    public static func isSealed(_ data: JSONValue) -> Bool {
        data["v"] == .number(2) && data["n"]?.stringValue != nil && data["c"]?.stringValue != nil
    }

    // MARK: Opaque ids

    /// `b64u(HMAC-SHA256(IK, collection ‖ "\n" ‖ naturalKey))[0:32]`: the record id for collections whose natural id
    /// would leak content (`history`, `extensions`, `prefs`, `passwords`). Stable across epochs. nil only when the
    /// keyring's `idKey` isn't base64url.
    public static func opaqueId(_ keyring: Keyring, collection: String, naturalKey: String) -> String? {
        guard let ik = B64U.decode(keyring.idKey) else { return nil }
        return String(B64U.encode(Crypto.hmac(key: ik, Data("\(collection)\n\(naturalKey)".utf8))).prefix(32))
    }

    // MARK: Device profiles (docs/SYNC-E2E.md §3a)

    /// The record "collection" a device's own sealed profile uses (not a sync collection).
    public static let deviceProfileCollection = "device-profile"
    /// The HPKE `info` of a profile a new device seals to another device in its key request.
    public static let joinProfileLabel = "melon-device-profile/1"

    /// A device's own name and platform, sealed with the account's records key for the account's device list
    /// (`PUT /v1/account/device-profile`): a record of collection "device-profile" whose id is its cloud device id.
    public static func sealDeviceProfile(_ keyring: Keyring, deviceId: String, profile: DeviceProfile,
                                         nonce: Data? = nil) throws -> SealedRecord {
        try sealRecord(keyring, collection: deviceProfileCollection, id: deviceId, data: profile.jsonValue, nonce: nonce)
    }

    /// The profile `GET /v1/account` lists for `deviceId`, or nil (none, another device's, another account's, tampered).
    public static func openDeviceProfile(_ keyring: Keyring, deviceId: String, sealed: JSONValue) -> DeviceProfile? {
        openRecord(keyring, collection: deviceProfileCollection, id: deviceId, record: sealed).flatMap(DeviceProfile.init(json:))
    }

    static func joinAad(_ accountId: String, _ from: String, _ to: String) -> Data { Data("\(accountId)\n\(from)\n\(to)".utf8) }

    /// A new device's profile for one other device of the account, before it has the keyring (`POST /v1/vault/request`
    /// `profiles`): `b64u(HPKE.seal(to's encPublicKey, info "melon-device-profile/1", aad accountId ‖ "\n" ‖ from ‖ "\n" ‖ to,
    /// padded canon(profile)))`.
    public static func sealJoinProfile(_ profile: DeviceProfile, accountId: String, from: String, to: String,
                                       encPublicKey: Curve25519.KeyAgreement.PublicKey) throws -> String {
        B64U.encode(try MelonHPKE.seal(recipient: encPublicKey, info: joinProfileLabel, plaintext: paddedJSON(profile.jsonValue),
                                       aad: joinAad(accountId, from, to)))
    }

    /// Opens a key request's profile sealed to this device. nil unless it opens for exactly this account, sender and recipient.
    public static func openJoinProfile(_ sealed: String, encPrivateKey: Curve25519.KeyAgreement.PrivateKey,
                                       accountId: String, from: String, to: String) -> DeviceProfile? {
        guard let raw = B64U.decode(sealed),
              let pt = try? MelonHPKE.open(recipient: encPrivateKey, info: joinProfileLabel, sealed: raw, aad: joinAad(accountId, from, to)),
              let json = JSONValue.parse(pt)
        else { return nil }
        return DeviceProfile(json: json)
    }

    // MARK: Device envelopes

    static func envelopeAad(_ accountId: String, _ deviceId: String, _ e: Int) -> Data {
        Data("\(accountId)\n\(deviceId)\n\(e)".utf8)
    }

    /// The keyring sealed to a device's X25519 encryption key: `b64u(HPKE.seal(encPublicKey, info "melon-vault/1",
    /// aad accountId ‖ "\n" ‖ deviceId ‖ "\n" ‖ epoch, canon(keyring)))`. `deviceId` is the recipient's cloud device id.
    public static func sealEnvelope(_ keyring: Keyring, deviceId: String,
                                    encPublicKey: Curve25519.KeyAgreement.PublicKey) throws -> String {
        B64U.encode(try MelonHPKE.seal(recipient: encPublicKey, info: label, plaintext: keyring.canonicalData,
                                       aad: envelopeAad(keyring.accountId, deviceId, keyring.epoch)))
    }

    /// Opens an envelope addressed to this device. nil unless it opens for exactly this account, device and epoch and
    /// holds a v1 keyring of that account and epoch (with a `recoveryPublicKey`). The caller still checks the issuer's signature
    /// (`envelopeStatement`) and that the keyring opens the account's existing data (docs/SYNC-E2E.md §4).
    public static func openEnvelope(_ sealed: String, encPrivateKey: Curve25519.KeyAgreement.PrivateKey,
                                    accountId: String, deviceId: String, epoch: Int) -> Keyring? {
        guard let raw = B64U.decode(sealed),
              let pt = try? MelonHPKE.open(recipient: encPrivateKey, info: label, sealed: raw,
                                           aad: envelopeAad(accountId, deviceId, epoch)),
              let json = JSONValue.parse(pt), let k = Keyring(json: json),
              k.v == 1, k.epoch == epoch, k.accountId == accountId
        else { return nil }
        return k
    }

    /// What the issuing device signs (Ed25519, `Curve25519.Signing`) for an envelope it made:
    /// `"melon-envelope/1\n" ‖ canon({ accountId, deviceId, epoch, sealedHash: b64u(SHA-256(sealed bytes)), issuer })`.
    /// `sealed` is the b64u string `sealEnvelope` returned; `issuer` is the signer's cloud device id. nil only when
    /// `sealed` isn't base64url.
    public static func envelopeStatement(accountId: String, deviceId: String, epoch: Int, sealed: String,
                                         issuer: String) -> Data? {
        guard let raw = B64U.decode(sealed) else { return nil }
        let body: JSONValue = [
            "accountId": .string(accountId), "deviceId": .string(deviceId), "epoch": .number(Double(epoch)),
            "sealedHash": .string(B64U.encode(Data(SHA256.hash(data: raw)))), "issuer": .string(issuer),
        ]
        return Data("melon-envelope/1\n".utf8) + body.canonicalData
    }

    // MARK: Recovery

    /// The HPKE `info` of the recovery envelope.
    public static let recoveryLabel = "melon-recovery/1"

    static func recoveryAad(_ accountId: String, _ e: Int) -> Data { Data("\(accountId)\n\(e)".utf8) }

    /// A fresh 32-byte recovery key `R` (show it with `recoveryWords(from:)`).
    public static func newRecoveryKey() -> Data { randomBytes(32) }

    /// The X25519 key pair the recovery key stands for: private key = `HKDF(R, "recovery", 32)` as raw X25519 bytes.
    public static func recoveryKeyPair(recoveryKey: Data) -> Curve25519.KeyAgreement.PrivateKey {
        // 32 bytes is always a valid raw X25519 private key (CryptoKit clamps it, as X25519 does).
        try! Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hkdf(recoveryKey, "recovery"))
    }

    /// The recovery key's public key, base64url: what `Keyring.recoveryPublicKey` holds.
    public static func recoveryPublicKey(recoveryKey: Data) -> String {
        B64U.encode(recoveryKeyPair(recoveryKey: recoveryKey).publicKey.rawRepresentation)
    }

    /// The recovery envelope: `canon(keyring)` HPKE-sealed to the keyring's own `recoveryPublicKey` (info
    /// "melon-recovery/1", aad `accountId ‖ "\n" ‖ epoch`). Needs no recovery key, so any device holding the keyring can
    /// re-seal it (after a rotation). Throws when `recoveryPublicKey` isn't a valid X25519 key.
    public static func sealRecovery(_ keyring: Keyring) throws -> RecoveryBox {
        guard let raw = B64U.decode(keyring.recoveryPublicKey),
              let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw)
        else { throw VaultError.badRecoveryPublicKey }
        let c = try MelonHPKE.seal(recipient: pub, info: recoveryLabel, plaintext: keyring.canonicalData,
                                   aad: recoveryAad(keyring.accountId, keyring.epoch))
        return RecoveryBox(e: keyring.epoch, c: B64U.encode(c))
    }

    /// Opens the recovery envelope with `R`. Returns the keyring only when it opens and is a v1 keyring of `accountId`,
    /// of epoch `box.e`, naming this recovery key's public key. nil otherwise (wrong words, another account, a replayed
    /// epoch, tampering). Never throws. The caller still checks the keyring opens existing data (§4).
    public static func openRecovery(_ box: RecoveryBox, recoveryKey: Data, accountId: String) -> Keyring? {
        let kp = recoveryKeyPair(recoveryKey: recoveryKey)
        guard let raw = B64U.decode(box.c),
              let pt = try? MelonHPKE.open(recipient: kp, info: recoveryLabel, sealed: raw, aad: recoveryAad(accountId, box.e)),
              let json = JSONValue.parse(pt), let k = Keyring(json: json),
              k.v == 1, k.accountId == accountId, k.epoch == box.e,
              k.recoveryPublicKey == B64U.encode(kp.publicKey.rawRepresentation)
        else { return nil }
        return k
    }

    // MARK: Server addresses (leases)

    /// `SK(serverId) = HKDF(DK, "lease\n" ‖ serverId, 32)`: the one key a Melon Server gets for its own published
    /// addresses (never the keyring).
    public static func leaseKey(discoveryKey: Data, serverId: String) -> Data {
        hkdf(discoveryKey, "lease\n\(serverId)")
    }

    /// `leaseKey` from the keyring's discovery key; nil when it isn't base64url.
    public static func leaseKey(_ keyring: Keyring, serverId: String) -> Data? {
        B64U.decode(keyring.discoveryKey).map { leaseKey(discoveryKey: $0, serverId: serverId) }
    }

    static func leaseAad(_ serverId: String, _ generation: Int) -> Data { Data("melon-lease/1\n\(serverId)\n\(generation)".utf8) }

    /// A lease's `box = { n, c }`: `canon({urls, name})` (older servers: `canon(urls)`) sealed with `SK`, AAD
    /// `"melon-lease/1\n" ‖ serverId ‖ "\n" ‖ generation` (docs/SYNC-E2E.md §6).
    public static func sealLeaseUrls(key: Data, serverId: String, generation: Int, urls: JSONValue,
                                     nonce: Data? = nil) throws -> SealedBox {
        guard key.count == 32 else { throw VaultError.badLeaseKey }
        let n = nonce ?? randomBytes(12)
        guard n.count == 12 else { throw VaultError.badNonce }
        let c = try Crypto.aeadSeal(key: key, nonce: n, aad: leaseAad(serverId, generation), plaintext: paddedJSON(urls))
        return SealedBox(n: B64U.encode(n), c: B64U.encode(c))
    }

    /// What the box holds (`{urls, name}`, or a bare url list from older servers), or nil (wrong server key, another
    /// generation, tampered). Never throws.
    public static func openLeaseUrls(key: Data, serverId: String, generation: Int, box: SealedBox) -> JSONValue? {
        guard let n = B64U.decode(box.n), let c = B64U.decode(box.c),
              let pt = Crypto.aeadOpen(key: key, nonce: n, aad: leaseAad(serverId, generation), ciphertext: c)
        else { return nil }
        return JSONValue.parse(pt)
    }

    // MARK: Device words

    /// RFC 4648 base32, lowercase, no padding (session.ts `base32`).
    public static func base32(_ data: Data) -> String {
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
        var bits = 0
        var value: UInt32 = 0
        var out = ""
        for byte in data {
            value = (value << 8) | UInt32(byte)
            bits += 8
            while bits >= 5 {
                out.append(alphabet[Int((value >> UInt32(bits - 5)) & 31)])
                bits -= 5
            }
            value &= (1 << UInt32(bits)) - 1
        }
        if bits > 0 { out.append(alphabet[Int((value << UInt32(5 - bits)) & 31)]) }
        return out
    }

    /// `displayFingerprint(edPub)` (REMOTE-PROTOCOL.md §1): 8 groups of 4 base32 chars of SHA-256(raw Ed25519 key),
    /// joined by `-`.
    public static func displayFingerprint(edPublicKey: Data) -> String {
        let s = Array(base32(Data(SHA256.hash(data: edPublicKey))).prefix(32))
        return stride(from: 0, to: 32, by: 4).map { String(s[$0..<$0 + 4]) }.joined(separator: "-")
    }

    /// The three words a person compares when approving a device: the first 3 groups of `displayFingerprint`, joined
    /// by spaces, upper case (e.g. "YWD7 K3F7 7ZD2"). `edPublicKey` is the raw 32-byte Ed25519 public key.
    public static func deviceWords(edPublicKey: Data) -> String {
        // Upper case on every device, so the codes compared on two screens look identical.
        displayFingerprint(edPublicKey: edPublicKey).split(separator: "-").prefix(3).joined(separator: " ").uppercased()
    }

    /// `deviceWords` for a key given as base64url (a `KeyRequest.publicKey`); nil when it isn't base64url.
    public static func deviceWords(edPublicKeyB64u: String) -> String? {
        B64U.decode(edPublicKeyB64u).map { deviceWords(edPublicKey: $0) }
    }

    /// The three words compared when a device asks for the account key (SYNC-E2E §4). They cover BOTH its keys (base64url):
    /// the account key is sealed to the encryption key, so a cloud that swapped only that one changes the words too.
    public static func vaultWords(edPublicKey: String, encPublicKey: String) -> String {
        let digest = SHA256.hash(data: Data("melon-vault-words/2\n\(edPublicKey)\n\(encPublicKey)".utf8))
        let s = Array(base32(Data(digest)).prefix(12))
        return stride(from: 0, to: 12, by: 4).map { String(s[$0..<$0 + 4]) }.joined(separator: " ").uppercased()
    }

    /// `deviceWords` for a CryptoKit key.
    public static func deviceWords(_ key: Curve25519.Signing.PublicKey) -> String {
        deviceWords(edPublicKey: key.rawRepresentation)
    }
}

/// Errors from the sealing side (opening never throws: it returns nil).
public enum VaultError: Error, Sendable, Equatable {
    /// The keyring has no account key for its own current epoch.
    case missingEpoch(Int)
    case badNonce
    /// The keyring's `recoveryPublicKey` isn't a base64url X25519 public key.
    case badRecoveryPublicKey
    case badLeaseKey
}

func randomBytes(_ n: Int) -> Data {
    var g = SystemRandomNumberGenerator()
    return Data((0..<n).map { _ in UInt8.random(in: .min ... .max, using: &g) })
}
