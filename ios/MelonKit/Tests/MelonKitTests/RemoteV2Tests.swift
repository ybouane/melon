#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import Testing
@testable import MelonKit

// Protocol v2 client pieces against fixtures made by the Node code (RemoteV2Fixtures.swift): signed endpoint leases,
// sealed access grants, pairing links, server records (lenient decoding, v1 migration) and the device identity.

private let F = v2Fixtures
private let T = F["T"]!.number!
private let serverEdPub = F["serverEdPub"]!.string!
private let serverId = F["serverId"]!.string!

// MARK: - Leases

@Test func leaseValidVerifiesAgainstThePinnedKey() throws {
    let r = EndpointLease.check(F["lease"]!, edPub: serverEdPub, newest: nil, now: T + 1000)
    let ok = try r.get()
    #expect(ok.mark == LeaseMark(generation: 3, issuedAt: T))
    #expect(ok.urls.map(\.url) == ["wss://quiet-river-1234.trycloudflare.com", "ws://192.168.1.5:43117"])
    #expect(ok.urls.map(\.kind) == [.tunnel, .direct])
    // The same generation again (equal issuedAt) is fine; a newer one too.
    #expect((try? EndpointLease.check(F["lease"]!, edPub: serverEdPub, newest: ok.mark, now: T + 1000).get()) != nil)
    #expect((try? EndpointLease.check(F["leaseNext"]!, edPub: serverEdPub, newest: ok.mark, now: T + 61_000).get())?.mark.generation == 4)
}

@Test func leaseForgedWrongServerStaleExpiredAndMalformedAreRefused() {
    let now = T + 1000
    func check(_ l: JSON, _ key: String = serverEdPub, newest: LeaseMark? = nil, at: Double = now) -> EndpointLease.Rejection? {
        if case .failure(let r) = EndpointLease.check(l, edPub: key, newest: newest, now: at) { return r }
        return nil
    }
    // Forged: an attacker swaps in their own tunnel, keeping the signature.
    var forged = F["lease"]!
    forged[set: "urls"] = [["kind": "tunnel", "url": "wss://evil.trycloudflare.com"]]
    #expect(check(forged) == .badSignature)
    var bumped = F["lease"]!
    bumped[set: "generation"] = 99
    #expect(check(bumped) == .badSignature)
    // Signed by another server: names a different server id than the pinned key's.
    #expect(check(F["otherLease"]!) == .wrongServer)
    // Claims the pinned server's id but signed by another key.
    #expect(check(F["impostorLease"]!) == .badSignature)
    // The pinned key is another server's: the lease names a different server.
    #expect(check(F["lease"]!, F["otherEdPub"]!.string!) == .wrongServer)
    // Rollback: an older generation, or the same generation issued earlier.
    #expect(check(F["lease"]!, newest: LeaseMark(generation: 4, issuedAt: T)) == .stale)
    #expect(check(F["lease"]!, newest: LeaseMark(generation: 3, issuedAt: T + 1)) == .stale)
    // Expired, or issued in the future.
    #expect(check(F["lease"]!, at: T + 2 * 3_600_000) == .expired)
    #expect(check(F["lease"]!, at: T - 10 * 60_000) == .expired)
    // Malformed.
    var badUrl = F["lease"]!
    badUrl[set: "urls"] = [["kind": "tunnel", "url": "https://x.trycloudflare.com"]]
    #expect(check(badUrl) == .malformed)
    var badKind = F["lease"]!
    badKind[set: "urls"] = [["kind": "relay", "url": "wss://melon.surf"]]
    #expect(check(badKind) == .malformed)
    #expect(check(["v": 2]) == .malformed)
    #expect(check(.null) == .malformed)
}

