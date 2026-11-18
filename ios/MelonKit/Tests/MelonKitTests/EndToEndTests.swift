import Foundation
import Synchronization
import Testing
@testable import MelonKit

// Against a REAL Core from this repo (core/dist, `npm run build` in core/ first). Opt in: MELON_E2E=1 swift test
// Covers: pairing over pinned TLS, device-key sessions, RPC, sequenced events, a PTY round trip, a dropped link with
// resumeFromSeq, a Core restart (new epoch → melon.resync, the terminal re-attaches by sid with its scrollback),
// a refused wrong TLS pin, plain-http loopback, and the relay route through a loopback dial server.

private let e2e = ProcessInfo.processInfo.environment["MELON_E2E"] == "1"
private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
private let coreDir = repo.appendingPathComponent("core").path

/// A child process whose stdout lines we wait on.
private final class Lines: Sendable { let v = Mutex<[String]>([]) }

private final class Child: @unchecked Sendable {
    let process: Process
    private let buf = Lines()

    init(_ exe: String, _ args: [String], env: [String: String] = [:]) throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        var e = ProcessInfo.processInfo.environment
        for (k, v) in env { e[k] = v }
        p.environment = e
        let out = Pipe()
        p.standardOutput = out
        p.standardError = out
        process = p
        let buf = self.buf
        out.fileHandleForReading.readabilityHandler = { h in
            let s = String(decoding: h.availableData, as: UTF8.self)
            buf.v.withLock { $0.append(contentsOf: s.split(separator: "\n").map(String.init)) }
        }
        try p.run()
    }

    func waitLine(containing needle: String, timeout: Double = 20) async throws -> String {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if let l = buf.v.withLock({ $0.first { $0.contains(needle) } }) { return l }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw MelonKitError.protocolError("timed out waiting for '\(needle)': \(buf.v.withLock { $0 })")
    }

    var output: [String] { buf.v.withLock { $0 } }

    func stop() {
        guard process.isRunning else { return }
        process.terminate()
        process.waitUntilExit()
    }
}

private struct Core {
    let child: Child
    let home: String
    let port: Int
    let tls: Bool

    static func start(home: String, port: Int = 0, tls: Bool) async throws -> Core {
        guard let node = findNode() else { throw MelonKitError.protocolError("node not found") }
        var args = ["\(coreDir)/dist/cli.js", "serve", "--home", home, "--port", "\(port)"]
        if tls { args.append("--tls") }
        let c = try Child(node, args, env: ["MELON_HOME": home])
        let line = try await c.waitLine(containing: "listening on")
        let p = Int(line.split(separator: ":").last!.split(separator: " ").first!)!
        return Core(child: c, home: home, port: p, tls: tls)
    }

    func pairingURL() throws -> String {
        let out = try run(findNode()!, ["\(coreDir)/dist/cli.js", "pair", "--json", "--home", home])
        return try JSON.parse(out.trimmingCharacters(in: .whitespacesAndNewlines))["url"]!.string!
    }
}

private final class Collector: Sendable {
    let text = Mutex("")
    let events = Mutex<[TerminalEvent]>([])
    let bus = Mutex<[RemoteEvent]>([])

    func has(_ s: String) -> Bool { text.withLock { $0.contains(s) } }
    func resets() -> [String] { events.withLock { $0.compactMap { if case .reset(let s) = $0 { s } else { nil } } } }
}

@MainActor private func eventually(_ what: String, timeout: Double = 15, _ cond: () async -> Bool) async throws {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if await cond() { return }
        try await Task.sleep(for: .milliseconds(100))
    }
    Issue.record("timed out: \(what)")
    throw MelonKitError.protocolError("timed out: \(what)")
}

private func tempDir(_ name: String) -> String {
    let d = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-e2e-\(name)-\(UUID().uuidString.prefix(8))")
    try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
    return d.path
}

private func collect(_ term: TerminalStream, into c: Collector) -> Task<Void, Never> {
    let events = term.terminalEvents()
    return Task {
        for await e in events {
            c.events.withLock { $0.append(e) }
            switch e {
            case .output(let s): c.text.withLock { $0 += s }
            case .reset(let s): c.text.withLock { $0 = s }
            case .exited: return
            }
        }
    }
}

