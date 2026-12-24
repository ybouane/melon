import CryptoKit
import MelonVault
import XCTest
@testable import Melon

/// Vault v1 in the Mac's sync (docs/SYNC-E2E.md): how records are sealed and opened, record ids, what the sync state on
/// disk keeps, the existing-data check, and the vault state machine's decisions.
@MainActor
final class VaultSyncTests: XCTestCase {
    private let keyring = Keyring.new(accountId: "acc_1", recoveryKey: Vault.newRecoveryKey())

    // MARK: Records

    func testOutgoingSealsAndIncomingOpens() throws {
        let plain = CloudSync.canonical(["spaceId": "S1", "url": "https://secret.example/path", "title": "Secret", "order": 1.5, "pinned": true])
        let sent = try VaultLogic.outgoing(keyring, collection: "tabs", id: "T1", data: plain)
        let sealed = try XCTUnwrap(sent as? [String: Any])
        XCTAssertEqual(sealed["v"] as? Int, 2)
        XCTAssertEqual(sealed["e"] as? Int, 1)
        XCTAssertEqual(Set(sealed.keys), ["v", "e", "n", "c"])
        let wire = CloudSync.canonical(sealed)
        XCTAssertFalse(wire.contains("secret.example"), "no plaintext on the wire")

        let pulled: [String: Any] = ["collection": "tabs", "id": "T1", "hlc": "x", "data": sealed]
        let (rec, epoch) = try XCTUnwrap(VaultLogic.incoming(keyring, pulled))
        XCTAssertEqual(epoch, 1)
        let data = try XCTUnwrap(rec["data"] as? [String: Any])
        XCTAssertEqual(CloudSync.canonical(data), plain, "the plaintext comes back exactly, so diffs stay record-level")
        XCTAssertEqual(rec["hlc"] as? String, "x")
    }

    func testTombstonesStayNullAndPassThrough() throws {
        XCTAssertTrue(try VaultLogic.outgoing(keyring, collection: "tabs", id: "T1", data: nil) is NSNull)
        let (rec, epoch) = try XCTUnwrap(VaultLogic.incoming(keyring, ["collection": "tabs", "id": "T1", "hlc": "x", "data": NSNull()]))
        XCTAssertTrue(rec["data"] is NSNull)
        XCTAssertNil(epoch)
    }

    func testAlreadySealedDataIsSentAsItIs() throws {
        let sealed = try Vault.sealRecord(keyring, collection: "passwords", id: "P", data: ["password": "hunter2"])
        let out = try XCTUnwrap(try VaultLogic.outgoing(keyring, collection: "passwords", id: "P", data: sealed.jsonValue.canonical) as? [String: Any])
        XCTAssertEqual(out["c"] as? String, sealed.c)
        XCTAssertEqual(out["n"] as? String, sealed.n)
    }

