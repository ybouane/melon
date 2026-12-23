#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import XCTest
@testable import MelonVault

/// The shared vectors (core/test/fixtures/vault-vectors.json, made by core/test/vault.test.ts) and the fail-closed
/// cases a compromised cloud could try.
final class VaultTests: XCTestCase {
    // MARK: History, extensions, passwords and the device directory (core/test/fixtures/sync-extras-vectors.json)

    func testSyncExtrasVectors() throws {
        let v = try fixture("sync-extras-vectors.json")
        let k = try XCTUnwrap(Keyring(json: try v.obj("keyring")))
        for o in try XCTUnwrap(v["ids"]?.arrayValue) {
            XCTAssertEqual(Vault.opaqueId(k, collection: try o.str("collection"), naturalKey: try o.str("naturalKey")), try o.str("id"))
        }
        for r in try XCTUnwrap(v["sealed"]?.arrayValue) {
            let collection = try r.str("collection"), id = try r.str("id"), sealed = try r.obj("record")
            let data = try XCTUnwrap(Vault.openRecord(k, collection: collection, id: id, record: sealed), "\(collection) opens")
            XCTAssertEqual(data.canonical, try r.str("canonical"), "same canonical text as the Core")
            XCTAssertEqual(try Vault.sealRecord(k, collection: collection, id: id, data: data, nonce: try b64u(sealed["n"]?.stringValue)).jsonValue, sealed)
        }
    }

    // MARK: Shared vectors

    func testSharedVectors() throws {
        let v = try fixture("vault-vectors.json")
        let k = try XCTUnwrap(Keyring(json: try v.obj("keyring")))
        XCTAssertEqual(k.epoch, 2)
        XCTAssertEqual(k.jsonValue, try v.obj("keyring"), "keyring JSON round trip")

        let records = try XCTUnwrap(v["records"]?.arrayValue)
        XCTAssertEqual(records.count, 2)
        for r in records {
            let collection = try r.str("collection"), id = try r.str("id"), data = try r.obj("data")
            let sealed = try Vault.sealRecord(k, collection: collection, id: id, data: data, nonce: try b64u(r["nonce"]?.stringValue))
            XCTAssertEqual(sealed.jsonValue, try r.obj("sealed"), "\(collection)/\(id)")
            XCTAssertEqual(Vault.openRecord(k, collection: collection, id: id, record: try r.obj("sealed")), data)
            XCTAssertTrue(Vault.isSealed(try r.obj("sealed")))
        }

        // Sealed before padding: still open.
        for r in try XCTUnwrap(v["legacyRecords"]?.arrayValue) {
            XCTAssertEqual(Vault.openRecord(k, collection: try r.str("collection"), id: try r.str("id"), record: try r.obj("sealed")), try r.obj("data"))
        }

        let dp = try v.obj("deviceProfile")
        let dprof = try XCTUnwrap(DeviceProfile(json: try dp.obj("profile")))
        let dsealed = try Vault.sealDeviceProfile(k, deviceId: try dp.str("deviceId"), profile: dprof, nonce: try b64u(dp["nonce"]?.stringValue))
        XCTAssertEqual(dsealed.jsonValue, try dp.obj("sealed"))
        XCTAssertEqual(Vault.openDeviceProfile(k, deviceId: try dp.str("deviceId"), sealed: try dp.obj("sealed")), dprof)

        let jp = try v.obj("joinProfile")
        let jpriv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: try b64u(jp["recipientPrivateKey"]?.stringValue))
        XCTAssertEqual(Vault.openJoinProfile(try jp.str("sealed"), encPrivateKey: jpriv, accountId: try jp.str("accountId"),
                                             from: try jp.str("from"), to: try jp.str("to")),
                       DeviceProfile(json: try jp.obj("profile")))

        for o in try XCTUnwrap(v["opaqueIds"]?.arrayValue) {
            XCTAssertEqual(Vault.opaqueId(k, collection: try o.str("collection"), naturalKey: try o.str("naturalKey")), try o.str("id"))
        }