@MainActor @Test(.enabled(if: e2e), .timeLimit(.minutes(3)))
func endToEndAgainstRealCore() async throws {
    let home = tempDir("tls")
    var core = try await Core.start(home: home, tls: true)
    defer { core.child.stop() }

    let hub = EnvironmentHub()
    let service = EnvironmentService(device: DeviceKey(privateKey: .init()), secure: SecureStore(.memory), hub: hub)
    hub.impl = service

    // Pair over pinned TLS with a one-time token.
    let url = try core.pairingURL()
    #expect(url.contains("s=https") && url.contains("tls="))
    try await hub.pair(url: url)
    let envId = try #require(service.pairedEnvironments.first)
    let rec = try #require(service.record(envId))
    #expect(rec.tlsFingerprint?.count == 64 && rec.deviceId.isEmpty == false)
    try await eventually("connected status") { hub.environmentStatuses[envId] == .connected(route: .lan) }

    let session = try await hub.session(environmentId: envId)
    let conn = try #require(session as? RemoteConnection)
    let bus = Collector()
    let busTask = Task { for await e in session.events() { bus.bus.withLock { $0.append(e) } } }
    defer { busTask.cancel() }

    // RPC + events.
    let before = try await session.call("spaces.list", [:])
    #expect(before.array != nil)
    let folder = tempDir("space")
    let space = try await session.call("spaces.create", ["name": "E2E", "folder": ["path": .string(folder)]])
    let spaceId = try #require(space["id"]?.string)
    _ = try await session.call("spaces.update", ["id": .string(spaceId), "patch": ["name": "E2E renamed"]])
    try await eventually("space.updated event") { bus.bus.withLock { $0.contains { $0.name == "space.updated" && $0.seq > 0 } } }
    let listed = try await session.call("spaces.list", [:]).array ?? []
    #expect(listed.contains { $0["id"]?.string == spaceId && $0["name"]?.string == "E2E renamed" })
    do {
        _ = try await session.call("no.such.method", [:])
        Issue.record("unknown method succeeded")
    } catch let e as MelonKitError {
        if case .server = e {} else { Issue.record("unexpected error \(e)") }
    }

    // PTY: create with a stable sid, echo round trip.
    let sid = "e2e-\(UUID().uuidString.prefix(6))"
    let term = try await session.terminal(spaceId: spaceId, sid: sid, cols: 100, rows: 30, resize: true)
    #expect(term.cols == 100 && term.rows == 30 && !term.id.isEmpty)
    let out = Collector()
    let outTask = collect(term, into: out)
    defer { outTask.cancel() }
    term.send("echo melon-$((40+2))\r")
    try await eventually("echo output") { out.has("melon-42") }
    await term.resize(cols: 90, rows: 20)
    #expect(term.cols == 90)

    // A second view attaching by sid without resizing sees the same PTY and its scrollback.
    let viewer = try await session.terminal(spaceId: spaceId, sid: sid, cols: 40, rows: 10, resize: false)
    #expect(viewer.scrollback.contains("melon-42"))
    viewer.close()

    // Dropped link: reconnect, resume events from the last seq, terminal re-attaches (reset, no duplicates).
    let seqBefore = bus.bus.withLock { $0.map(\.seq).max() ?? 0 }
    let firstId = term.id
    await conn.core.dropLinkForTesting()
    try await eventually("reconnected after drop") { await conn.core.isConnected }
    try await eventually("terminal reset after reconnect") { !out.resets().isEmpty }
    #expect(term.id == firstId)
    #expect(out.resets().last?.contains("melon-42") == true)
    #expect(out.text.withLock { $0.components(separatedBy: "melon-42").count - 1 } == out.resets().last!.components(separatedBy: "melon-42").count - 1)
    _ = try await session.call("spaces.update", ["id": .string(spaceId), "patch": ["name": "After drop"]])
    try await eventually("event after resume") { bus.bus.withLock { $0.contains { $0.name == "space.updated" && $0.seq > seqBefore } } }
    #expect(!bus.bus.withLock { $0.contains { $0.name == "melon.resync" } })     // same epoch, no gap
    term.send("echo again-$((1+1))\r")
    try await eventually("echo after reconnect") { out.has("again-2") }

    // The client in use sizes the PTY: another client's resize reaches this one as `pty.resized`, and a refit takes
    // the size back and replays the scrollback at it.
    _ = try await session.call("pty.resize", ["id": .string(term.id), "cols": 120, "rows": 40])
    try await eventually("pty.resized event") {
        bus.bus.withLock { $0.contains { $0.name == "pty.resized" && $0.payload["id"]?.string == term.id && $0.payload["cols"]?.int == 120 } }
    }
    let resetsBefore = out.resets().count
    await term.refit(cols: 50, rows: 20)
    #expect(term.cols == 50 && term.rows == 20)
    try await eventually("refit replays the scrollback") { out.resets().count > resetsBefore }
    #expect(out.resets().last?.contains("melon-42") == true)
    term.send("stty size\r")
    try await eventually("the shell has the refitted size") { out.has("20 50") }

    // Core restart: a new epoch means a gap (melon.resync); the PTY is gone, so the stream re-creates it by sid with
    // the persisted scrollback.
    let port = core.port
    let resetsBeforeRestart = out.resets().count
    core.child.stop()
    try await Task.sleep(for: .milliseconds(800))
    core = try await Core.start(home: home, port: port, tls: true)
    await service.reconnectAll()
    try await eventually("reconnected after restart", timeout: 40) { await conn.core.isConnected }
    try await eventually("melon.resync after restart") { bus.bus.withLock { $0.contains { $0.name == "melon.resync" } } }
    try await eventually("terminal re-created", timeout: 20) { out.resets().count > resetsBeforeRestart }
    #expect(term.id != firstId)
    #expect(out.resets().last?.contains("again-2") == true)
    term.send("echo restarted-$((3*3))\r")
    try await eventually("echo after restart") { out.has("restarted-9") }

    // A wrong TLS pin is refused before any request.
    let wrong = try Endpoint(base: URL(string: "https://127.0.0.1:\(core.port)")!, pin: String(repeating: "a", count: 64),
                             route: Route(kind: .lan, url: "https://127.0.0.1:\(core.port)", tlsFingerprint: nil))
    await #expect(throws: MelonKitError.self) { _ = try await wrong.identity(timeout: 3) }
    wrong.invalidate()

    // Relay route: the Core's TLS tunnelled through a loopback dial server, pinned end to end.
    let relayJS = tempDir("relay") + "/relay.mjs"
    try mockRelay.write(toFile: relayJS, atomically: true, encoding: .utf8)
    let relay = try Child(findNode()!, [relayJS, coreDir, "\(core.port)"])
    defer { relay.stop() }
    let relayPort = Int(try await relay.waitLine(containing: "PORT ").split(separator: " ").last!)!
    var relayed = try #require(service.record(envId))
    relayed.routes = [Route(kind: .relay, url: "ws://127.0.0.1:\(relayPort)/v1/connect/dial/\(envId)", tlsFingerprint: relayed.tlsFingerprint)]
    relayed.lastSeq = nil
    let relayHub = EventHub()
    let relayCore = ConnectionCore(record: relayed, device: service.device, hub: relayHub,
                                   resolver: EndpointResolver(relayHeaders: { _ in ["Authorization": "Bearer relay-token"] }),
                                   onState: { _ in }, onRecord: { _ in })
    let relayConn = RemoteConnection(core: relayCore, hub: relayHub, environmentId: envId)
    let viaRelay = try await relayConn.call("spaces.list", [:]).array ?? []
    #expect(viaRelay.contains { $0["id"]?.string == spaceId })
    #expect(await relayCore.connectedRoute?.kind == .relay)
    let relayTerm = try await relayConn.terminal(spaceId: spaceId, sid: sid, cols: 90, rows: 20, resize: false)
    let relayOut = Collector()
    let relayTask = collect(relayTerm, into: relayOut)
    defer { relayTask.cancel() }
    relayTerm.send("echo relayed-$((5+5))\r")
    try await eventually("echo through relay") { relayOut.has("relayed-10") }
    #expect(relay.output.contains { $0.contains("DIAL") })
    relayTerm.close()
    await relayCore.close()
    term.close()

    // Plain http is fine on loopback.
    let plain = try await Core.start(home: tempDir("http"), tls: false)
    defer { plain.child.stop() }
    let plainURL = try plain.pairingURL()
    #expect(plainURL.contains("s=http"))
    try await hub.pair(url: plainURL)
    let plainEnv = try #require(service.pairedEnvironments.first { $0 != envId })
    _ = try await hub.session(environmentId: plainEnv).call("spaces.list", [:])
}