@Test func connectionAcceptsOnlyVerifiedNewerLeases() async throws {
    var rec = ServerRecord(serverId: serverId, edPub: serverEdPub, name: "Studio",
                           routes: [Route(kind: .direct, url: "ws://10.0.0.9:43117", source: .pairing)])
    rec.leaseMark = LeaseMark(generation: 2, issuedAt: T - 1)
    let core = ConnectionCore(record: rec, identity: DeviceIdentity.ephemeral().session(name: "t"), hub: EventHub(),
                              onState: { _ in }, onRecord: { _ in })
    // Fixtures are issued in 2027: accept them as of "now" only if they are still unexpired then — check via the
    // pure function above; here, a lease that verifies but is expired relative to the wall clock is refused.
    let accepted = await core.acceptLease(F["lease"]!)
    let wallNow = Date().timeIntervalSince1970 * 1000
    #expect(accepted == (wallNow < T + 2 * 3_600_000 && wallNow > T - 5 * 60_000))
    var forged = F["lease"]!
    forged[set: "urls"] = [["kind": "tunnel", "url": "wss://evil.trycloudflare.com"]]
    #expect(await core.acceptLease(forged) == false)
    #expect(await core.record.routes.contains { $0.url.contains("evil") } == false)
    #expect(await core.record.routes.first { $0.source == .pairing }?.url == "ws://10.0.0.9:43117")
}

@Test func recordMergeReplacesOnlyTheOldLeaseRoutes() {
    var r = ServerRecord(serverId: serverId, edPub: serverEdPub, name: nil, routes: [
        Route(kind: .direct, url: "ws://10.0.0.9:1", source: .pairing),
        Route(kind: .tunnel, url: "wss://old.trycloudflare.com", source: .lease),
    ])
    r.merge([Route(kind: .tunnel, url: "wss://new.trycloudflare.com", source: .lease)], replacingSource: .lease)
    #expect(r.routes.map(\.url) == ["wss://new.trycloudflare.com", "ws://10.0.0.9:1"])
    r.merge([Route(kind: .direct, url: "ws://10.0.0.9:1", source: .manual)])
    #expect(r.routes.count == 2 && r.routes.first?.source == .manual)
}

// MARK: - Grants

private let phoneEnc = try! Curve25519.KeyAgreement.PrivateKey(rawRepresentation: B64U.decode(F["phoneEncPriv"]!.string!)!)
private let accountKeys: Set<String> = [F["issuerEdPub"]!.string!, "some-other-device-key"]
private func grant(_ name: String) -> String { F["grants"]![name]!.string! }

@Test func grantOpensAndVerifies() throws {
    let g = try SealedGrant.open(grant("valid"), encryption: phoneEnc, accountKeys: accountKeys, now: T + 1000)
    #expect(g.serverId == serverId && g.edPub == serverEdPub && g.name == "Studio")
    #expect(g.spaceIds == ["space-1"] && g.scopes == ["spaces", "fs", "pty"])
    #expect(g.issuerEdPub == F["issuerEdPub"]!.string! && g.issuerClientId == "desktop-client-1" && g.issuedAt == T)
    #expect(g.lease == F["lease"]!)
    // An older grant without a spaceMap: each server Space id maps to itself.
    #expect(g.spaceMap == ["space-1": "space-1"])
    let m = try SealedGrant.open(grant("mapped"), encryption: phoneEnc, accountKeys: accountKeys, now: T + 1000)
    #expect(m.spaceIds == ["space-1"] && m.spaceMap == ["desk-space-9": "space-1"])
}

// MARK: - Space id mapping