    func testRecordsThatDontOpenAreDropped() throws {
        let sealed = try XCTUnwrap(try VaultLogic.outgoing(keyring, collection: "tabs", id: "T1", data: #"{"url":"https://a/"}"#) as? [String: Any])
        // Moved to another id or collection, another account's key, plaintext, or tampered: never applied.
        XCTAssertNil(VaultLogic.incoming(keyring, ["collection": "tabs", "id": "T2", "data": sealed]))
        XCTAssertNil(VaultLogic.incoming(keyring, ["collection": "folders", "id": "T1", "data": sealed]))
        let other = Keyring.new(accountId: "acc_1", recoveryKey: Vault.newRecoveryKey())
        XCTAssertNil(VaultLogic.incoming(other, ["collection": "tabs", "id": "T1", "data": sealed]))
        XCTAssertNil(VaultLogic.incoming(keyring, ["collection": "tabs", "id": "T1", "data": ["url": "https://a/"]]))
        var bad = sealed
        bad["c"] = "A" + String((sealed["c"] as! String).dropFirst())
        XCTAssertNil(VaultLogic.incoming(keyring, ["collection": "tabs", "id": "T1", "data": bad]))
    }

    func testOlderEpochsStillOpenAfterRotation() throws {
        let old = try XCTUnwrap(try VaultLogic.outgoing(keyring, collection: "tabs", id: "T1", data: #"{"url":"https://a/"}"#) as? [String: Any])
        let next = keyring.rotated()
        let (_, e) = try XCTUnwrap(VaultLogic.incoming(next, ["collection": "tabs", "id": "T1", "data": old]))
        XCTAssertEqual(e, 1, "the epoch is reported so the record gets re-encrypted")
        let fresh = try XCTUnwrap(try VaultLogic.outgoing(next, collection: "tabs", id: "T1", data: #"{"url":"https://a/"}"#) as? [String: Any])
        XCTAssertEqual(fresh["e"] as? Int, 2)
        XCTAssertNil(VaultLogic.incoming(keyring, ["collection": "tabs", "id": "T1", "data": fresh]), "a removed device can't read new records")
    }

    // MARK: Record ids

    func testOpaqueIdsForContentKeyedCollections() throws {
        let h = try XCTUnwrap(VaultLogic.recordId(keyring, collection: "history", naturalKey: "https://secret.example/"))
        XCTAssertEqual(h.count, 32)
        XCTAssertFalse(h.contains("secret"))
        XCTAssertEqual(h, Vault.opaqueId(keyring, collection: "history", naturalKey: "https://secret.example/"))
        XCTAssertEqual(h, VaultLogic.recordId(keyring.rotated(), collection: "history", naturalKey: "https://secret.example/"),
                       "stable across epochs")
        let other = Keyring.new(accountId: "acc_1", recoveryKey: Vault.newRecoveryKey())
        XCTAssertNotEqual(h, VaultLogic.recordId(other, collection: "history", naturalKey: "https://secret.example/"))

        let ext = try XCTUnwrap(VaultLogic.recordId(keyring, collection: "extensions", naturalKey: "default:abcdef"))
        XCTAssertEqual(ext, Vault.opaqueId(keyring, collection: "extensions", naturalKey: "default:abcdef"))
        XCTAssertNotEqual(ext, VaultLogic.recordId(keyring, collection: "extensions", naturalKey: "work:abcdef"))

        let natural = VaultLogic.passwordNaturalKey(profile: "default", origin: "https://a.com/", username: "me")
        XCTAssertEqual(natural, "default\nhttps://a.com/\nme")
        XCTAssertEqual(VaultLogic.recordId(keyring, collection: "passwords", naturalKey: natural),
                       Vault.opaqueId(keyring, collection: "passwords", naturalKey: natural))

        // Random ids keep their ids.
        XCTAssertEqual(VaultLogic.recordId(keyring, collection: "tabs", naturalKey: "T1"), "T1")
        XCTAssertEqual(VaultLogic.recordId(keyring, collection: "spaces", naturalKey: "S1"), "S1")
    }

    // MARK: The Windows/Linux Core's records (core/test/fixtures/sync-extras-vectors.json)

    func testPasswordDigestMatchesTheCore() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("core/test/fixtures/sync-extras-vectors.json")
        let v = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let k = try XCTUnwrap(Keyring(json: try XCTUnwrap(JSONValue.parse(Data(contentsOf: url)))["keyring"]!))
        for f in try XCTUnwrap(v["storedForms"] as? [[String: Any]]) {
            // Same JSON (the Mac's canonical text escapes "/" as "\\/", the Core's doesn't: both are plain JSON on the wire).
            let mine = CloudSync.object(VaultLogic.storedForm(k, collection: "passwords", data: f["data"] as? String))
            XCTAssertEqual(NSDictionary(dictionary: try XCTUnwrap(mine)), NSDictionary(dictionary: try XCTUnwrap(CloudSync.object(f["stored"] as? String))))
        }
        for r in try XCTUnwrap(v["sealed"] as? [[String: Any]]) {
            let data = try XCTUnwrap(CloudSync.object(r["canonical"] as? String))
            XCTAssertEqual(NSDictionary(dictionary: try XCTUnwrap(CloudSync.object(CloudSync.canonical(data)))), NSDictionary(dictionary: data), "the Mac reads and writes the same record")
        }
    }

    // MARK: What the state on disk keeps

    func testStoredFormDropsPasswordsButNoticesChanges() throws {
        let a = CloudSync.canonical(["profileId": "p", "origin": "https://a.com/", "username": "me", "password": "hunter2", "blocked": false])
        let b = CloudSync.canonical(["profileId": "p", "origin": "https://a.com/", "username": "me", "password": "hunter3", "blocked": false])
        let sa = try XCTUnwrap(VaultLogic.storedForm(keyring, collection: "passwords", data: a))
        XCTAssertFalse(sa.contains("hunter2"))
        XCTAssertEqual(sa, VaultLogic.storedForm(keyring, collection: "passwords", data: a), "deterministic: an unchanged login isn't re-uploaded")
        XCTAssertNotEqual(sa, VaultLogic.storedForm(keyring, collection: "passwords", data: b))
        let o = try XCTUnwrap(CloudSync.object(sa))
        XCTAssertEqual(o["origin"] as? String, "https://a.com/", "a deletion still knows which login to remove")
        XCTAssertEqual(o["profileId"] as? String, "p")
        let tab = #"{"url":"https://a/"}"#
        XCTAssertEqual(VaultLogic.storedForm(keyring, collection: "tabs", data: tab), tab)
        XCTAssertNil(VaultLogic.storedForm(keyring, collection: "passwords", data: nil))
    }

    // MARK: Existing-data check

    func testExistingDataCheck() throws {
        let mine = try XCTUnwrap(try VaultLogic.outgoing(keyring, collection: "tabs", id: "T1", data: #"{"url":"https://a/"}"#) as? [String: Any])
        let other = Keyring.new(accountId: "acc_1", recoveryKey: Vault.newRecoveryKey())
        let theirs = try XCTUnwrap(try VaultLogic.outgoing(other, collection: "tabs", id: "T2", data: #"{"url":"https://b/"}"#) as? [String: Any])
        let tomb: [String: Any] = ["collection": "tabs", "id": "T3", "data": NSNull()]
        XCTAssertNil(VaultLogic.opensExistingData(keyring, records: []), "an empty account says nothing")
        XCTAssertNil(VaultLogic.opensExistingData(keyring, records: [tomb]), "tombstones say nothing")
        XCTAssertEqual(VaultLogic.opensExistingData(keyring, records: [tomb, ["collection": "tabs", "id": "T2", "data": theirs],
                                                                       ["collection": "tabs", "id": "T1", "data": mine]]), true)
        XCTAssertEqual(VaultLogic.opensExistingData(other, records: [["collection": "tabs", "id": "T1", "data": mine]]), false,
                       "a keyring that opens nothing is refused (a cloud handing out its own key)")
    }

    // MARK: State machine

    func testDecisions() {
        let env = VaultEnvelope(epoch: 1, sealed: "AAAA", issuer: "dev_a", sig: "s")
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: nil, envelope: nil), stored: nil, openedEnvelope: nil), .create)
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: nil, envelope: nil), stored: keyring, openedEnvelope: env.hash), .create,
                       "a reset vault: this Mac sets it up again")
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 1, envelope: nil), stored: nil, openedEnvelope: nil), .request)
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 1, envelope: env), stored: nil, openedEnvelope: nil), .open(env))
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 1, envelope: env), stored: keyring, openedEnvelope: env.hash), .ready)
        let replaced = VaultEnvelope(epoch: 1, sealed: "BBBB", issuer: "dev_b", sig: "s")
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 1, envelope: replaced), stored: keyring, openedEnvelope: env.hash), .open(replaced))
        // Rotated: this Mac's envelope is for an older epoch (left out) or a new one (included).
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 2, envelope: env), stored: keyring, openedEnvelope: env.hash), .request)
        let next = VaultEnvelope(epoch: 2, sealed: "CCCC", issuer: "dev_a", sig: "s")
        XCTAssertEqual(VaultLogic.decide(VaultInfo(epoch: 2, envelope: next), stored: keyring, openedEnvelope: env.hash), .open(next))
    }

    func testRequestTiming() {
        let now = Date()
        XCTAssertTrue(VaultLogic.shouldRequest(lastRequestedAt: nil, declined: false, now: now))
        XCTAssertFalse(VaultLogic.shouldRequest(lastRequestedAt: now.addingTimeInterval(-60), declined: false, now: now))
        XCTAssertTrue(VaultLogic.shouldRequest(lastRequestedAt: now.addingTimeInterval(-15 * 60), declined: false, now: now),
                      "an expired request is sent again while still waiting")
        XCTAssertFalse(VaultLogic.shouldRequest(lastRequestedAt: nil, declined: true, now: now), "after a decline the person asks again")
    }

    func testVaultInfoParsing() {
        let info = VaultInfo(["holders": [["deviceId": "dev_a", "epoch": 3, "issuer": "dev_a", "sig": "S", "sealedHash": "H"]], "epoch": 3, "envelope": ["epoch": 3, "sealed": "S", "issuer": "dev_a", "sig": "G"], "hasRecovery": true,
                              "requests": [["deviceId": "dev_b", "name": "iPhone", "platform": "ios", "publicKey": "AAAA",
                                            "encPublicKey": "BBBB", "requestedAt": 1_700_000_000_000]]])
        XCTAssertEqual(info.epoch, 3)
        XCTAssertEqual(info.envelope, VaultEnvelope(epoch: 3, sealed: "S", issuer: "dev_a", sig: "G"))
        XCTAssertTrue(info.hasRecovery)
        XCTAssertEqual(info.holders, [VaultHolder(deviceId: "dev_a", epoch: 3, issuer: "dev_a", sig: "S", sealedHash: "H")])
        XCTAssertEqual(info.requests.first?.deviceId, "dev_b")
        XCTAssertEqual(info.requests.first?.expiresAt, Date(timeIntervalSince1970: 1_700_000_000 + 15 * 60))
        let none = VaultInfo(["epoch": NSNull(), "envelope": NSNull(), "hasRecovery": false, "requests": []])
        XCTAssertNil(none.epoch)
        XCTAssertNil(none.envelope)
    }

    func testRequestWordsMatchTheDevice() {
        let key = Curve25519.Signing.PrivateKey().publicKey
        let pk = B64U.encode(key.rawRepresentation)
        let r = VaultKeyRequest(deviceId: "d", name: "n", platform: nil, publicKey: pk, encPublicKey: "ENC", requestedAt: 0)
        XCTAssertEqual(r.words, Vault.vaultWords(edPublicKey: pk, encPublicKey: "ENC"))
        XCTAssertNotEqual(r.words, Vault.vaultWords(edPublicKey: pk, encPublicKey: "OTHER"), "a swapped encryption key shows")
        XCTAssertNil(VaultKeyRequest(deviceId: "d", name: "n", platform: nil, publicKey: pk, encPublicKey: nil, requestedAt: 0).words)
    }

    func testKeyRequestsCarryASealedProfileNotAName() {
        let r = VaultKeyRequest(["deviceId": "dev_n", "profile": "SEALED", "requestedAt": 1])
        XCTAssertEqual(r?.profile, "SEALED")
        XCTAssertEqual(r?.name, VaultKeyRequest.unnamed, "no plaintext name: shown as a new device until the profile opens")
        XCTAssertEqual(VaultKeyRequest(["deviceId": "dev_o", "name": "Old iMac", "platform": "mac"])?.name, "Old iMac", "older builds")
    }

    func testDeviceListShowsTheDayADeviceWasLastSeen() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let today = Date(timeIntervalSince1970: (now.timeIntervalSince1970 / 86_400).rounded(.down) * 86_400)
        XCTAssertEqual(CloudAccount.Device.lastSeen(today, now: now), "Active today")
        XCTAssertEqual(CloudAccount.Device.lastSeen(today.addingTimeInterval(-86_400), now: now), "Last seen yesterday")
        XCTAssertEqual(CloudAccount.Device.lastSeen(today.addingTimeInterval(-3 * 86_400), now: now), "Last seen 3 days ago")
    }

    func testRotationTargetsOnlyKnownHolders() {
        let devices: [[String: Any]] = [
            ["id": "me", "encPublicKey": "E0"], ["id": "a", "encPublicKey": "E1"], ["id": "b", "encPublicKey": "E2"],
            ["id": "gone", "encPublicKey": "E3"], ["id": "nokey", "encPublicKey": NSNull()],
        ]
        let sure = ["a": "SURE", "b": "E2", "gone": "E3"]
        let t = VaultLogic.rotationTargets(devices: devices, holders: ["a", "gone", "nokey"], me: ("me", "MINE"), removed: "gone") {
            sure[$0["id"] as? String ?? ""]
        }
        XCTAssertEqual(t, ["me": "MINE", "a": "SURE"], "the keys known for sure, never the listed ones, the removed device or a device that never got the key")
    }

    func testEnvelopeSignature() throws {
        let issuer = Curve25519.Signing.PrivateKey()
        let target = Curve25519.KeyAgreement.PrivateKey()
        let sealed = try Vault.sealEnvelope(keyring, deviceId: "dev_b", encPublicKey: target.publicKey)
        let stmt = try XCTUnwrap(Vault.envelopeStatement(accountId: "acc_1", deviceId: "dev_b", epoch: 1, sealed: sealed, issuer: "dev_a"))
        let env = VaultEnvelope(epoch: 1, sealed: sealed, issuer: "dev_a", sig: B64U.encode(try issuer.signature(for: stmt)))
        let pub = B64U.encode(issuer.publicKey.rawRepresentation)
        XCTAssertTrue(VaultLogic.verify(env, accountId: "acc_1", deviceId: "dev_b", issuerPublicKey: pub))
        XCTAssertFalse(VaultLogic.verify(env, accountId: "acc_1", deviceId: "dev_c", issuerPublicKey: pub), "bound to the recipient")
        XCTAssertFalse(VaultLogic.verify(env, accountId: "acc_1", deviceId: "dev_b",
                                         issuerPublicKey: B64U.encode(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation)))
        var moved = env
        moved.issuer = "dev_x"
        XCTAssertFalse(VaultLogic.verify(moved, accountId: "acc_1", deviceId: "dev_b", issuerPublicKey: pub))
        XCTAssertEqual(Vault.openEnvelope(sealed, encPrivateKey: target, accountId: "acc_1", deviceId: "dev_b", epoch: 1), keyring)
    }

    // MARK: Verified holders

    private func holder(_ id: String, issuedBy issuer: String, key: Curve25519.Signing.PrivateKey, epoch: Int = 1,
                        account: String = "acc_1") throws -> VaultHolder {
        let hash = B64U.encode(Data(SHA256.hash(data: Data("sealed-\(id)".utf8))))
        let stmt = VaultLogic.envelopeStatement(accountId: account, deviceId: id, epoch: epoch, sealedHash: hash, issuer: issuer)
        return VaultHolder(deviceId: id, epoch: epoch, issuer: issuer, sig: B64U.encode(try key.signature(for: stmt)), sealedHash: hash)
    }

    func testEnvelopeStatementMatchesMelonVault() throws {
        let sealed = try Vault.sealEnvelope(keyring, deviceId: "d", encPublicKey: Curve25519.KeyAgreement.PrivateKey().publicKey)
        let hash = B64U.encode(Data(SHA256.hash(data: try XCTUnwrap(B64U.decode(sealed)))))
        XCTAssertEqual(VaultLogic.envelopeStatement(accountId: "acc_1", deviceId: "d", epoch: 1, sealedHash: hash, issuer: "me"),
                       Vault.envelopeStatement(accountId: "acc_1", deviceId: "d", epoch: 1, sealed: sealed, issuer: "me"))
    }

    func testVerifiedHolders() throws {
        let me = Curve25519.Signing.PrivateKey(), a = Curve25519.Signing.PrivateKey(), b = Curve25519.Signing.PrivateKey()
        let evil = Curve25519.Signing.PrivateKey(), x = Curve25519.Signing.PrivateKey()
        let keys = ["me": me, "A": a, "B": b, "X": x, "E": evil].mapValues { B64U.encode($0.publicKey.rawRepresentation) }
        func verified(_ hs: [VaultHolder], known: Set<String> = [], removed: String? = nil) -> Set<String> {
            VaultLogic.verifiedHolders(hs, known: known, me: "me", accountId: "acc_1", publicKeys: keys, removed: removed)
        }
        // A chain: me approved A, A approved B, B approved C (listed in any order).
        let chain = [try holder("C", issuedBy: "B", key: b), try holder("B", issuedBy: "A", key: a), try holder("A", issuedBy: "me", key: me)]
        XCTAssertEqual(verified(chain), ["me", "A", "B", "C"])
        XCTAssertEqual(verified(chain, removed: "B"), ["me", "A", "C"], "the removed device never gets the new key")
        // A forged signature (the cloud claims me approved F, signing with its own key).
        XCTAssertEqual(verified([try holder("F", issuedBy: "me", key: evil)]), ["me"])
        // A signature over another account or epoch.
        XCTAssertEqual(verified([try holder("F", issuedBy: "me", key: me, account: "acc_2")]), ["me"])
        var bumped = try holder("F", issuedBy: "me", key: me); bumped.epoch = 2
        XCTAssertEqual(verified([bumped]), ["me"])
        // An issuer nobody trusts, even with a valid signature.
        XCTAssertEqual(verified([try holder("F", issuedBy: "X", key: x)]), ["me"])
        // An issuer unknown to the account (no public key).
        XCTAssertEqual(verified([try holder("F", issuedBy: "Z", key: x)], known: ["Z"]), ["me", "Z"])
        // Self-issued (recovered with the words): only when known locally.
        let selfIssued = try holder("R", issuedBy: "R", key: x)
        XCTAssertEqual(verified([selfIssued]), ["me"])
        XCTAssertEqual(verified([selfIssued], known: ["R"]), ["me", "R"])
        // A locally known device extends the chain.
        XCTAssertEqual(verified([try holder("G", issuedBy: "X", key: x)], known: ["X"]), ["me", "X", "G"])
    }

    func testKeyringStoreUnderMockKeychain() throws {
        // Only under the isolated file store (never the person's keychain from a test run).
        guard ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" else { throw XCTSkip("set MELON_MOCK_KEYCHAIN=1 and MELON_APP_SUPPORT") }
        let k = Keyring.new(accountId: "acc_store_test", recoveryKey: Vault.newRecoveryKey())
        XCTAssertTrue(VaultKeyStore.save(k))
        XCTAssertEqual(VaultKeyStore.keyring(accountId: "acc_store_test"), k)
        VaultKeyStore.savePendingRecoveryKey(Data(repeating: 7, count: 32), accountId: "acc_store_test")
        XCTAssertEqual(VaultKeyStore.pendingRecoveryKey(accountId: "acc_store_test"), Data(repeating: 7, count: 32))
        VaultKeyStore.forget(accountId: "acc_store_test")
        XCTAssertNil(VaultKeyStore.keyring(accountId: "acc_store_test"))
        XCTAssertNil(VaultKeyStore.pendingRecoveryKey(accountId: "acc_store_test"))
    }
}
