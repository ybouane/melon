#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import MelonVault
import Testing
@testable import MelonKit

// Vault v1 on the phone (docs/SYNC-E2E.md): sealed record mapping, opaque ids, envelopes, the existing-data check, the
// state machine's decisions, password records, and the whole flow against a scripted Melon Cloud.

private let accountId = "acc_v"
private func keyring() -> Keyring { Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey()) }
private func rec(_ c: String, _ id: String, _ d: JSON, _ h: String = "001-0000-dev_mac") -> JSON {
    ["collection": .string(c), "id": .string(id), "data": d, "hlc": .string(h), "deviceId": "dev_mac", "seq": 1]
}
private func sealed(_ k: Keyring, _ c: String, _ id: String, _ d: JSON) -> JSON { try! VaultSync.seal(k, collection: c, id: id, data: d) }

// MARK: - Pure parts

@Test func recordsSealOpenAndBindTheirId() throws {
    let k = keyring()
    let data: JSON = ["spaceId": "S1", "url": "https://a.dev/é", "title": "A", "order": 3, "pinned": false]
    let s = try VaultSync.seal(k, collection: "tabs", id: "T1", data: data)
    #expect(VaultSync.isSealed(s))
    #expect(s["v"] == 2 && s["e"] == 1 && s["url"] == nil)
    #expect(!s.text.contains("a.dev"))
    let o = try #require(VaultSync.open(k, collection: "tabs", id: "T1", data: s))
    #expect(o.data == data && o.epoch == 1)
    // Bound to collection and id: moved elsewhere, it doesn't open.
    #expect(VaultSync.open(k, collection: "tabs", id: "T2", data: s) == nil)
    #expect(VaultSync.open(k, collection: "folders", id: "T1", data: s) == nil)
    #expect(VaultSync.open(keyring(), collection: "tabs", id: "T1", data: s) == nil)
    #expect(VaultSync.open(k, collection: "tabs", id: "T1", data: data) == nil)       // plaintext never "opens"
    // Tombstones stay null.
    #expect(try VaultSync.seal(k, collection: "tabs", id: "T1", data: nil) == .null)
    // A rotated keyring still opens older records; new ones use the new epoch.
    let k2 = k.rotated()
    #expect(VaultSync.open(k2, collection: "tabs", id: "T1", data: s)?.epoch == 1)
    #expect(try VaultSync.seal(k2, collection: "tabs", id: "T1", data: data)["e"] == 2)
}

@Test func opaqueIdsUseTheNaturalKeys() {
    let k = keyring()
    #expect(VaultSync.recordId(k, collection: "tabs", id: "T1", data: nil) == "T1")
    #expect(VaultSync.recordId(k, collection: "spaces", id: "S1", data: ["name": "x"]) == "S1")
    #expect(VaultSync.recordId(k, collection: "history", id: "old", data: ["url": "https://x.dev/a"])
        == Vault.opaqueId(k, collection: "history", naturalKey: "https://x.dev/a"))
    #expect(VaultSync.recordId(k, collection: "extensions", id: "p:e", data: ["profileId": "p1", "extId": "abc", "name": "X"])
        == Vault.opaqueId(k, collection: "extensions", naturalKey: "p1:abc"))
    let pw: JSON = ["profileId": "default", "origin": "https://github.com", "username": "me", "password": "pw", "blocked": false]
    let id = VaultSync.recordId(k, collection: "passwords", id: "x", data: pw)
    #expect(id == Vault.opaqueId(k, collection: "passwords", naturalKey: "default\nhttps://github.com\nme"))
    #expect(id?.count == 32)
    #expect(VaultSync.recordId(k, collection: "history", id: "h", data: ["title": "no url"]) == nil)
    // Re-upload after init: opaque ids for extras, legacy password boxes dropped.
    let up = VaultSync.reupload(k, records: [("history", "sha1", ["url": "https://x.dev/a"], "h1"),
                                             ("passwords", "old", ["v": 1, "box": "zzz"], "h2"),
                                             ("tabs", "T1", ["spaceId": "S1", "url": "u"], "h3")])
    #expect(up.map(\.id) == [Vault.opaqueId(k, collection: "history", naturalKey: "https://x.dev/a")!, "T1"])
    #expect(up.map(\.hlc) == ["h1", "h3"])
}

@Test func existingDataCheck() {
    let k = keyring()
    #expect(VaultSync.check(k, records: []) == .noData)
    #expect(VaultSync.check(k, records: [rec("tabs", "T1", .null)]) == .noData)            // tombstones only
    let other = keyring()
    let foreign = rec("tabs", "T1", sealed(other, "tabs", "T1", ["url": "u"]))
    #expect(VaultSync.check(k, records: [foreign]) == .refused)
    #expect(VaultSync.check(k, records: [foreign, rec("tabs", "T2", sealed(k, "tabs", "T2", ["url": "u"]))]) == .opens)
    // A keyring after rotation continues the old one; an unrelated one doesn't.
    #expect(VaultSync.continues(k.rotated(), from: k))
    #expect(!VaultSync.continues(other, from: k))
    var dropped = k.rotated()
    dropped.keys["1"] = nil
    #expect(!VaultSync.continues(dropped, from: k))
}