@Test func spaceIdsTranslateBothWays() {
    let map = SpaceMap(["desk-9": "srv-1", "same": "same"])
    // Outgoing: every spaceId / spaceIds member, at any depth; other ids untouched.
    let p: JSON = ["spaceId": "desk-9", "id": "run-1", "request": ["spaceId": "desk-9", "prompt": "hi"],
                   "spaceIds": ["desk-9", "same", "unknown"], "items": [["spaceId": "desk-9"]]]
    let out = map.translate(p, method: "agents.start", .toServer)
    #expect(out["spaceId"] == "srv-1" && out["id"] == "run-1" && out["request"]?["spaceId"] == "srv-1")
    #expect(out["spaceIds"] == ["srv-1", "same", "unknown"] && out["items"]?[0]?["spaceId"] == "srv-1")
    #expect(map.translate(["spaceId": "other", "cols": 80], method: "pty.create", .toServer) == ["spaceId": "other", "cols": 80])
    // spaces.*: the Space's own id (params, a Space result, a list of Spaces) and reorder's order.
    #expect(map.translate(["id": "desk-9"], method: "spaces.get", .toServer) == ["id": "srv-1"])
    #expect(map.translate(["order": ["desk-9", "x"]], method: "spaces.reorder", .toServer) == ["order": ["srv-1", "x"]])
    let list: JSON = [["id": "srv-1", "name": "Proj", "folder": ["id": "f1"]], ["id": "elsewhere", "name": "B"]]
    let back = map.translate(list, method: "spaces.list", .toSynced)
    #expect(back[0]?["id"] == "desk-9" && back[0]?["folder"]?["id"] == "f1" && back[1]?["id"] == "elsewhere")
    // Incoming events and results carry the synced id again.
    #expect(map.translate(["spaceId": "srv-1", "path": "a"], method: "git.changed", .toSynced) == ["spaceId": "desk-9", "path": "a"])
    #expect(map.translate(["id": "srv-1"], method: "git.status", .toSynced) == ["id": "srv-1"])   // not a Space id there
    // Identity maps (desktop Spaces, older grants, QR pairing) change nothing.
    #expect(SpaceMap(["a": "a"]).isIdentity && SpaceMap().translate(p, .toServer) == p)
    // Several synced ids for one server Space translate back deterministically.
    #expect(SpaceMap(["b": "s", "a": "s"]).toSynced == ["s": "a"])
}

@Test func spaceMapIsKeptOnTheRecord() throws {
    var r = ServerRecord(serverId: serverId, edPub: serverEdPub, name: "Studio")
    r.spaceMap = ["desk-9": "srv-1"]
    let again = ServerRecord.decodeAll(try JSONEncoder().encode([r]))
    #expect(again.first?.spaceMap == ["desk-9": "srv-1"])
    // Absent (older records) = empty = identity; a malformed one doesn't drop the record.
    let old = ServerRecord.decodeAll(Data(#"[{"serverId":"\#(serverId)","edPub":"\#(serverEdPub)","spaceMap":[1,2]}]"#.utf8))
    #expect(old.count == 1 && old[0].spaceMap.isEmpty)
}

@Test func grantForgeriesAreRefused() {
    func reason(_ sealed: String, keys: Set<String> = accountKeys, enc: Curve25519.KeyAgreement.PrivateKey = phoneEnc) -> GrantError? {
        do { _ = try SealedGrant.open(sealed, encryption: enc, accountKeys: keys, now: T + 1000); return nil }
        catch { return error as? GrantError }
    }
    // Signed by a key that isn't one of the account's devices.
    #expect(reason(grant("strangerIssuer")) == .unknownIssuer)
    // Claims an account device as issuer but signed by another key.
    #expect(reason(grant("forgedSignature")) == .badSignature)
    // The valid grant, but the issuer isn't (or is no longer) on the account.
    #expect(reason(grant("valid"), keys: ["unrelated"]) == .unknownIssuer)
    // The lease inside isn't signed by the server key.
    #expect(reason(grant("badLease")) == .badLease(.badSignature))
    // The server key doesn't derive the server id.
    #expect(reason(grant("wrongServer")) == .wrongServer)
    // Not sealed to this phone / not a box at all.
    #expect(reason(grant("valid"), enc: .init()) == .cannotOpen)
    #expect(reason("not-base64-!!") == .cannotOpen)
    // A flipped ciphertext bit.
    var raw = B64U.decode(grant("valid"))!
    raw[raw.count - 1] ^= 1
    #expect(reason(B64U.encode(raw)) == .cannotOpen)
}

@Test func grantsDecodeTolerantly() throws {
    let a = try #require(SyncMapper.grant(["id": "g1", "spaceId": "S1", "environmentId": "ms2_x", "deviceId": "d", "state": "active", "sealed": "abc"]))
    #expect(a.sealed == "abc" && a.environmentId == "ms2_x")
    let b = try #require(SyncMapper.grant(["_id": "g2", "spaceId": "S1", "state": "active", "grant": ["sealed": "def"]]))
    #expect(b.sealed == "def")
    // Retired v1 fields are ignored, a null sealed box is none.
    let c = try #require(SyncMapper.grant(["grantId": "g3", "spaceId": "S1", "state": "pending", "sealed": .null,
                                           "pairing": ["url": "melon-pair://x"], "routes": [["kind": "relay", "url": "wss://melon.surf"]]]))
    #expect(c.sealed == nil && c.state == .pending)
    #expect(SyncMapper.grant(["id": "g4", "spaceId": "S1", "state": "weird"]) == nil)
}

