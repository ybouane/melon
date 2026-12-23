#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

// What only a key holder can write (docs/SYNC-E2E.md §4a), and what a device remembers of the key it held. The Swift
// twin of the same functions in core/src/secure/vault.ts, checked against the "proofs" test vectors.

/// The mark on a pushed record: `m` = HMAC over its collection, id, clock and data with a key from `AK[e]`.
public struct RecordProof: Hashable, Sendable {
    public var e: Int
    public var m: String

    public init(e: Int, m: String) {
        self.e = e
        self.m = m
    }

    public init?(json: JSONValue) {
        guard let e = json["e"]?.safeIntegerValue, let m = json["m"]?.stringValue else { return nil }
        self.init(e: e, m: m)
    }

    public var jsonValue: JSONValue { .object(["e": .number(Double(e)), "m": .string(m)]) }
}

public enum RecordProofCheck: Equatable, Sendable {
    case ok
    /// Made up, or changed on the way.
    case bad
    /// No proof, or one for an epoch this keyring lacks (an older writer, or a rotation not seen yet).
    case none
}

/// What a device remembers of the keyring it held (hashes only), so a different one is never taken silently.
public struct KeyringAnchor: Codable, Hashable, Sendable {
    public var idKey: String
    public var epochs: [String: String]

    private static func hash(_ s: String) -> String { B64U.encode(Data(SHA256.hash(data: Data("melon-anchor/1\n\(s)".utf8)))) }

    public init(_ k: Keyring) {
        idKey = Self.hash(k.idKey)
        epochs = k.keys.mapValues(Self.hash)
    }

    /// Whether `k` is the anchored keyring, possibly rotated since: the same id key and every remembered epoch key.
    public func continues(_ k: Keyring) -> Bool {
        idKey == Self.hash(k.idKey) && epochs.allSatisfy { e, h in k.keys[e].map(Self.hash) == h }
    }
}

extension Vault {
    /// What a device signs with its identity key to bind its encryption key to itself.
    public static func deviceKeyStatement(accountId: String, deviceId: String, encPublicKey: String) -> Data {
        let body: JSONValue = ["accountId": .string(accountId), "deviceId": .string(deviceId), "encPublicKey": .string(encPublicKey)]
        return Data("melon-device-key/1\n".utf8) + body.canonicalData
    }

    /// The vault's authority key at one epoch: Ed25519 from `HKDF(AK[e], "authority")`. Every holder derives the same one.
    public static func authorityKey(_ keyring: Keyring, epoch: Int? = nil) -> Curve25519.Signing.PrivateKey? {
        guard let ak = keyring.accountKey(epoch: epoch ?? keyring.epoch) else { return nil }
        return try? Curve25519.Signing.PrivateKey(rawRepresentation: hkdf(ak, "authority"))
    }

    /// What the authority key signs when a device stores its own envelope. nil only when `sealed` isn't base64url.
    public static func selfStatement(accountId: String, deviceId: String, epoch: Int, sealed: String) -> Data? {
        guard let raw = B64U.decode(sealed) else { return nil }
        let body: JSONValue = [
            "accountId": .string(accountId), "deviceId": .string(deviceId), "epoch": .number(Double(epoch)),
            "sealedHash": .string(B64U.encode(Data(SHA256.hash(data: raw)))),
        ]
        return Data("melon-vault-self/1\n".utf8) + body.canonicalData
    }

    private static func recordMac(_ ak: Data, _ accountId: String, _ collection: String, _ id: String, _ hlc: String, _ data: JSONValue) -> String {
        let body: JSONValue = [
            "accountId": .string(accountId), "collection": .string(collection), "id": .string(id), "hlc": .string(hlc), "data": data,
        ]
        return B64U.encode(Crypto.hmac(key: hkdf(ak, "record-proof"), Data("melon-record-proof/1\n".utf8) + body.canonicalData))
    }

    /// The proof for a record as sent: `data` is the sealed object, or `.null` for a tombstone.
    public static func recordProof(_ keyring: Keyring, collection: String, id: String, hlc: String, data: JSONValue) -> RecordProof? {
        guard let ak = keyring.accountKey(epoch: keyring.epoch) else { return nil }
        return RecordProof(e: keyring.epoch, m: recordMac(ak, keyring.accountId, collection, id, hlc, data))
    }

    public static func checkRecordProof(_ keyring: Keyring, collection: String, id: String, hlc: String, data: JSONValue,
                                        proof: RecordProof?) -> RecordProofCheck {
        guard let proof, let ak = keyring.accountKey(epoch: proof.e) else { return .none }
        return recordMac(ak, keyring.accountId, collection, id, hlc, data) == proof.m ? .ok : .bad
    }
}