@Test func stateMachineDecisions() {
    let k = keyring()
    let env = VaultEnvelope(epoch: 1, sealed: "s", issuer: "dev_mac", sig: "g")
    #expect(VaultSync.decide(VaultInfo(epoch: nil, envelope: nil), keyring: nil, accountId: accountId) == .create)
    #expect(VaultSync.decide(VaultInfo(epoch: nil, envelope: nil), keyring: k, accountId: accountId) == .create)   // reset elsewhere
    #expect(VaultSync.decide(VaultInfo(epoch: 1, envelope: nil), keyring: nil, accountId: accountId) == .request)
    #expect(VaultSync.decide(VaultInfo(epoch: 1, envelope: env), keyring: nil, accountId: accountId) == .openEnvelope(env))
    #expect(VaultSync.decide(VaultInfo(epoch: 1, envelope: env), keyring: k, accountId: accountId) == .ready)
    #expect(VaultSync.decide(VaultInfo(epoch: 1, envelope: nil), keyring: k, accountId: accountId) == .ready)
    #expect(VaultSync.decide(VaultInfo(epoch: 1, envelope: env), keyring: k, accountId: "acc_other") == .openEnvelope(env))
    // Rotated: a newer epoch with an envelope → open it; without one (this device was removed) → ask again.
    let env2 = VaultEnvelope(epoch: 2, sealed: "s", issuer: "dev_mac", sig: "g")
    #expect(VaultSync.decide(VaultInfo(epoch: 2, envelope: env2), keyring: k, accountId: accountId) == .openEnvelope(env2))
    #expect(VaultSync.decide(VaultInfo(epoch: 2, envelope: nil), keyring: k, accountId: accountId) == .request)
    #expect(VaultSync.decide(VaultInfo(epoch: 2, envelope: env), keyring: nil, accountId: accountId) == .request)  // stale envelope
}

@Test func envelopesAreSignedAndChecked() throws {
    let k = keyring()
    let mac = DeviceIdentity.ephemeral(), phone = DeviceIdentity.ephemeral()
    let env = try VaultSync.makeEnvelope(k, accountId: accountId, deviceId: "dev_phone", encPublicKey: phone.encPublicKey,
                                         issuer: "dev_mac", signing: mac.signing)
    let keys = ["dev_mac": mac.publicKey, "dev_phone": phone.publicKey]
    let opened = try VaultSync.openEnvelope(env, accountId: accountId, deviceId: "dev_phone", issuerKeys: keys, encryption: phone.encryption)
    #expect(opened == k)
    #expect(throws: VaultSyncError.unknownIssuer) {
        try VaultSync.openEnvelope(env, accountId: accountId, deviceId: "dev_phone", issuerKeys: ["dev_phone": phone.publicKey],
                                   encryption: phone.encryption)
    }
    #expect(throws: VaultSyncError.badSignature) {   // signed by another key than the issuer's registered one
        try VaultSync.openEnvelope(env, accountId: accountId, deviceId: "dev_phone", issuerKeys: ["dev_mac": phone.publicKey],
                                   encryption: phone.encryption)
    }
    #expect(throws: VaultSyncError.badSignature) {   // addressed to another device
        try VaultSync.openEnvelope(env, accountId: accountId, deviceId: "dev_other", issuerKeys: keys, encryption: phone.encryption)
    }
    var forged = env
    forged.sealed = try Vault.sealEnvelope(keyring(), deviceId: "dev_phone", encPublicKey: phone.encryption.publicKey)
    #expect(throws: VaultSyncError.badSignature) {
        try VaultSync.openEnvelope(forged, accountId: accountId, deviceId: "dev_phone", issuerKeys: keys, encryption: phone.encryption)
    }
    // Codes are the device's fingerprint words.
    #expect(Vault.deviceWords(phone.signing.publicKey) == phone.fingerprintWords)
}

private func holder(_ id: String, issuer: String, signer: DeviceIdentity, epoch: Int = 1) -> VaultHolder {
    var h = VaultHolder(deviceId: id, epoch: epoch, issuer: issuer, sig: "", sealedHash: MelonVault.B64U.encode(Data(SHA256.hash(data: Data(id.utf8)))))
    h.sig = MelonVault.B64U.encode(try! signer.signing.signature(for: VaultSync.holderStatement(accountId: accountId, h)))
    return h
}

@Test func rotationTargetsAreVerifiedHolders() {
    let me = DeviceIdentity.ephemeral(), a = DeviceIdentity.ephemeral(), b = DeviceIdentity.ephemeral(), c = DeviceIdentity.ephemeral()
    let x = DeviceIdentity.ephemeral()
    let keys = ["me": me.publicKey, "A": a.publicKey, "B": b.publicKey, "C": c.publicKey, "X": x.publicKey]
    func verify(_ known: Set<String>, _ hs: [VaultHolder]) -> Set<String> {
        VaultSync.verifiedHolders(accountId: accountId, selfId: "me", known: known, holders: hs, deviceKeys: keys)
    }
    // Chain: A (known) → B → C, listed out of order: all trusted.
    let chain = [holder("C", issuer: "B", signer: b), holder("B", issuer: "A", signer: a), holder("A", issuer: "X", signer: x)]
    #expect(verify(["A"], chain) == ["me", "A", "B", "C"])
    // Starting from this device alone, nothing in that chain links back to it.
    #expect(verify([], chain) == ["me"])
    // Issued by this device: trusted.
    #expect(verify([], [holder("B", issuer: "me", signer: me)]) == ["me", "B"])
    // Forged: claims this device issued it but another key signed it.
    #expect(verify([], [holder("B", issuer: "me", signer: x)]) == ["me"])
    // Tampered statement (another sealed envelope under the same signature).
    var t = holder("B", issuer: "me", signer: me); t.sealedHash = "AAAA"
    #expect(verify([], [t]) == ["me"])
    // Unknown issuer (not trusted, or not even a device of the account).
    #expect(verify([], [holder("B", issuer: "X", signer: x)]) == ["me"])
    #expect(verify(["Z"], [holder("B", issuer: "Z", signer: x)]) == ["me", "Z"])     // Z has no registered key
    // Self-issued (recovered with the words): only when known here.
    #expect(verify([], [holder("B", issuer: "B", signer: b)]) == ["me"])
    #expect(verify(["B"], [holder("B", issuer: "B", signer: b)]) == ["me", "B"])
    // Parsed from GET /v1/vault.
    let h = holder("B", issuer: "me", signer: me)
    let info = VaultInfo(["epoch": 1, "holders": [["deviceId": "B", "epoch": 1, "issuer": "me", "sig": .string(h.sig), "sealedHash": .string(h.sealedHash)]]])
    #expect(info.holders == [h])
}

