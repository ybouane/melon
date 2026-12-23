#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import Synchronization
import Testing
@testable import MelonKit

// Several routes per server (docs/REMOTE-PROTOCOL.md §7): lease `via` labels, the preference order the phone moves
// along, the Bonjour advertised id, the better-route check's backoff, and the route race's grace for a better route.

/// A lease signed by a fresh key, so its body can carry what a newer server sends (`via`, unknown fields).
private func signedLease(urls: JSON, extra: [String: JSON] = [:]) -> (lease: JSON, edPub: String, now: Double) {
    let key = Curve25519.Signing.PrivateKey()
    let edPub = B64U.encode(key.publicKey.rawRepresentation)
    let now = Date().timeIntervalSince1970 * 1000
    var body: [String: JSON] = ["v": 1, "serverId": .string(MelonSecure.serverId(of: edPub)!), "generation": 7,
                                "issuedAt": .number(now.rounded()), "expiresAt": .number((now + 3_600_000).rounded()), "urls": urls]
    for (k, v) in extra { body[k] = v }
    let sig = try! key.signature(for: Data(EndpointLease.message(.object(body)).utf8))
    body["sig"] = .string(B64U.encode(sig))
    return (.object(body), edPub, now)
}

@Test func leaseCarriesViaAndIgnoresUnknownFields() throws {
    let urls: JSON = [
        ["kind": "tunnel", "url": "wss://quiet-river-1234.trycloudflare.com"],
        ["kind": "direct", "url": "ws://192.168.1.5:43118", "via": "lan", "metric": 3],
        ["kind": "direct", "url": "ws://mac.tailnet-abc.ts.net:43118", "via": "tailnet"],
        ["kind": "direct", "url": "ws://[2a01:e0a::1]:43118", "via": "ipv6"],
        ["kind": "direct", "url": "ws://203.0.113.7:43118", "via": "mapped"],
        ["kind": "direct", "url": "ws://10.0.0.4:43118"],                       // an older server: no via
        ["kind": "direct", "url": "ws://10.0.0.5:43118", "via": "carrier-pigeon"], // a via from the future
    ]
    let (lease, edPub, now) = signedLease(urls: urls, extra: ["hint": ["future": true]])
    let ok = try EndpointLease.check(lease, edPub: edPub, newest: nil, now: now + 1000).get()
    #expect(ok.urls.map(\.via) == [nil, .lan, .tailnet, .ipv6, .mapped, nil, nil])
    let routes = ok.routes
    #expect(routes.map(\.effectiveVia) == [nil, .lan, .tailnet, .ipv6, .mapped, .lan, .lan])
    #expect(routes.map(\.preference) == [20, 10, 12, 14, 16, 10, 10])
    #expect(routes.allSatisfy { $0.source == .lease })
    // `via` is signed like the rest: changing it breaks the signature.
    var tampered = lease
    var list = urls.array!
    list[2] = ["kind": "direct", "url": "ws://mac.tailnet-abc.ts.net:43118", "via": "lan"]
    tampered[set: "urls"] = .array(list)
    #expect(throws: EndpointLease.Rejection.badSignature) { try EndpointLease.check(tampered, edPub: edPub, newest: nil, now: now + 1000).get() }
    // A tunnel never takes a via, even if a server sent one.
    #expect(Route(kind: .tunnel, url: "wss://x.trycloudflare.com", source: .lease, via: .lan).via == nil)
}

@Test func routesDecodeLenientlyWithVia() throws {
    let json = """
    [{"kind":"direct","url":"ws://100.101.1.2:43118","source":"lease","via":"tailnet","extra":1},
     {"kind":"direct","url":"ws://10.0.0.2:43118","source":"a-new-source","via":"wormhole"},
     {"kind":"tunnel","url":"wss://t.trycloudflare.com"}]
    """
    let routes = try JSONDecoder().decode([Route].self, from: Data(json.utf8))
    #expect(routes == [Route(kind: .direct, url: "ws://100.101.1.2:43118", source: .lease, via: .tailnet),
                       Route(kind: .direct, url: "ws://10.0.0.2:43118", source: .pairing),
                       Route(kind: .tunnel, url: "wss://t.trycloudflare.com", source: .pairing)])
    // Stored records keep the via through a round trip.
    let rec = ServerRecord(serverId: "ms2_x", edPub: nil, name: nil, routes: [routes[0]])
    let again = ServerRecord.decodeAll(try JSONEncoder().encode([rec]))
    #expect(again.first?.routes == [routes[0]])
}