// MARK: - Pairing links and addresses

@Test func pairLinksParseLikeNode() throws {
    let k = serverEdPub
    let link = "melon://pair?v=2&s=\(serverId)&k=\(k)&i=BaCc26DeayE&c=soka2Y-ldYqD8q8mRMer_A&n=Interop+Server&u=ws%3A%2F%2F127.0.0.1%3A64643&u=wss%3A%2F%2Fa-b.trycloudflare.com&u=https%3A%2F%2Fignored"
    let l = try PairLink(link)
    #expect(l.serverId == serverId && l.edPub == k && l.name == "Interop Server")
    #expect(l.urls == ["ws://127.0.0.1:64643", "wss://a-b.trycloudflare.com"])
    #expect(l.routes.map(\.kind) == [.direct, .tunnel])
    #expect(l.invite?.id == "BaCc26DeayE" && l.invite?.secret.count == 16)
    // An address-only link (no invitation).
    #expect(try PairLink("melon://pair?v=2&s=\(serverId)&k=\(k)&u=ws%3A%2F%2F10.0.0.2%3A1").invite == nil)
    // Tampered: the id doesn't derive from the key.
    #expect(throws: MelonKitError.self) { try PairLink("melon://pair?v=2&s=\(serverId)&k=\(F["otherEdPub"]!.string!)") }
    // Older links and other schemes.
    #expect(throws: MelonKitError.self) { try PairLink("melon://pair?v=1&s=\(serverId)&k=\(k)") }
    #expect(throws: MelonKitError.self) { try PairLink("melon-pair://192.168.1.4:43117?e=env-1&t=tok&fp=ab") }
    #expect(throws: MelonKitError.self) { try PairLink("melon://pair?v=2&s=\(serverId)&k=\(k)&i=x&c=short") }
    #expect(PairLink.looksLikeLink("  melon://pair?v=2") && !PairLink.looksLikeLink("https://melon.surf"))
}

@Test func updateServerAddressInputs() throws {
    let k = serverEdPub
    #expect(try AddressInput.routes(from: "wss://new-name.trycloudflare.com", serverId: serverId)
        == [Route(kind: .tunnel, url: "wss://new-name.trycloudflare.com", source: .manual)])
    #expect(try AddressInput.routes(from: "https://new-name.trycloudflare.com/v2/connect?x=1", serverId: serverId).first?.url
        == "wss://new-name.trycloudflare.com")
    #expect(try AddressInput.routes(from: "ws://192.168.1.20:43117", serverId: serverId).first?.kind == .direct)
    #expect(try AddressInput.routes(from: "melon://pair?v=2&s=\(serverId)&k=\(k)&u=ws%3A%2F%2F10.0.0.3%3A9", serverId: serverId)
        == [Route(kind: .direct, url: "ws://10.0.0.3:9", source: .manual)])
    let other = MelonSecure.serverId(of: F["otherEdPub"]!.string!)!
    #expect(throws: MelonKitError.self) {
        try AddressInput.routes(from: "melon://pair?v=2&s=\(other)&k=\(F["otherEdPub"]!.string!)&u=ws%3A%2F%2F10.0.0.3%3A9", serverId: serverId)
    }
    #expect(throws: MelonKitError.self) { try AddressInput.routes(from: "ftp://x", serverId: serverId) }
    #expect(throws: MelonKitError.self) { try AddressInput.routes(from: "not a url", serverId: serverId) }
    #expect(Transport.connectURL("wss://x.trycloudflare.com")?.absoluteString == "wss://x.trycloudflare.com/v2/connect")
    #expect(Transport.connectURL("http://10.0.0.2:5/?a=b")?.absoluteString == "ws://10.0.0.2:5/v2/connect")
}