@Test func passwordRecordsMapToLogins() {
    let store = PasswordVault(secure: SecureStore(.memory))
    store.load(accountId: accountId)
    let d: JSON = ["profileId": "default", "origin": "https://www.github.com", "username": "me", "password": "s3cret", "blocked": false]
    #expect(PasswordVault.login(d) == .init(profileId: "default", origin: "https://www.github.com", username: "me", password: "s3cret", blocked: false))
    #expect(PasswordVault.login(["username": "x"]) == nil)
    #expect(store.apply(id: "P1", hlc: "002", data: d))
    #expect(!store.apply(id: "P1", hlc: "001", data: nil))     // older: ignored
    #expect(store.logins["P1"]?.password == "s3cret")
    store.save()
    let again = PasswordVault(secure: store.secure)
    again.load(accountId: accountId)
    #expect(again.logins["P1"]?.username == "me")
    #expect(again.apply(id: "P1", hlc: "003", data: nil))      // deleted on another device
    #expect(again.logins["P1"] == nil)
    #expect(SavedPassword(id: "P1", origin: "https://www.github.com", username: "me", profileId: "default").site == "github.com")
}

@Test func sealedLeasesOpenWithTheServerKey() throws {
    let server = Curve25519.Signing.PrivateKey()
    let edPub = MelonVault.B64U.encode(server.publicKey.rawRepresentation)
    let serverId = try #require(MelonSecure.serverId(of: edPub))
    let k = keyring()
    let key = try #require(Vault.leaseKey(k, serverId: serverId))
    let urls: JSON = [["kind": "tunnel", "url": "wss://a.trycloudflare.com"]]
    let now = Date().timeIntervalSince1970 * 1000
    let box = try Vault.sealLeaseUrls(key: key, serverId: serverId, generation: 3, urls: urls.vaultValue)
    var body: [String: JSON] = ["v": 1, "serverId": .string(serverId), "generation": 3, "issuedAt": .number(now - 1000),
                                "expiresAt": .number(now + 600_000), "box": JSON(box.jsonValue)]
    let sig = try server.signature(for: Data(EndpointLease.message(.object(body)).utf8))
    body["sig"] = .string(MelonVault.B64U.encode(sig))
    let lease = JSON.object(body)
    let ok = try EndpointLease.check(lease, edPub: edPub, newest: nil, leaseKey: key).get()
    #expect(ok.urls.map(\.url) == ["wss://a.trycloudflare.com"])
    #expect(throws: EndpointLease.Rejection.badSignature) { try EndpointLease.check(lease, edPub: edPub, newest: nil).get() }
    let wrongKey = try #require(Vault.leaseKey(keyring(), serverId: serverId))
    #expect(throws: EndpointLease.Rejection.badSignature) { try EndpointLease.check(lease, edPub: edPub, newest: nil, leaseKey: wrongKey).get() }
    var swapped = body
    swapped["urls"] = [["kind": "tunnel", "url": "wss://evil.example"]]
    #expect(throws: EndpointLease.Rejection.badSignature) {
        try EndpointLease.check(.object(swapped), edPub: edPub, newest: nil, leaseKey: key).get()
    }
}

// MARK: - Against a scripted Melon Cloud

@MainActor private struct Phone {
    let host: String
    let api: CloudAPI
    let store = SyncedSpacesStore()
    let facade = SyncVault()
    let sync: SyncService
    let vault: VaultService
    let device = DeviceIdentity.ephemeral()
    let secure = SecureStore(.memory)
    let home: URL