@Test func routePreferenceOrdersTheRace() {
    let tunnel = Route(kind: .tunnel, url: "wss://t.trycloudflare.com", source: .lease)
    let mapped = Route(kind: .direct, url: "ws://203.0.113.7:43118", source: .lease, via: .mapped)
    let v6 = Route(kind: .direct, url: "ws://[2a01:e0a::1]:43118", source: .lease, via: .ipv6)
    let tailnet = Route(kind: .direct, url: "ws://mac.tailnet-abc.ts.net:43118", source: .lease, via: .tailnet)
    let lan = Route(kind: .direct, url: "ws://192.168.1.5:43118", source: .lease, via: .lan)
    let bonjour = Route(kind: .direct, url: "ws://192.168.1.6:43118", source: .bonjour, via: .lan)
    #expect([tunnel, mapped, v6, tailnet, lan, bonjour].map(\.preference) == [20, 16, 14, 12, 10, 10])
    let plan = Transport.schedule([tunnel, mapped, v6, tailnet, lan], lastGood: tunnel.url)
    #expect(plan.map(\.route.url) == [lan.url, tailnet.url, v6.url, mapped.url, tunnel.url])
    // The tunnel was the last good route: it starts at once, but the direct ones still start first or together.
    #expect(plan.map(\.delay) == [.zero, .milliseconds(100), .milliseconds(200), .milliseconds(300), .zero])
    // Within one preference, the last good route goes first.
    #expect(Transport.schedule([lan, bonjour], lastGood: bonjour.url).map(\.route.url) == [bonjour.url, lan.url])
    #expect(lan.host == "192.168.1.5:43118" && v6.host == "[2a01:e0a::1]:43118" && tunnel.host == "t.trycloudflare.com")
}

@Test func bonjourSidIsTheFirst16HexOfTheTaggedHash() {
    let serverId = "ms2_abcdefghijklmnopqrstuvwxyz234567"
    let expected = SHA256.hash(data: Data("melon-bonjour/1\n\(serverId)".utf8)).map { String(format: "%02x", $0) }.joined().prefix(16)
    #expect(NearbyServers.sid(serverId: serverId) == String(expected))
    #expect(NearbyServers.sid(serverId: serverId) == "b841ea4fe4325771")
    #expect(NearbyServers.url(host: "192.168.1.9", port: 43118) == "ws://192.168.1.9:43118")
    #expect(NearbyServers.url(host: "2a01:e0a::1", port: 43118) == "ws://[2a01:e0a::1]:43118")
    #expect(NearbyServers.url(host: "fe80::1%en0", port: 43118) == nil)
}

@Test func betterRouteChecksBackOffToFiveMinutes() {
    #expect((0...6).map { ConnectionCore.checkDelay(failures: $0) }
        == [.seconds(30), .seconds(60), .seconds(120), .seconds(240), .seconds(300), .seconds(300), .seconds(300)])
    #expect(ConnectionCore.checkDelay(failures: 1000) == .seconds(300))
}