@Test func routesAreTriedDirectFirstThenTunnels() {
    let routes = [Route(kind: .tunnel, url: "wss://t.trycloudflare.com", source: .lease),
                  Route(kind: .direct, url: "ws://10.0.0.2:1", source: .lease),
                  Route(kind: .direct, url: "ws://100.100.1.1:1", source: .pairing)]
    let plan = Transport.schedule(routes, lastGood: "ws://100.100.1.1:1")
    #expect(plan.map(\.route.url) == ["ws://100.100.1.1:1", "ws://10.0.0.2:1", "wss://t.trycloudflare.com"])
    #expect(plan.map(\.delay) == [.zero, .milliseconds(100), .milliseconds(700)])
    // The tunnel was the last good route: it starts at once too.
    #expect(Transport.schedule(routes, lastGood: "wss://t.trycloudflare.com").last?.delay == .zero)
    // Tunnels only.
    #expect(Transport.schedule([routes[0]], lastGood: nil).first?.delay == .zero)
}

// MARK: - Records

@Test func serverRecordsDecodeLenientlyAndMigrateV1() throws {
    let stored = """
    [
      {"serverId": "\(serverId)", "edPub": "\(serverEdPub)", "name": "Studio", "spaceIds": ["S1"], "lastSeq": 12, "epoch": "e1",
       "leaseMark": {"generation": 3, "issuedAt": 1}, "routes": [
         {"kind": "direct", "url": "ws://10.0.0.2:43117", "source": "pairing"},
         {"kind": "carrier-pigeon", "url": "coo://"},
         {"kind": "tunnel", "url": "wss://x.trycloudflare.com", "source": "future-source"},
         42]},
      {"environmentId": "env-legacy", "name": "Old Mac", "fingerprint": "ab", "tlsFingerprint": "cd", "deviceId": "dev1",
       "routes": [{"kind": "lan", "url": "https://192.168.1.4:43117", "tlsFingerprint": "cd"},
                  {"kind": "relay", "url": "wss://melon.surf/v1/connect/dial/env-legacy"}],
       "lastGoodRoute": "https://192.168.1.4:43117", "lastSeq": 40, "epoch": "old"},
      "garbage",
      {"name": "no id at all"},
      {"serverId": "\(serverId)", "edPub": "\(serverEdPub)", "name": "Duplicate"},
      {"serverId": "ms2_aaaa", "edPub": "\(serverEdPub)", "name": "Key doesn't derive the id", "keyChanged": true}
    ]
    """
    let recs = ServerRecord.decodeAll(Data(stored.utf8))
    #expect(recs.map(\.serverId) == [serverId, "env-legacy", "ms2_aaaa"])
    let v2 = recs[0]
    #expect(v2.isPinned && !v2.needsPairing && v2.name == "Studio" && v2.spaceIds == ["S1"] && v2.lastSeq == 12 && v2.epoch == "e1")
    #expect(v2.routes == [Route(kind: .direct, url: "ws://10.0.0.2:43117", source: .pairing),
                          Route(kind: .tunnel, url: "wss://x.trycloudflare.com", source: .pairing)])
    let v1 = recs[1]
    #expect(v1.needsPairing && v1.edPub == nil && v1.name == "Old Mac")
    #expect(v1.lastSeq == nil && v1.epoch == nil)          // v1 resume state means nothing to a v2 server
    #expect(v1.routes == [Route(kind: .direct, url: "wss://192.168.1.4:43117", source: .pairing)])
    #expect(recs[2].needsPairing && recs[2].keyChanged == true)
    // Round trip in the current shape.
    let again = ServerRecord.decodeAll(try JSONEncoder().encode(recs))
    #expect(again == recs)
    #expect(ServerRecord.decodeAll(Data("not json".utf8)).isEmpty)
    #expect(ServerRecord.decodeAll(nil).isEmpty)
}