    init(_ host: String) {
        self.host = host
        home = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-vault-\(UUID().uuidString.prefix(6))")
        secure.setCodable(CloudTokens(accessToken: "tok", refreshToken: "ref", expiresAt: Date().addingTimeInterval(3600),
                                      accountId: accountId, email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
        let conf = URLSessionConfiguration.ephemeral
        conf.protocolClasses = [MockCloud.self]
        api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"),
                       store: secure, configuration: conf)
        sync = SyncService(api: api, store: store, cacheFile: home.appendingPathComponent("sync-cache.json"))
        vault = VaultService(api: api, device: device, secure: secure, facade: facade)
        vault.waitPollInterval = .seconds(3600)
        vault.sync = sync
        sync.vault = vault
        store.impl = sync
        facade.impl = vault
    }

    func route(_ key: String, _ answer: JSON?) { MockCloud.routes.withLock { $0[host, default: [:]][key] = answer } }
    func seen(_ method: String, _ path: String) -> [MockCloud.Seen] {
        MockCloud.seen.withLock { $0 }.filter { $0.host == host && $0.method == method && $0.path == path }
    }
    func finish() { vault.accountChanged(nil); sync.stop(clear: true); try? FileManager.default.removeItem(at: home) }
    func pushed() -> [JSON] { seen("POST", "/v1/sync/push").flatMap { $0.body?["ops"]?.array ?? [] } }
    /// Waits (≤ 5 s) for background sync rounds to get somewhere.
    func eventually(_ cond: () -> Bool) async {
        for _ in 0..<100 where !cond() { try? await Task.sleep(for: .milliseconds(50)) }
    }
}

@MainActor @Test func approvedPhoneOpensSealedRecordsPushesSealedAndStoresPasswords() async throws {
    let phone = Phone("vault-open.test")
    defer { phone.finish() }
    let mac = DeviceIdentity.ephemeral()
    let k = keyring()
    let env = try VaultSync.makeEnvelope(k, accountId: accountId, deviceId: "dev_phone", encPublicKey: phone.device.encPublicKey,
                                         issuer: "dev_mac", signing: mac.signing)
    let pw: JSON = ["profileId": "default", "origin": "https://github.com", "username": "me", "password": "s3cret", "blocked": false]
    let pwId = try #require(VaultSync.recordId(k, collection: "passwords", id: "", data: pw))
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": env.json, "hasRecovery": true, "requests": []])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId), "email": "a@b.c"], "devices": [
        ["id": "dev_mac", "name": "Studio", "platform": "macos", "publicKey": .string(mac.publicKey), "encPublicKey": .string(mac.encPublicKey)],
        ["id": "dev_phone", "name": "iPhone", "platform": "ios", "publicKey": .string(phone.device.publicKey)],
    ]])
    phone.route("GET /v1/sync/pull", ["cursor": 5, "more": false, "records": [
        rec("spaces", "S1", sealed(k, "spaces", "S1", ["name": "Melon", "order": 0, "environmentId": "ms2_env", "environment": ["kind": "local"]])),
        rec("tabs", "T1", sealed(k, "tabs", "T1", ["spaceId": "S1", "url": "https://a.dev", "title": "A", "order": 1])),
        rec("tabs", "TX", sealed(keyring(), "tabs", "TX", ["spaceId": "S1", "url": "https://forged", "title": "X", "order": 2])),
        rec("tabs", "TP", ["spaceId": "S1", "url": "https://plain", "title": "P", "order": 3]),
        rec("passwords", pwId, sealed(k, "passwords", pwId, pw)),
    ]])
    phone.route("GET /v1/shares", ["shares": [["spaceId": "S1", "ownerDeviceId": "dev_mac", "environmentId": "ms2_old", "state": "active", "epoch": 1]],
                                   "grants": [], "purges": []])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()

    #expect(phone.facade.state == .ready)
    #expect(phone.secure.data(VaultService.keyringAccount(accountId)) != nil)
    // Only what opened is applied: the forged and the plaintext tab are ignored.
    #expect(phone.store.tabs(in: "S1").map(\.id) == ["T1"])
    #expect(phone.store.spaces.first?.name == "Melon")
    #expect(phone.sync.environmentId(for: "S1") == "ms2_env")          // from the encrypted record, not the share
    // Passwords: in the Keychain store, listed without the secret.
    #expect(phone.facade.passwords.map(\.site) == ["github.com"])
    #expect(phone.facade.password(for: pwId) == "s3cret")
    let cacheText = (try? String(contentsOf: phone.home.appendingPathComponent("sync-cache.json"), encoding: .utf8)) ?? ""
    #expect(!cacheText.contains("s3cret"))

    // A tab edit on the phone is pushed sealed, and opens to what was written.
    let tab = try #require(phone.store.openWebTab(spaceId: "S1", url: "https://new.dev", title: "New"))
    await phone.sync.syncNow()
    let ops = phone.seen("POST", "/v1/sync/push").flatMap { $0.body?["ops"]?.array ?? [] }
    let op = try #require(ops.first { $0["id"]?.string == tab.id })
    let data = try #require(op["data"])
    #expect(VaultSync.isSealed(data) && !data.text.contains("new.dev"))
    #expect(VaultSync.open(k, collection: "tabs", id: tab.id, data: data)?.data["url"]?.string == "https://new.dev")

    // Deleted on another device → gone here.
    phone.route("GET /v1/sync/pull", ["cursor": 6, "more": false, "records": [rec("passwords", pwId, .null, "002-0000-dev_mac")]])
    await phone.sync.syncNow()
    #expect(phone.facade.passwords.isEmpty && phone.facade.password(for: pwId) == nil)

    // Signing out deletes the keyring and passwords.
    phone.vault.accountChanged(nil)
    #expect(phone.secure.data(VaultService.keyringAccount(accountId)) == nil)
    #expect(phone.secure.data(PasswordVault.account(accountId)) == nil)
}

@MainActor @Test func envelopeThatOpensNothingIsRefused() async throws {
    let phone = Phone("vault-refuse.test")
    defer { phone.finish() }
    let mac = DeviceIdentity.ephemeral()
    let cloudKey = keyring()                              // a cloud handing out its own key
    let env = try VaultSync.makeEnvelope(cloudKey, accountId: accountId, deviceId: "dev_phone", encPublicKey: phone.device.encPublicKey,
                                         issuer: "dev_mac", signing: mac.signing)
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": env.json, "hasRecovery": true, "requests": []])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [["id": "dev_mac", "publicKey": .string(mac.publicKey)]]])
    phone.route("GET /v1/sync/pull", ["cursor": 1, "more": false, "records": [rec("tabs", "T1", sealed(keyring(), "tabs", "T1", ["url": "u"]))]])
    phone.route("POST /v1/vault/request", ["deviceId": "dev_phone", "requestedAt": .number(Date().timeIntervalSince1970 * 1000)])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.vault.keyring == nil)
    #expect(phone.store.status == .locked)
    #expect(phone.facade.lastError == VaultSyncError.refused.errorDescription)
    guard case .waitingForApproval(let words, let exp, false) = phone.facade.state else { Issue.record("not waiting"); return }
    #expect(words == phone.device.fingerprintWords && exp != nil)
    #expect(phone.seen("POST", "/v1/sync/push").isEmpty)
}