        let env = try v.obj("envelope")
        let priv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: try b64u(env["recipientPrivateKey"]?.stringValue))
        XCTAssertEqual(B64U.encode(priv.publicKey.rawRepresentation), try env.str("recipientPublicKey"))
        let opened = Vault.openEnvelope(try env.str("sealed"), encPrivateKey: priv, accountId: k.accountId,
                                        deviceId: try env.str("deviceId"), epoch: k.epoch)
        XCTAssertEqual(opened, k)

        let rec = try v.obj("recovery")
        let rk = try b64u(rec["recoveryKey"]?.stringValue)
        // The box uses a random HPKE ephemeral: the derived public key must match exactly and the box must open.
        XCTAssertEqual(Vault.recoveryPublicKey(recoveryKey: rk), try rec.str("publicKey"))
        XCTAssertEqual(k.recoveryPublicKey, try rec.str("publicKey"))
        let vbox = try XCTUnwrap(RecoveryBox(json: try rec.obj("box")))
        XCTAssertEqual(vbox.e, k.epoch)
        XCTAssertEqual(Vault.openRecovery(vbox, recoveryKey: rk, accountId: k.accountId), k)
        XCTAssertEqual(Vault.openRecovery(try Vault.sealRecovery(k), recoveryKey: rk, accountId: k.accountId), k)

        let lease = try v.obj("lease")
        let serverId = try lease.str("serverId"), generation = try lease.int("generation")
        let lk = try XCTUnwrap(Vault.leaseKey(k, serverId: serverId))
        XCTAssertEqual(B64U.encode(lk), try lease.str("leaseKey"))
        let lbox = try Vault.sealLeaseUrls(key: lk, serverId: serverId, generation: generation, urls: try lease.obj("urls"),
                                           nonce: try b64u(lease["nonce"]?.stringValue))
        XCTAssertEqual(lbox.jsonValue, try lease.obj("box"))
        XCTAssertEqual(Vault.openLeaseUrls(key: lk, serverId: serverId, generation: generation, box: lbox), try lease.obj("urls"))

        let acc = try v.obj("accountAccess")
        let accServer = try acc.str("serverId")
        XCTAssertEqual(B64U.encode(try XCTUnwrap(Vault.accountAccessKey(k, serverId: accServer)).publicKey.rawRepresentation), try acc.str("publicKey"))
        XCTAssertEqual(B64U.encode(try XCTUnwrap(Vault.accountAccessKey(k, serverId: accServer, epoch: 1)).publicKey.rawRepresentation), try acc.str("epoch1PublicKey"))
        XCTAssertNil(Vault.accountAccessKey(k, serverId: accServer, epoch: 9))
    }

    // MARK: Records

    func testRecordsFailClosed() throws {
        let k = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32))
        let data: JSONValue = ["name": "Acme", "folderPath": "/Users/me/acme", "ssh": "devbox"]
        let s = try Vault.sealRecord(k, collection: "spaces", id: "sp1", data: data)
        let sj = s.jsonValue
        XCTAssertTrue(Vault.isSealed(sj))
        XCTAssertFalse(sj.canonical.contains("Acme") || sj.canonical.contains("acme"), "nothing readable")
        XCTAssertEqual(Vault.openRecord(k, collection: "spaces", id: "sp1", record: sj), data)
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp2", record: sj), "moved to another id")
        XCTAssertNil(Vault.openRecord(k, collection: "tabs", id: "sp1", record: sj), "moved to another collection")
        XCTAssertNil(Vault.openRecord(Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32)), collection: "spaces", id: "sp1", record: sj), "another account key")

        var c = try b64u(s.c)
        c[0] ^= 1
        var bad = s
        bad.c = B64U.encode(c)
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", sealed: bad), "tampered ciphertext")
        var badNonce = s
        badNonce.n = B64U.encode(Data(repeating: 0, count: 12))
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", sealed: badNonce), "tampered nonce")
        var unknownEpoch = s
        unknownEpoch.e = 9
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", sealed: unknownEpoch), "unknown epoch")
        var wrongEpoch = s
        wrongEpoch.e = 2
        XCTAssertNil(Vault.openRecord(k.rotated(), collection: "spaces", id: "sp1", sealed: wrongEpoch), "relabelled epoch")

        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", record: ["name": "plain"]), "not sealed")
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", record: .null), "tombstone")
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", record: ["v": 2, "e": 1.5, "n": .string(s.n), "c": .string(s.c)]))
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", record: ["v": 2, "e": 1, "n": "!!", "c": .string(s.c)]))
        XCTAssertNil(Vault.openRecord(k, collection: "spaces", id: "sp1", record: ["v": 2, "e": 1, "n": .string(s.n), "c": "AAAA"]))
        XCTAssertFalse(Vault.isSealed(["v": 1, "n": "a", "c": "b"]))
        XCTAssertFalse(Vault.isSealed(.null))
    }

    func testRotation() throws {
        let k1 = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32))
        let old = try Vault.sealRecord(k1, collection: "tabs", id: "t1", data: ["url": "https://a"])
        let k2 = k1.rotated()
        XCTAssertEqual(k2.epoch, 2)
        XCTAssertEqual(k2.keys["1"], k1.keys["1"])
        XCTAssertEqual(k2.idKey, k1.idKey)
        XCTAssertEqual(k2.discoveryKey, k1.discoveryKey)
        let fresh = try Vault.sealRecord(k2, collection: "tabs", id: "t2", data: ["url": "https://b"])
        XCTAssertEqual(fresh.e, 2)
        XCTAssertEqual(Vault.openRecord(k2, collection: "tabs", id: "t1", sealed: old), ["url": "https://a"])
        XCTAssertNil(Vault.openRecord(k1, collection: "tabs", id: "t2", sealed: fresh), "the removed device only has epoch 1")
        XCTAssertEqual(Vault.opaqueId(k1, collection: "history", naturalKey: "https://x"),
                       Vault.opaqueId(k2, collection: "history", naturalKey: "https://x"))
        XCTAssertNotNil(k2.recordsKey(epoch: 1))
        XCTAssertNil(k2.recordsKey(epoch: 3))
    }

    func testOpaqueIds() throws {
        let k = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32))
        let a = try XCTUnwrap(Vault.opaqueId(k, collection: "history", naturalKey: "https://bank.example/login"))
        XCTAssertEqual(a, Vault.opaqueId(k, collection: "history", naturalKey: "https://bank.example/login"))
        XCTAssertNotEqual(a, Vault.opaqueId(Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32)), collection: "history", naturalKey: "https://bank.example/login"))
        XCTAssertNotEqual(a, Vault.opaqueId(k, collection: "prefs", naturalKey: "https://bank.example/login"))
        XCTAssertEqual(a.count, 32)
        XCTAssertTrue(a.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
    }

    // MARK: Envelopes

    func testEnvelopesFailClosed() throws {
        let k = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32))
        let dev = Curve25519.KeyAgreement.PrivateKey()
        let sealed = try Vault.sealEnvelope(k, deviceId: "dev_phone", encPublicKey: dev.publicKey)
        XCTAssertEqual(Vault.openEnvelope(sealed, encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 1), k)
        XCTAssertNil(Vault.openEnvelope(sealed, encPrivateKey: .init(), accountId: "acc_1", deviceId: "dev_phone", epoch: 1), "another device's key")
        XCTAssertNil(Vault.openEnvelope(sealed, encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_laptop", epoch: 1), "wrong device")
        XCTAssertNil(Vault.openEnvelope(sealed, encPrivateKey: dev, accountId: "acc_2", deviceId: "dev_phone", epoch: 1), "another account")
        XCTAssertNil(Vault.openEnvelope(sealed, encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 2), "wrong epoch")
        XCTAssertNil(Vault.openEnvelope("not base64url!", encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 1))
        var raw = try b64u(sealed)
        raw[40] ^= 1
        XCTAssertNil(Vault.openEnvelope(B64U.encode(raw), encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 1), "tampered")

        // A rotated keyring sealed for epoch 2 opens only as epoch 2.
        let k2 = k.rotated()
        let s2 = try Vault.sealEnvelope(k2, deviceId: "dev_phone", encPublicKey: dev.publicKey)
        XCTAssertEqual(Vault.openEnvelope(s2, encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 2), k2)
        XCTAssertNil(Vault.openEnvelope(s2, encPrivateKey: dev, accountId: "acc_1", deviceId: "dev_phone", epoch: 1))
    }

    func testEnvelopeStatementSignature() throws {
        let k = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32))
        let dev = Curve25519.KeyAgreement.PrivateKey()
        let sealed = try Vault.sealEnvelope(k, deviceId: "dev_phone", encPublicKey: dev.publicKey)
        let st = try XCTUnwrap(Vault.envelopeStatement(accountId: "acc_1", deviceId: "dev_phone", epoch: 1, sealed: sealed, issuer: "dev_desk"))
        let text = try XCTUnwrap(String(data: st, encoding: .utf8))
        let hash = B64U.encode(Data(SHA256.hash(data: try b64u(sealed))))
        XCTAssertEqual(text, "melon-envelope/1\n{\"accountId\":\"acc_1\",\"deviceId\":\"dev_phone\",\"epoch\":1,\"issuer\":\"dev_desk\",\"sealedHash\":\"\(hash)\"}")
        XCTAssertEqual(hash.count, 43)
        let issuer = Curve25519.Signing.PrivateKey()
        let sig = try issuer.signature(for: st)
        XCTAssertTrue(issuer.publicKey.isValidSignature(sig, for: st))
        let other = try XCTUnwrap(Vault.envelopeStatement(accountId: "acc_1", deviceId: "dev_laptop", epoch: 1, sealed: sealed, issuer: "dev_desk"))
        XCTAssertFalse(issuer.publicKey.isValidSignature(sig, for: other))
    }

    // MARK: Recovery and leases

    func testRecovery() throws {
        let r = Vault.newRecoveryKey()
        let k = Keyring.new(accountId: "acc_1", recoveryKey: r)
        XCTAssertEqual(k.recoveryPublicKey, Vault.recoveryPublicKey(recoveryKey: r))
        XCTAssertEqual(Vault.recoveryKeyPair(recoveryKey: r).publicKey.rawRepresentation, try b64u(k.recoveryPublicKey))
        let box = try Vault.sealRecovery(k)
        XCTAssertEqual(box.e, 1)
        XCTAssertEqual(Vault.openRecovery(box, recoveryKey: r, accountId: "acc_1"), k)
        XCTAssertNil(Vault.openRecovery(box, recoveryKey: randomBytes(32), accountId: "acc_1"), "wrong words")
        XCTAssertNil(Vault.openRecovery(box, recoveryKey: r, accountId: "acc_2"), "another account")
        XCTAssertNil(Vault.openRecovery(RecoveryBox(e: 2, c: box.c), recoveryKey: r, accountId: "acc_1"), "epoch is bound")
        var raw = try b64u(box.c)
        raw[raw.count - 1] ^= 1
        XCTAssertNil(Vault.openRecovery(RecoveryBox(e: 1, c: B64U.encode(raw)), recoveryKey: r, accountId: "acc_1"), "tampered")
        XCTAssertNil(Vault.openRecovery(RecoveryBox(e: 1, c: "!"), recoveryKey: r, accountId: "acc_1"))

        // After a rotation any device re-seals without the words; the same words still open it.
        let k2 = k.rotated()
        XCTAssertEqual(Vault.openRecovery(try Vault.sealRecovery(k2), recoveryKey: r, accountId: "acc_1"), k2)

        // A keyring naming another recovery public key is refused even when it opens (sealed by hand to R).
        var wrongPub = k
        wrongPub.recoveryPublicKey = Vault.recoveryPublicKey(recoveryKey: randomBytes(32))
        let forged = try MelonHPKE.seal(recipient: Vault.recoveryKeyPair(recoveryKey: r).publicKey, info: Vault.recoveryLabel,
                                        plaintext: wrongPub.canonicalData, aad: Data("acc_1\n1".utf8))
        XCTAssertNil(Vault.openRecovery(RecoveryBox(e: 1, c: B64U.encode(forged)), recoveryKey: r, accountId: "acc_1"))
        let honest = try MelonHPKE.seal(recipient: Vault.recoveryKeyPair(recoveryKey: r).publicKey, info: Vault.recoveryLabel,
                                        plaintext: k.canonicalData, aad: Data("acc_1\n1".utf8))
        XCTAssertEqual(Vault.openRecovery(RecoveryBox(e: 1, c: B64U.encode(honest)), recoveryKey: r, accountId: "acc_1"), k)

        // A new recovery key: new epoch, new public key; the old words no longer open the new box.
        let r2 = Vault.newRecoveryKey()
        let k3 = k2.withNewRecovery(recoveryKey: r2)
        XCTAssertEqual(k3.epoch, 3)
        XCTAssertEqual(k3.recoveryPublicKey, Vault.recoveryPublicKey(recoveryKey: r2))
        XCTAssertEqual(k3.keys["1"], k.keys["1"])
        let box3 = try Vault.sealRecovery(k3)
        XCTAssertEqual(Vault.openRecovery(box3, recoveryKey: r2, accountId: "acc_1"), k3)
        XCTAssertNil(Vault.openRecovery(box3, recoveryKey: r, accountId: "acc_1"))

        var bad = k
        bad.recoveryPublicKey = "!"
        XCTAssertThrowsError(try Vault.sealRecovery(bad)) { XCTAssertEqual($0 as? VaultError, .badRecoveryPublicKey) }
    }

    func testLeases() throws {
        let dk = randomBytes(32)
        let urls: JSONValue = [["kind": "tunnel", "url": "wss://a-b-c.trycloudflare.com"]]
        let key = Vault.leaseKey(discoveryKey: dk, serverId: "ms2_aaaa")
        let box = try Vault.sealLeaseUrls(key: key, serverId: "ms2_aaaa", generation: 3, urls: urls)
        XCTAssertFalse(box.jsonValue.canonical.contains("trycloudflare"))
        XCTAssertEqual(Vault.openLeaseUrls(key: key, serverId: "ms2_aaaa", generation: 3, box: box), urls)
        XCTAssertNil(Vault.openLeaseUrls(key: Vault.leaseKey(discoveryKey: dk, serverId: "ms2_bbbb"), serverId: "ms2_aaaa", generation: 3, box: box))
        XCTAssertNil(Vault.openLeaseUrls(key: key, serverId: "ms2_aaaa", generation: 4, box: box), "bound to its generation")
    }

    // MARK: Device words

    func testDeviceWords() throws {
        // Expected values from core/src/secure/session.ts displayFingerprint.
        XCTAssertEqual(Vault.displayFingerprint(edPublicKey: Data(repeating: 0x11, count: 32)), "alke-tiy7-xmth-zdzv-f2mw-rj46-hzp4-sxa3")
        XCTAssertEqual(Vault.deviceWords(edPublicKey: Data(repeating: 0x11, count: 32)), "ALKE TIY7 XMTH")
        XCTAssertEqual(Vault.deviceWords(edPublicKeyB64u: B64U.encode(Data(0..<32))), "MMG4 2KLG YQZW")
        let key = Curve25519.Signing.PrivateKey().publicKey
        XCTAssertEqual(Vault.deviceWords(key), Vault.deviceWords(edPublicKey: key.rawRepresentation))
        XCTAssertNil(Vault.deviceWords(edPublicKeyB64u: "*"))
    }

    // MARK: Keyring storage

    func testKeyringCodable() throws {
        let k = Keyring.new(accountId: "acc_1", recoveryKey: randomBytes(32)).rotated()
        let back = try JSONDecoder().decode(Keyring.self, from: JSONEncoder().encode(k))
        XCTAssertEqual(back, k)
        XCTAssertEqual(Keyring(json: try XCTUnwrap(JSONValue.parse(k.canonicalData))), k)
        XCTAssertEqual(try XCTUnwrap(k.accountKey(epoch: 2)).count, 32)
    }

    // MARK: Padding and device profiles

    func testPaddingBuckets() throws {
        XCTAssertEqual([1, 256, 257, 4096, 4097, 47_999, 60_000].map(Vault.paddedLength), [256, 256, 512, 4096, 8192, 48_000, 60_000])
        let k = Keyring.new(accountId: "acc_pad", recoveryKey: Vault.newRecoveryKey())
        let data: JSONValue = ["url": .string("https://example.com/é"), "title": .string(String(repeating: "x", count: 300))]
        let s = try Vault.sealRecord(k, collection: "tabs", id: "t", data: data)
        XCTAssertEqual(try XCTUnwrap(B64U.decode(s.c)).count - 16, 512)
        XCTAssertEqual(Vault.openRecord(k, collection: "tabs", id: "t", sealed: s), data)
    }

    func testProofVectors() throws {
        let v = try fixture("vault-vectors.json")
        let k = try XCTUnwrap(Keyring(json: try v.obj("keyring")))
        let p = try v.obj("proofs")
        func text(_ d: Data) -> String { String(decoding: d, as: UTF8.self) }

        XCTAssertEqual(text(Vault.deviceKeyStatement(accountId: "acc_vectors", deviceId: "dev_mac", encPublicKey: try p.str("encPublicKey"))),
                       try p.str("deviceKeyStatement"))
        XCTAssertEqual(B64U.encode(try XCTUnwrap(Vault.authorityKey(k)).publicKey.rawRepresentation), try p.str("authorityPublicKey"))
        XCTAssertEqual(text(try XCTUnwrap(Vault.selfStatement(accountId: "acc_vectors", deviceId: "dev_mac", epoch: 2, sealed: try p.str("selfSealed")))),
                       try p.str("selfStatement"))

        let r = try p.obj("record")
        let collection = try r.str("collection"), id = try r.str("id"), hlc = try r.str("hlc"), data = try r.obj("data")
        let proof = try XCTUnwrap(RecordProof(json: try p.obj("recordProof")))
        let tombstone = try XCTUnwrap(RecordProof(json: try p.obj("tombstoneProof")))
        XCTAssertEqual(Vault.recordProof(k, collection: collection, id: id, hlc: hlc, data: data), proof)
        XCTAssertEqual(Vault.recordProof(k, collection: collection, id: id, hlc: hlc, data: .null), tombstone)
        XCTAssertEqual(Vault.checkRecordProof(k, collection: collection, id: id, hlc: hlc, data: data, proof: proof), .ok)
        XCTAssertEqual(Vault.checkRecordProof(k, collection: collection, id: id, hlc: hlc, data: .null, proof: proof), .bad)
        XCTAssertEqual(Vault.checkRecordProof(k, collection: collection, id: id, hlc: hlc, data: data, proof: nil), .none)
        XCTAssertEqual(Vault.checkRecordProof(k, collection: collection, id: id, hlc: hlc, data: data, proof: RecordProof(e: 9, m: proof.m)), .none)

        let pk = try p.obj("profileWithKeys")
        let device = try v.obj("deviceProfile")
        var profile = try XCTUnwrap(DeviceProfile(json: try device.obj("profile")))
        profile.edPub = try pk.str("edPub")
        profile.encPub = try pk.str("encPub")
        let sealed = try Vault.sealDeviceProfile(k, deviceId: "dev_mac", profile: profile, nonce: try b64u(pk["nonce"]?.stringValue))
        XCTAssertEqual(sealed.jsonValue, try pk.obj("sealed"))
        XCTAssertEqual(Vault.openDeviceProfile(k, deviceId: "dev_mac", sealed: sealed.jsonValue), profile)
    }

    func testAnchor() throws {
        let k = Keyring.new(accountId: "acc_p", recoveryKey: Vault.newRecoveryKey())
        let k2 = k.rotated()
        XCTAssertTrue(KeyringAnchor(k).continues(k) && KeyringAnchor(k).continues(k2), "a rotation continues the key")
        XCTAssertFalse(KeyringAnchor(k).continues(Keyring.new(accountId: "acc_p", recoveryKey: Vault.newRecoveryKey())))
        XCTAssertFalse(KeyringAnchor(k2).continues(k), "a keyring that lost an epoch")
    }

    func testDeviceProfiles() throws {
        let k = Keyring.new(accountId: "acc_p", recoveryKey: Vault.newRecoveryKey())
        let p = DeviceProfile(name: "Alice’s iPhone", platform: "ios")
        let s = try Vault.sealDeviceProfile(k, deviceId: "dev_a", profile: p)
        XCTAssertEqual(Vault.openDeviceProfile(k, deviceId: "dev_a", sealed: s.jsonValue), p)
        XCTAssertNil(Vault.openDeviceProfile(k, deviceId: "dev_b", sealed: s.jsonValue), "bound to its device")
        XCTAssertNil(Vault.openRecord(k, collection: "prefs", id: "dev_a", sealed: s), "not a sync record")
        XCTAssertEqual(Vault.openDeviceProfile(k.rotated(), deviceId: "dev_a", sealed: s.jsonValue), p, "older epochs still open")

        let holder = Curve25519.KeyAgreement.PrivateKey()
        let j = try Vault.sealJoinProfile(p, accountId: "acc_p", from: "dev_new", to: "dev_h", encPublicKey: holder.publicKey)
        XCTAssertEqual(Vault.openJoinProfile(j, encPrivateKey: holder, accountId: "acc_p", from: "dev_new", to: "dev_h"), p)
        XCTAssertNil(Vault.openJoinProfile(j, encPrivateKey: holder, accountId: "acc_p", from: "dev_new", to: "dev_x"))
        XCTAssertNil(Vault.openJoinProfile(j, encPrivateKey: holder, accountId: "acc_p", from: "dev_evil", to: "dev_h"))
        XCTAssertNil(Vault.openJoinProfile(j, encPrivateKey: .init(), accountId: "acc_p", from: "dev_new", to: "dev_h"))
        XCTAssertEqual(try XCTUnwrap(B64U.decode(j)).count, 32 + 256 + 16, "padded")
        XCTAssertNil(DeviceProfile(json: ["name": "  ", "platform": "mac"]))
        XCTAssertEqual(DeviceProfile(json: ["name": .string("A\u{7}B"), "platform": "MAC os"])?.name, "AB")
        XCTAssertEqual(DeviceProfile(json: ["name": "x", "platform": "MAC os!"])?.platform, "os")
    }
}