@MainActor @Test func environmentServiceMigratesStoredRecords() async throws {
    let secure = SecureStore(.memory)
    secure.set(Data("""
    [{"environmentId": "env-legacy", "name": "Old Mac", "fingerprint": "ab", "deviceId": "d", "routes": []},
     {"serverId": "\(serverId)", "edPub": "\(serverEdPub)", "name": "Studio", "routes": [{"kind": "direct", "url": "ws://10.0.0.2:1"}]}]
    """.utf8), for: "environments")
    let hub = EnvironmentHub()
    let service = EnvironmentService(device: .ephemeral(), secure: secure, hub: hub)
    hub.impl = service
    #expect(Set(hub.pairedEnvironmentIds) == ["env-legacy", serverId])
    #expect(hub.environmentStatuses["env-legacy"] == .needsPairing)
    #expect(hub.servers.first { $0.id == "env-legacy" }?.needsPairing == true)
    #expect(hub.servers.first { $0.id == serverId }?.fingerprint == MelonSecure.displayFingerprint(serverEdPub))
    // Rewritten in the v2 shape, nothing lost.
    let stored = ServerRecord.decodeAll(secure.data("environments"))
    #expect(stored.count == 2 && stored.first { $0.serverId == "env-legacy" }?.needsPairing == true)
    // Connecting to a record that needs pairing fails at once, without touching the network.
    await #expect(throws: MelonKitError.self) { _ = try await hub.session(environmentId: "env-legacy") }
}

// MARK: - Device identity

@Test func deviceIdentityKeepsTheV1KeyAndAddsTheRest() throws {
    let secure = SecureStore(.memory)
    let v1 = Curve25519.Signing.PrivateKey()
    secure.set(v1.rawRepresentation, for: "device-key")
    let id = DeviceIdentity.loadOrCreate(secure)
    #expect(id.signing.rawRepresentation == v1.rawRepresentation)
    #expect(B64U.decode(id.deviceId)?.count == 16)
    #expect(secure.data("device-noise-key")?.count == 32 && secure.data("device-enc-key")?.count == 32)
    let again = DeviceIdentity.loadOrCreate(secure)
    #expect(again.publicKey == id.publicKey && again.encPublicKey == id.encPublicKey && again.deviceId == id.deviceId)
    #expect(again.noiseStatic.rawRepresentation == id.noiseStatic.rawRepresentation)
    // Fingerprint words: the first three groups of the display fingerprint (what the approval prompt shows).
    let groups = id.fingerprint.split(separator: "-")
    #expect(groups.count == 8 && id.fingerprintWords == groups.prefix(3).joined(separator: " ").uppercased())
    let s = id.session(name: "Phone")
    #expect(s.edPub == id.publicKey && s.encPub == id.encPublicKey && s.id == id.deviceId && s.platform == "ios")
    #expect(Ed25519.verify(publicKey: id.publicKey, message: "hello", signature: id.sign("hello")))
    #expect(!Ed25519.verify(publicKey: id.publicKey, message: "hellO", signature: id.sign("hello")))
}

// MARK: - Reconnect backoff

@Test func retryBackoffIsBoundedAndJittered() {
    #expect(ConnectionCore.retryDelay(attempt: 0, immediate: true, jitter: 1) == 0.2)
    #expect((0..<8).map { ConnectionCore.retryDelay(attempt: $0, immediate: false, jitter: 1) } == [1, 2, 4, 8, 16, 30, 30, 30])
    #expect(abs(ConnectionCore.retryDelay(attempt: 10_000, immediate: false, jitter: 0.7) - 21) < 1e-9)
    #expect(ConnectionCore.stableLink == .seconds(10))
}