@MainActor @Test func newPhoneAsksDeclineAskAgainAndRecovery() async throws {
    let phone = Phone("vault-request.test")
    defer { phone.finish() }
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": []])
    phone.route("POST /v1/vault/request", ["deviceId": "dev_phone", "requestedAt": .number(Date().timeIntervalSince1970 * 1000)])
    let tab: JSON = ["spaceId": "S1", "url": "https://a.dev", "title": "A", "order": 0]
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.seen("POST", "/v1/vault/request").count == 1)
    #expect(phone.store.status == .locked)
    await phone.sync.syncNow()                                             // still pending: not asked again
    #expect(phone.seen("POST", "/v1/vault/request").count == 1)

    phone.vault.live(["type": "vault-declined"])
    #expect(phone.facade.state == .waitingForApproval(words: phone.device.fingerprintWords, expiresAt: nil, declined: true))
    await phone.facade.askAgain()
    #expect(phone.seen("POST", "/v1/vault/request").count == 2)

    // Recovery key: per-word errors, then the words open the recovery envelope and the phone stores its own envelope.
    let r = Vault.newRecoveryKey()
    let k = Keyring.new(accountId: accountId, recoveryKey: r)
    var words = Vault.recoveryWords(from: r)!
    phone.route("GET /v1/vault/recovery", ["recovery": JSON(try Vault.sealRecovery(k).jsonValue)])
    phone.route("GET /v1/sync/pull", ["cursor": 1, "more": false, "records": [rec("tabs", "T1", sealed(k, "tabs", "T1", tab))]])
    phone.route("PUT /v1/vault/self", [:])
    var typo = words
    typo[6] = "melonz"
    await #expect(throws: RecoveryWordsError.unknownWord(index: 7, word: "melonz")) { try await phone.facade.useRecoveryKey(typo.joined(separator: " ")) }
    await #expect(throws: RecoveryWordsError.wrongCount(23)) { try await phone.facade.useRecoveryKey(words.dropLast().joined(separator: " ")) }
    let otherWords = Vault.recoveryWords(from: Vault.newRecoveryKey())!
    await #expect(throws: VaultSyncError.badRecovery) { try await phone.facade.useRecoveryKey(otherWords.joined(separator: " ")) }
    words[0] = words[0].uppercased()
    try await phone.facade.useRecoveryKey(words.joined(separator: "  \n"))
    #expect(phone.facade.state == .ready)
    let selfEnv = try #require(phone.seen("PUT", "/v1/vault/self").last?.body.flatMap(VaultEnvelope.init))
    #expect(selfEnv.issuer == "dev_phone" && selfEnv.epoch == 1)
    let opened = try VaultSync.openEnvelope(selfEnv, accountId: accountId, deviceId: "dev_phone",
                                            issuerKeys: ["dev_phone": phone.device.publicKey], encryption: phone.device.encryption)
    #expect(opened == k)
}

@MainActor @Test func firstDeviceCreatesTheVaultAndReuploadsSealed() async throws {
    let phone = Phone("vault-first.test")
    defer { phone.finish() }
    phone.route("GET /v1/vault", ["epoch": .null, "envelope": .null, "hasRecovery": false, "requests": []])
    phone.route("GET /v1/sync/pull", ["cursor": 3, "more": false, "records": [
        rec("spaces", "S1", ["name": "Melon", "order": 0]),
        rec("tabs", "T1", ["spaceId": "S1", "url": "https://a.dev", "title": "A", "order": 0]),
        rec("history", "sha1hex", ["url": "https://visited.dev", "title": "V", "date": 1]),
        rec("passwords", "legacy", ["v": 1, "box": "abc"]),
    ]])
    phone.route("POST /v1/vault/init", ["wiped": 4])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    guard case .newRecoveryKey(let words) = phone.facade.state else { Issue.record("no recovery words"); return }
    #expect(words.count == 24)
    #expect(phone.store.tabs(in: "S1").map(\.id) == ["T1"])        // merged before init
    #expect(phone.seen("POST", "/v1/sync/push").isEmpty)             // nothing pushed until the vault exists

    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": []])
    phone.route("GET /v1/sync/pull", ["cursor": 0, "more": false, "records": []])
    try await phone.facade.finishSetup()
    #expect(phone.facade.state == .ready)
    let k = try #require(phone.vault.keyring)
    let body = try #require(phone.seen("POST", "/v1/vault/init").last?.body)
    #expect(body["epoch"] == 1 && body["envelope"]?["issuer"] == "dev_phone")
    let box = try #require(body["recovery"].flatMap { RecoveryBox(json: $0.vaultValue) })
    #expect(Vault.openRecovery(box, recoveryKey: try Vault.parseRecoveryWords(words.joined(separator: " ")), accountId: accountId) == k)
    await phone.sync.syncNow()
    await phone.eventually { phone.pushed().count >= 3 }
    let ops = phone.pushed()
    #expect(Set(ops.compactMap { $0["collection"]?.string }) == ["spaces", "tabs", "history"])
    #expect(ops.allSatisfy { $0["data"].map(VaultSync.isSealed) == true })
    let hist = try #require(ops.first { $0["collection"] == "history" })
    #expect(hist["id"]?.string == Vault.opaqueId(k, collection: "history", naturalKey: "https://visited.dev"))
    #expect(hist["hlc"] == "001-0000-dev_mac")
    let tabOp = try #require(ops.first { $0["id"] == "T1" })
    #expect(VaultSync.open(k, collection: "tabs", id: "T1", data: tabOp["data"]!)?.data["url"] == "https://a.dev")
}