@Test func routesListTheActiveOneAndNearbyFinds() async {
    let rec = ServerRecord(serverId: "ms2_x", edPub: nil, name: "Studio",
                           routes: [Route(kind: .tunnel, url: "wss://t.trycloudflare.com", source: .lease),
                                    Route(kind: .direct, url: "ws://mac.tailnet-abc.ts.net:1", source: .lease, via: .tailnet)])
    let seen = Mutex<[LinkRoutes]>([])
    let core = ConnectionCore(record: rec, identity: DeviceIdentity.ephemeral().session(name: "t"), hub: EventHub(),
                              onState: { _ in }, onRecord: { _ in }, onRoutes: { r in seen.withLock { $0.append(r) } })
    await core.setNearby([Route(kind: .direct, url: "ws://192.168.1.6:1", source: .bonjour, via: .lan),
                          Route(kind: .direct, url: "ws://mac.tailnet-abc.ts.net:1", source: .bonjour, via: .lan)])
    let r = await core.routes
    #expect(r.active == nil && r.latencyMs == nil)
    // Best first; a nearby find with a stored route's url is that route.
    #expect(r.entries.map(\.route.url) == ["ws://192.168.1.6:1", "ws://mac.tailnet-abc.ts.net:1", "wss://t.trycloudflare.com"])
    #expect(r.entries.allSatisfy { $0.state == .notChecked })
    #expect(seen.withLock { $0.last } == r)
    await core.close()
}

@Test func aRaceWhereNothingAnswersReportsEveryRoute() async throws {
    // Nothing listens on these: both fail fast (the grace never holds up a failure), and the race reports both.
    let a = Route(kind: .direct, url: "ws://127.0.0.1:1", source: .lease, via: .lan)
    let b = Route(kind: .direct, url: "ws://127.0.0.1:2", source: .lease, via: .mapped)
    do {
        _ = try await Transport.race([b, a], lastGood: nil, directTimeout: .seconds(2))
        Issue.record("nothing listens there")
    } catch let f as Transport.RaceFailure {
        #expect(Set(f.errors.map(\.url)) == [a.url, b.url])
    }
}

@Test func probeHelloRefusesWhatIsNotTheServer() async {
    let dead = Route(kind: .direct, url: "ws://127.0.0.1:1", source: .lease)
    await #expect(throws: (any Error).self) { _ = try await Transport.probeHello(dead, serverId: "ms2_x", timeout: .milliseconds(500)) }
}

@Test func manyRoutesFailingAtOnceAgainAndAgainDoNotCrash() async throws {
    // An interface switch (LTE → Wi-Fi) fails every route in the same instant; when the race used a task group this
    // crashed the app in the Swift runtime (a child reporting to a group already torn down). Many routes, no stagger.
    let routes = (1...8).map { Route(kind: .direct, url: "ws://127.0.0.1:\($0)", source: .lease, via: .lan) }
    for _ in 0..<15 {
        async let a: Void = { do { _ = try await Transport.race(routes, lastGood: nil, directTimeout: .seconds(2)) } catch {} }()
        async let b: Void = { do { _ = try await Transport.race(routes, lastGood: nil, directTimeout: .seconds(2)) } catch {} }()
        _ = await (a, b)
    }
}

@Test func aCancelledRaceStopsAndSaysSo() async {
    // A route that never answers (a port that accepts but never upgrades isn't needed: a long stagger is enough).
    let slow = Route(kind: .tunnel, url: "wss://never.invalid", source: .lease)
    let t = Task { try await Transport.race([slow], lastGood: nil, tunnelTimeout: .seconds(30), dnsRetries: [.seconds(30)]) }
    try? await Task.sleep(for: .milliseconds(300))
    t.cancel()
    let clock = ContinuousClock(), t0 = clock.now
    let r = await t.result
    #expect(clock.now - t0 < .seconds(3))
    if case .success = r { Issue.record("a cancelled race opened a socket") }
}

@Test func concurrentlyCollectsEveryValueAndCancels() async {
    let c = Concurrently<Int>()
    for i in 0..<50 { c.add { i } }
    #expect(Set(await c.all()) == Set(0..<50))
    let d = Concurrently<Bool>()
    for _ in 0..<5 { d.add { do { try await Task.sleep(for: .seconds(30)); return false } catch { return true } } }
    d.cancelAll()
    #expect(await d.all() == Array(repeating: true, count: 5))
}