private let mockRelay = #"""
import { createRequire } from "node:module";
import net from "node:net";
import http from "node:http";
const require = createRequire(process.argv[2] + "/package.json");
const { WebSocketServer } = require("ws");
const corePort = Number(process.argv[3]);
const server = http.createServer((_q, s) => { s.writeHead(404); s.end(); });
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
server.on("upgrade", (req, sock, head) => {
  if (!req.url.startsWith("/v1/connect/dial/") || req.headers.authorization !== "Bearer relay-token") {
    sock.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); sock.destroy(); return;
  }
  console.log("DIAL " + req.url);
  wss.handleUpgrade(req, sock, head, (ws) => {
    const tcp = net.connect(corePort, "127.0.0.1");
    ws.on("message", (d, isBin) => { if (!isBin) { ws.close(1003); tcp.destroy(); return; } tcp.write(d); });
    tcp.on("data", (d) => ws.send(d, { binary: true }));
    tcp.on("close", () => ws.close());
    tcp.on("error", () => ws.close());
    ws.on("close", () => tcp.destroy());
  });
});
server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));
"""#

/// The Melon Cloud grant flow (cloud mocked, Core real): access requested → pending → issued with a pairing bound to
/// this device's key → paired + connected; a second Space then arrives as a `paired` grant and reuses the pairing.
@MainActor @Test(.enabled(if: e2e), .timeLimit(.minutes(2)))
func grantFlowPairsThroughCloud() async throws {
    let home = tempDir("grant")
    let core = try await Core.start(home: home, tls: true)
    defer { core.child.stop() }
    let pair = try JSON.parse(try run(findNode()!, ["\(coreDir)/dist/cli.js", "pair", "--json", "--home", home]).trimmingCharacters(in: .whitespacesAndNewlines))
    let url = try #require(pair["url"]?.string)
    let envId = try #require(pair["environmentId"]?.string)
    let link = try PairingLink(url: url)

    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: "acc",
                                  email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://grant.test")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let shares: JSON = ["shares": [["spaceId": "S1", "ownerDeviceId": "dev_mac", "environmentId": .string(envId), "state": "active", "epoch": 1],
                                   ["spaceId": "S2", "ownerDeviceId": "dev_mac", "environmentId": .string(envId), "state": "active", "epoch": 1]],
                        "grants": [], "purges": [], "pending": []]
    let pending: JSON = ["id": "g1", "spaceId": "S1", "environmentId": .string(envId), "deviceId": "dev_phone", "state": "pending"]
    MockCloud.routes.withLock {
        $0["grant.test"] = ["GET /v1/sync/pull": ["records": [], "cursor": 0, "more": false], "GET /v1/shares": shares, "POST /v1/shares/S1/access": pending]
    }
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store, cacheFile: URL(fileURLWithPath: tempDir("grant-mobile")).appendingPathComponent("c.json"))
    let hub = EnvironmentHub()
    let service = EnvironmentService(device: DeviceKey(privateKey: .init()), secure: SecureStore(.memory), hub: hub)
    service.sync = sync
    service.cloud = api
    hub.impl = service
    await sync.accountChanged()
    try await sync.refreshShares()

    // The owner "issues" the grant two seconds later (the phone polls GET /v1/shares meanwhile).
    let issue = Task {
        try await Task.sleep(for: .seconds(2))
        var g = pending
        g[set: "state"] = "active"
        g[set: "pairing"] = ["url": .string(url), "environmentId": .string(envId), "fingerprint": .string(link.fingerprint),
                             "tlsFingerprint": .string(link.tlsFingerprint ?? ""), "expiresAt": .number(Date().timeIntervalSince1970 * 1000 + 300_000),
                             "routes": .array(link.routes.map { ["kind": .string($0.kind.rawValue), "url": .string($0.url), "tlsFingerprint": .string($0.tlsFingerprint ?? "")] })]
        var s = shares
        s[set: "grants"] = [g]
        MockCloud.routes.withLock { $0["grant.test"]!["GET /v1/shares"] = s }
    }
    let watch = Task { @MainActor in
        var saw = false
        while !Task.isCancelled { if hub.status(for: "S1") == .requestingAccess { saw = true }; if saw { return true }; try? await Task.sleep(for: .milliseconds(50)) }
        return saw
    }
    let session = try await hub.session(for: "S1")
    _ = try await issue.value
    #expect(await watch.value)
    #expect(session.environmentId == envId)
    #expect(hub.status(for: "S1") == .connected(route: .lan))
    _ = try await session.call("spaces.list", [:])

    // S2 is added to the existing pairing's allow-list: no new pairing token, same connection.
    MockCloud.routes.withLock { all in
        var r = all["grant.test"]!
        defer { all["grant.test"] = r }
        var s = r["GET /v1/shares"]!
        var gs = s["grants"]!.array!
        gs.append(["id": "g2", "spaceId": "S2", "environmentId": .string(envId), "deviceId": "dev_phone", "state": "active",
                   "paired": ["deviceId": .string(service.record(envId)!.deviceId), "environmentId": .string(envId)]])
        s[set: "grants"] = .array(gs)
        r["GET /v1/shares"] = s
    }
    try await sync.refreshShares()
    let s2 = try await hub.session(for: "S2")
    #expect(s2 === session)
    #expect(hub.status(for: "S2") == .connected(route: .lan))
    #expect(!MockCloud.seen.withLock { $0 }.contains { $0.host == "grant.test" && $0.path == "/v1/shares/S2/access" })
    sync.stop(clear: true)
}