@MainActor @Test func holderApprovesDeclinesAndRotatesForANewRecoveryKey() async throws {
    let phone = Phone("vault-holder.test")
    defer { phone.finish() }
    let k = keyring()
    phone.secure.set(k.canonicalData, for: VaultService.keyringAccount(accountId))
    let mac = DeviceIdentity.ephemeral(), newMac = DeviceIdentity.ephemeral(), other = DeviceIdentity.ephemeral()
    let now = Date().timeIntervalSince1970 * 1000
    let request: JSON = ["deviceId": "dev_new", "name": "Air", "platform": "macos", "publicKey": .string(newMac.publicKey),
                         "encPublicKey": .string(newMac.encPublicKey), "requestedAt": .number(now)]
    let request2: JSON = ["deviceId": "dev_other", "name": "Old", "platform": "ios", "publicKey": .string(other.publicKey),
                          "encPublicKey": .string(other.encPublicKey), "requestedAt": .number(now)]
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": ["epoch": 1, "sealed": "x", "issuer": "dev_phone", "sig": "y"],
                                  "hasRecovery": true, "requests": [request, request2]])
    phone.route("GET /v1/sync/pull", ["cursor": 0, "more": false, "records": []])
    phone.route("PUT /v1/vault/envelopes/dev_new", [:])
    phone.route("DELETE /v1/vault/requests/dev_other", [:])
    phone.route("POST /v1/vault/rotate", [:])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [
        ["id": "dev_mac", "publicKey": .string(mac.publicKey), "encPublicKey": .string(mac.encPublicKey)],
        ["id": "dev_phone", "publicKey": .string(phone.device.publicKey), "encPublicKey": .string(phone.device.encPublicKey)],
        ["id": "dev_new", "publicKey": .string(newMac.publicKey), "encPublicKey": .string(newMac.encPublicKey)],
        ["id": "dev_nokey", "publicKey": "abc"],
    ]])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.facade.state == .ready)
    #expect(phone.facade.approvals.map(\.id) == ["dev_new", "dev_other"])
    let a = phone.facade.approvals[0]
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": ["epoch": 1, "sealed": "x", "issuer": "dev_phone", "sig": "y"],
                                  "hasRecovery": true, "requests": []])       // what the server answers once they're handled
    #expect(a.words == Vault.deviceWords(newMac.signing.publicKey) && a.platformName == "Mac" && a.name == "Air")

    try await phone.facade.approve(a)
    let put = try #require(phone.seen("PUT", "/v1/vault/envelopes/dev_new").last?.body.flatMap(VaultEnvelope.init))
    #expect(try VaultSync.openEnvelope(put, accountId: accountId, deviceId: "dev_new", issuerKeys: ["dev_phone": phone.device.publicKey],
                                       encryption: newMac.encryption) == k)
    await phone.facade.decline(try #require(phone.facade.approvals.first { $0.id == "dev_other" }))
    #expect(phone.facade.approvals.isEmpty)
    #expect(phone.seen("DELETE", "/v1/vault/requests/dev_other").count == 1)
    phone.vault.live(["type": "vault-resolved", "deviceId": "dev_new", "approved": true])
    #expect(phone.facade.approvals.isEmpty)

    // New recovery key: epoch 2 only for verified holders. dev_mac's envelope was issued by this phone; dev_new was approved
    // here; dev_evil claims an envelope from this phone with a forged signature; dev_other was declined.
    let evil = DeviceIdentity.ephemeral()
    func h(_ v: VaultHolder) -> JSON { ["deviceId": .string(v.deviceId), "epoch": 1, "issuer": .string(v.issuer), "sig": .string(v.sig), "sealedHash": .string(v.sealedHash)] }
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": [request2], "holders": [
        h(holder("dev_mac", issuer: "dev_phone", signer: phone.device)), h(holder("dev_evil", issuer: "dev_phone", signer: evil)),
        h(holder("dev_other", issuer: "dev_other", signer: other)),
    ]])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [
        ["id": "dev_mac", "publicKey": .string(mac.publicKey), "encPublicKey": .string(mac.encPublicKey)],
        ["id": "dev_phone", "publicKey": .string(phone.device.publicKey), "encPublicKey": .string(phone.device.encPublicKey)],
        ["id": "dev_new", "publicKey": .string(newMac.publicKey), "encPublicKey": .string(newMac.encPublicKey)],
        ["id": "dev_evil", "publicKey": .string(evil.publicKey), "encPublicKey": .string(evil.encPublicKey)],
        ["id": "dev_other", "publicKey": .string(other.publicKey), "encPublicKey": .string(other.encPublicKey)],
        ["id": "dev_nokey", "publicKey": "abc"],
    ]])
    phone.facade.prepareNewRecoveryKey()
    defer { phone.route("GET /v1/vault", ["epoch": 2, "envelope": .null, "hasRecovery": true, "requests": []]) }
    let words = try #require(phone.facade.pendingRecoveryWords)
    try await phone.facade.commitNewRecoveryKey()
    #expect(phone.facade.pendingRecoveryWords == nil)
    let body = try #require(phone.seen("POST", "/v1/vault/rotate").last?.body)
    #expect(body["epoch"] == 2)
    let envs = try #require(body["envelopes"]?.object)
    #expect(Set(envs.keys) == ["dev_mac", "dev_phone", "dev_new"])
    #expect(phone.vault.knownHolders.isSuperset(of: ["dev_mac", "dev_new"]))
    let macEnv = VaultEnvelope(epoch: 2, sealed: envs["dev_mac"]!["sealed"]!.string!, issuer: "dev_phone", sig: envs["dev_mac"]!["sig"]!.string!)
    let k2 = try VaultSync.openEnvelope(macEnv, accountId: accountId, deviceId: "dev_mac", issuerKeys: ["dev_phone": phone.device.publicKey],
                                        encryption: mac.encryption)
    #expect(k2.epoch == 2 && VaultSync.continues(k2, from: k) && phone.vault.keyring == k2)
    let box = try #require(body["recovery"].flatMap { RecoveryBox(json: $0.vaultValue) })
    #expect(Vault.openRecovery(box, recoveryKey: try Vault.parseRecoveryWords(words.joined(separator: " ")), accountId: accountId) == k2)
}

@MainActor @Test func olderEpochTabsAreReencryptedGradually() async throws {
    let phone = Phone("vault-reencrypt.test")
    defer { phone.finish() }
    let k1 = keyring()
    let k2 = k1.rotated()
    phone.secure.set(k2.canonicalData, for: VaultService.keyringAccount(accountId))
    phone.route("GET /v1/vault", ["epoch": 2, "envelope": .null, "hasRecovery": true, "requests": []])
    let old: [JSON] = (0..<5).map { i in
        rec("tabs", "T\(i)", sealed(k1, "tabs", "T\(i)", ["spaceId": "S1", "url": .string("https://\(i).dev"), "order": .number(Double(i))]))
    }
    phone.route("GET /v1/sync/pull", ["cursor": 1, "more": false,
                                      "records": .array(old + [rec("tabs", "N", sealed(k2, "tabs", "N", ["spaceId": "S1", "url": "https://n.dev"]))])])
    phone.sync.reencryptBatch = 3
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    var ops = phone.seen("POST", "/v1/sync/push").flatMap { $0.body?["ops"]?.array ?? [] }
    #expect(ops.count == 3 && ops.allSatisfy { $0["data"]?["e"] == 2 && $0["id"] != "N" })
    await phone.sync.syncNow()
    ops = phone.seen("POST", "/v1/sync/push").flatMap { $0.body?["ops"]?.array ?? [] }
    #expect(Set(ops.compactMap { $0["id"]?.string }) == ["T0", "T1", "T2", "T3", "T4"])
}

@MainActor @Test func resetDropsTheKeyAndStartsOver() async throws {
    let phone = Phone("vault-reset.test")
    defer { phone.finish() }
    let k = keyring()
    phone.secure.set(k.canonicalData, for: VaultService.keyringAccount(accountId))
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": []])
    phone.route("GET /v1/sync/pull", ["cursor": 1, "more": false, "records": [rec("tabs", "T1", sealed(k, "tabs", "T1", ["spaceId": "S1", "url": "u"]))]])
    phone.route("DELETE /v1/vault", [:])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.facade.state == .ready)
    phone.route("GET /v1/vault", ["epoch": .null, "envelope": .null, "hasRecovery": false, "requests": []])
    phone.route("GET /v1/sync/pull", ["cursor": 0, "more": false, "records": []])
    try await phone.facade.resetSync(confirmEmail: "a@b.c")
    #expect(phone.seen("DELETE", "/v1/vault").last?.body?["confirm"] == "a@b.c")
    #expect(phone.secure.data(VaultService.keyringAccount(accountId)) == nil)
    #expect(phone.vault.keyring == nil)
    await phone.eventually { if case .newRecoveryKey = phone.facade.state { true } else { false } }
    guard case .newRecoveryKey(let w) = phone.facade.state else { Issue.record("expected the first-device flow"); return }
    #expect(w.count == 24)
}

@MainActor @Test func devicesAreNamedFromSealedProfilesNeverInTheClear() async throws {
    let phone = Phone("vault-profiles.test")
    defer { phone.finish() }
    let k = keyring()
    phone.secure.set(k.canonicalData, for: VaultService.keyringAccount(accountId))
    let mac = DeviceIdentity.ephemeral(), newMac = DeviceIdentity.ephemeral()
    // A new Mac asks for the key with its name sealed to this phone (none in the clear).
    let joined = try Vault.sealJoinProfile(DeviceProfile(name: "Air", platform: "mac"), accountId: accountId, from: "dev_new",
                                           to: "dev_phone", encPublicKey: phone.device.encryption.publicKey)
    let request: JSON = ["deviceId": "dev_new", "profile": .string(joined), "publicKey": .string(newMac.publicKey),
                         "encPublicKey": .string(newMac.encPublicKey), "requestedAt": .number(Date().timeIntervalSince1970 * 1000)]
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": ["epoch": 1, "sealed": "x", "issuer": "dev_phone", "sig": "y"],
                                  "hasRecovery": true, "requests": [request]])
    phone.route("GET /v1/sync/pull", ["cursor": 0, "more": false, "records": []])
    phone.route("PUT /v1/account/device-profile", [:])
    let studio = try Vault.sealDeviceProfile(k, deviceId: "dev_mac", profile: DeviceProfile(name: "Studio", platform: "mac"))
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [
        ["id": "dev_mac", "profile": JSON(studio.jsonValue), "publicKey": .string(mac.publicKey), "encPublicKey": .string(mac.encPublicKey)],
        ["id": "dev_phone", "publicKey": .string(phone.device.publicKey), "encPublicKey": .string(phone.device.encPublicKey)],
    ]])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.facade.state == .ready)
    #expect(phone.facade.approvals.map(\.name) == ["Air"])
    #expect(phone.vault.profile(of: ["id": "dev_mac", "profile": JSON(studio.jsonValue)])?.name == "Studio")
    // This phone stores its own name sealed: Melon Cloud gets ciphertext the keyring opens.
    await phone.eventually { !phone.seen("PUT", "/v1/account/device-profile").isEmpty }
    let body = try #require(phone.seen("PUT", "/v1/account/device-profile").last?.body)
    let sealedMine = try #require(body["profile"])
    let mine = try #require(Vault.openDeviceProfile(k, deviceId: "dev_phone", sealed: sealedMine.vaultValue))
    #expect(mine.platform == "ios" && !mine.name.isEmpty)
    #expect(!body.text.contains(mine.name))
    // Not sent again for the same epoch and name.
    await phone.vault.publishProfile(k)
    #expect(phone.seen("PUT", "/v1/account/device-profile").count == 1)
}

@MainActor @Test func keyRequestSealsTheNameToEachOtherDevice() async throws {
    let phone = Phone("vault-join.test")
    defer { phone.finish() }
    let mac = DeviceIdentity.ephemeral()
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": []])
    phone.route("POST /v1/vault/request", ["deviceId": "dev_phone", "requestedAt": .number(Date().timeIntervalSince1970 * 1000)])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [
        ["id": "dev_mac", "publicKey": .string(mac.publicKey), "encPublicKey": .string(mac.encPublicKey)],
        ["id": "dev_phone", "publicKey": .string(phone.device.publicKey), "encPublicKey": .string(phone.device.encPublicKey)],
        ["id": "dev_nokey", "publicKey": "abc"],
    ]])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    let body = try #require(phone.seen("POST", "/v1/vault/request").last?.body)
    let profiles = try #require(body["profiles"]?.object)
    #expect(Set(profiles.keys) == ["dev_mac"], "to every other device with an encryption key, not to itself")
    let toMac = try #require(profiles["dev_mac"]?.string)
    let p = try #require(Vault.openJoinProfile(toMac, encPrivateKey: mac.encryption, accountId: accountId, from: "dev_phone", to: "dev_mac"))
    #expect(p.platform == "ios")
    #expect(!body.text.contains(p.name))
}

@MainActor @Test func unprovenMassDeletionWaitsAndForgedProofsAreIgnored() async throws {
    let phone = Phone("vault-held.test")
    defer { phone.finish() }
    let k = keyring()
    phone.secure.set(k.canonicalData, for: VaultService.keyringAccount(accountId))
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": .null, "hasRecovery": true, "requests": []])
    var records = [rec("spaces", "S1", sealed(k, "spaces", "S1", ["name": "Melon", "order": 0]))]
    for i in 0..<30 {
        records.append(rec("tabs", "T\(i)", sealed(k, "tabs", "T\(i)", ["spaceId": "S1", "url": .string("https://a.dev/\(i)"), "title": "A", "order": .number(Double(i))])))
    }
    phone.route("GET /v1/sync/pull", ["cursor": 31, "more": false, "records": .array(records)])
    phone.route("GET /v1/shares", ["shares": [], "grants": [], "purges": []])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.store.tabs(in: "S1").count == 30)

    // A deletion with a proof that doesn't match is ignored outright.
    var forged = rec("tabs", "T0", .null, "002-0000-dev_mac").object!
    forged["proof"] = ["e": 1, "m": "AAAA"]
    phone.route("GET /v1/sync/pull", ["cursor": 32, "more": false, "records": [.object(forged)]])
    await phone.sync.syncNow()
    #expect(phone.store.tabs(in: "S1").count == 30 && phone.facade.heldDeletes == 0)

    phone.route("GET /v1/sync/pull", ["cursor": 62, "more": false, "records": .array((0..<30).map { rec("tabs", "T\($0)", .null, "003-0000-dev_mac") })])
    await phone.sync.syncNow()
    #expect(phone.facade.heldDeletes == 30)
    #expect(phone.store.tabs(in: "S1").count == 30)

    phone.route("GET /v1/sync/pull", ["cursor": 62, "more": false, "records": []])
    phone.facade.answerHeldDeletes(apply: false)
    await phone.sync.syncNow()
    await phone.eventually { phone.pushed().count >= 30 }
    #expect(phone.facade.heldDeletes == 0 && phone.store.tabs(in: "S1").count == 30)
    let op = try #require(phone.pushed().first { $0["id"]?.string == "T3" })
    #expect(op["data"] != .null && VaultSync.checkProof(k, op) == .ok)
}

@MainActor @Test func anotherKeyThanTheOneHeldWaitsForThePerson() async throws {
    let phone = Phone("vault-changed.test")
    defer { phone.finish() }
    let mac = DeviceIdentity.ephemeral()
    let old = keyring()
    let next = keyring()
    phone.secure.setCodable(KeyringAnchor(old), for: VaultService.anchorAccount(accountId))     // held before a sign-out
    let env = try VaultSync.makeEnvelope(next, accountId: accountId, deviceId: "dev_phone", encPublicKey: phone.device.encPublicKey,
                                         issuer: "dev_mac", signing: mac.signing)
    phone.route("GET /v1/vault", ["epoch": 1, "envelope": env.json, "hasRecovery": true, "requests": []])
    phone.route("GET /v1/account", ["account": ["id": .string(accountId)], "devices": [["id": "dev_mac", "publicKey": .string(mac.publicKey)]]])
    phone.route("GET /v1/sync/pull", ["cursor": 0, "more": false, "records": []])
    phone.route("GET /v1/shares", ["shares": [], "grants": [], "purges": []])
    await phone.sync.accountChanged()
    await phone.sync.syncNow()
    #expect(phone.facade.state == .changed)
    #expect(phone.vault.keyring == nil && phone.pushed().isEmpty)
    await phone.facade.acceptNewKey()
    #expect(phone.facade.state == .ready && phone.vault.keyring == next)
}

@Test func otherDevicesAddressesAndClocksAreBounded() {
    let tab = SyncMapper.webTab(id: "T", data: ["spaceId": "S", "url": "javascript:alert(1)", "pinnedURL": "file:///etc/passwd"])
    #expect(tab?.content == .web(url: "about:blank") && tab?.pinnedURL == nil)      // kept, never opened
    var clock = HybridClock()
    let now = Date(timeIntervalSince1970: 1_000)
    clock.observe("000000999999999-0000-dev_b", now: now)
    #expect(clock.ms == 0)
    clock.ms = 999_999_999
    #expect(clock.tick(deviceId: "a", now: now) == "000000001000000-0000-a")
}
