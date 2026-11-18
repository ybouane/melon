import Foundation
import Synchronization
import Testing
@testable import MelonKit

// MelonKit's v2 remote client against a REAL Melon Server: Tests/Interop/melon-server.mts boots the Core's RemoteRuntime +
// Router + every module in-process (as core/test/remote.test.ts does) on 127.0.0.1. Covers QR pairing with a pre-approved
// invitation, RPC, a server-owned terminal, reconnecting by key alone with event resume, terminal re-attach after a
// dropped link, revocation, pairing that waits for approval (approved and declined), the Melon Cloud sealed-grant flow
// (cloud mocked) with lease discovery, and a different server answering at a known address.
// Needs `node` and core/node_modules (tsx, ws, better-sqlite3); skipped otherwise.

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
private let coreDir = repo.appendingPathComponent("core")
private let script = repo.appendingPathComponent("ios/MelonKit/Tests/Interop/melon-server.mts")
private let available = findNode() != nil && FileManager.default.fileExists(atPath: coreDir.appendingPathComponent("node_modules/tsx").path)

private struct ServerReady: Sendable {
    let port: Int
    let serverId, edPub, spaceId, link: String
    let lease: JSON
}

private final class Lines: Sendable { let v = Mutex<[String]>([]) }

/// The Node server, driven through stdin commands (one `OK <json>` / `ERR <msg>` answer line each).
private final class MelonServer: @unchecked Sendable {
    let process = Process()
    let stdin = Pipe()
    let lines = Lines()
    private(set) var ready: ServerReady!
    private var answered = 0

    static func start() async throws -> MelonServer {
        let s = MelonServer()
        try await s.boot()
        return s
    }

    private func boot() async throws {
        process.executableURL = URL(fileURLWithPath: findNode()!)
        process.arguments = ["--import", "tsx", script.path]
        process.currentDirectoryURL = coreDir
        let out = Pipe()
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        process.standardInput = stdin
        let lines = self.lines
        let partial = Mutex("")
        out.fileHandleForReading.readabilityHandler = { h in
            let chunk = String(decoding: h.availableData, as: UTF8.self)
            let complete: [String] = partial.withLock { p in
                p += chunk
                var parts = p.components(separatedBy: "\n")
                p = parts.removeLast()
                return parts
            }
            lines.v.withLock { $0.append(contentsOf: complete) }
        }
        try process.run()
        let line = try await waitLine(timeout: 30) { $0.hasPrefix("READY ") }
        let j = try JSON.parse(String(line.dropFirst(6)))
        ready = ServerReady(port: j["port"]!.int!, serverId: j["serverId"]!.string!, edPub: j["edPub"]!.string!,
                            spaceId: j["spaceId"]!.string!, link: j["link"]!.string!, lease: j["lease"]!)
    }

    func waitLine(timeout: Double, _ match: (String) -> Bool) async throws -> String {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if let l = lines.v.withLock({ $0.first(where: match) }) { return l }
            try await Task.sleep(for: .milliseconds(30))
        }
        throw MelonKitError.protocolError("server: timed out; output: \(lines.v.withLock { $0 })")
    }

    /// Run one stdin command and return its JSON answer.
    @discardableResult
    func command(_ cmd: String) async throws -> JSON {
        let before = answered
        stdin.fileHandleForWriting.write(Data((cmd + "\n").utf8))
        let end = Date().addingTimeInterval(20)
        while Date() < end {
            let answers = lines.v.withLock { $0.filter { $0.hasPrefix("OK ") || $0.hasPrefix("ERR ") } }
            if answers.count > before {
                answered = before + 1
                let a = answers[before]
                if a.hasPrefix("ERR ") { throw MelonKitError.protocolError("server: \(a)") }
                return try JSON.parse(String(a.dropFirst(3)))
            }
            try await Task.sleep(for: .milliseconds(30))
        }
        throw MelonKitError.protocolError("server: no answer to \(cmd)")
    }

    func stop() {
        try? stdin.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
    }

    deinit { stop() }
}

private final class Collector: Sendable {
    let text = Mutex("")
    let events = Mutex<[TerminalEvent]>([])
    let bus = Mutex<[RemoteEvent]>([])
    func has(_ s: String) -> Bool { text.withLock { $0.contains(s) } }
    var resets: Int { events.withLock { $0.filter { if case .reset = $0 { true } else { false } }.count } }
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

private func collect(_ events: AsyncStream<RemoteEvent>, into c: Collector) -> Task<Void, Never> {
    Task { for await e in events { c.bus.withLock { $0.append(e) } } }
}

@MainActor private func eventually(_ what: String, timeout: Double = 15, _ cond: () async -> Bool) async throws {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if await cond() { return }
        try await Task.sleep(for: .milliseconds(50))
    }
    Issue.record("timed out: \(what)")
    throw MelonKitError.protocolError("timed out: \(what)")
}

@MainActor private func service(_ secure: SecureStore = SecureStore(.memory), device: DeviceIdentity = .ephemeral())
    -> (EnvironmentHub, EnvironmentService) {
    let hub = EnvironmentHub()
    let s = EnvironmentService(device: device, secure: secure, hub: hub)
    hub.impl = s
    return (hub, s)
}

@MainActor
@Suite(.enabled(if: available, "node + core/node_modules required"), .serialized, .timeLimit(.minutes(3)))
struct RemoteEndToEndTests {
    @Test func pairCallTerminalResumeAndRevoke() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let secure = SecureStore(.memory)
        let device = DeviceIdentity.ephemeral()
        let (hub, svc) = service(secure, device: device)

        // 1. Pair with the (pre-approved) invitation from the QR link.
        var progress: [PairingProgress] = []
        let paired = try await hub.pair(url: r.link) { progress.append($0) }
        #expect(paired.id == r.serverId && paired.name == "Interop Server" && paired.fingerprint == MelonSecure.displayFingerprint(r.edPub))
        #expect(progress.first == .connecting && progress.last == .paired(serverName: "Interop Server"))
        #expect(!progress.contains { if case .waitingForApproval = $0 { true } else { false } })
        try await eventually("connected") { hub.environmentStatuses[r.serverId] == .connected(route: .direct) }
        let rec = try #require(svc.record(r.serverId))
        #expect(rec.edPub == r.edPub && rec.routes.first?.url == "ws://127.0.0.1:\(r.port)" && rec.epoch != nil)

        // 2. RPC.
        let session = try await hub.session(environmentId: r.serverId)
        let spaces = try await session.call("spaces.list", [:]).array ?? []
        #expect(spaces.contains { $0["id"]?.string == r.spaceId })
        await #expect(throws: MelonKitError.self) { _ = try await session.call("no.such.method", [:]) }

        // 3. A server-owned terminal.
        let out = Collector()
        let term = try await session.terminal(spaceId: r.spaceId, sid: "phone-e2e", cols: 80, rows: 24, resize: true)
        let reader = collect(term, into: out)
        term.send("echo melon-$((6*7))\r")
        try await eventually("terminal output") { out.has("melon-42") }

        // Sequenced events reach subscribers.
        let bus = Collector()
        let busTask = collect(session.events(), into: bus)
        try await server.command("emit git.changed")
        try await eventually("event") { bus.bus.withLock { $0.contains { $0.name == "git.changed" && $0.payload["n"]?.int == 1 } } }
        let firstSeq = bus.bus.withLock { $0.first { $0.name == "git.changed" }!.seq }
        #expect(firstSeq > 0)
        term.close()
        reader.cancel()
        busTask.cancel()

        // 4. Close (as the app being killed would), miss two events, then reconnect by key alone and resume them.
        let conn = try #require(session as? RemoteConnection)
        await conn.core.close()
        try await eventually("lastSeq persisted") { (ServerRecord.decodeAll(secure.data("environments")).first?.lastSeq ?? 0) >= firstSeq }
        try await server.command("emit git.changed")
        try await server.command("emit git.changed")
        let (hub2, svc2) = service(secure, device: device)
        let conn2 = svc2.connection(for: try #require(svc2.record(r.serverId)))
        let bus2 = Collector()
        let bus2Task = collect(conn2.events(), into: bus2)
        try await conn2.core.ensureConnected()                       // no invitation: the device row admits the key
        try await eventually("resumed events") {
            bus2.bus.withLock { b in [2, 3].allSatisfy { n in b.contains { $0.name == "git.changed" && $0.payload["n"]?.int == n } } }
        }
        #expect(bus2.bus.withLock { $0.allSatisfy { $0.seq > firstSeq || $0.name == "melon.resync" } })
        #expect(!bus2.bus.withLock { $0.contains { $0.payload["n"]?.int == 1 } })   // already seen: not replayed
        bus2Task.cancel()

        // The terminal outlived both connections; a dropped link re-attaches it from scrollback.
        let out2 = Collector()
        let term2 = try await conn2.terminal(spaceId: r.spaceId, sid: "phone-e2e", cols: 80, rows: 24, resize: true)
        #expect(term2.scrollback.contains("melon-42"))
        let reader2 = collect(term2, into: out2)
        await conn2.core.dropLinkForTesting()
        try await eventually("re-attached after the drop") { out2.resets >= 1 }
        #expect(await conn2.core.isConnected)
        term2.send("echo again-$((2+3))\r")
        try await eventually("terminal output after reconnect") { out2.has("again-5") }
        term2.close()
        reader2.cancel()

        // 5. Revoked on the server: the live session closes at once and the key is refused from then on.
        try await server.command("revoke \(device.publicKey)")
        try await eventually("revoked status") { hub2.environmentStatuses[r.serverId] == .revoked }
        await conn2.core.reconnectNow()
        await #expect(throws: MelonKitError.self) { try await conn2.core.ensureConnected() }
        #expect(["revoked", "unknown-device"].contains(await conn2.core.lastDenial ?? ""))
        #expect(hub2.environmentStatuses[r.serverId] == .revoked)
        await conn2.core.close()
    }

    @Test func pairingWaitsForApprovalThenIsApprovedOrDeclined() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!

        // Approved.
        let device = DeviceIdentity.ephemeral()
        let (hub, _) = service(device: device)
        let link = try #require(try await server.command("invite")["link"]?.string)
        let waiting = Mutex<PairingProgress?>(nil)
        let pairing = Task { @MainActor in
            try await hub.pair(url: link) { p in if case .waitingForApproval = p { waiting.withLock { $0 = p } } }
        }
        try await eventually("waiting for approval") { waiting.withLock { $0 } != nil }
        guard case .waitingForApproval(let words, let fp, let exp) = waiting.withLock({ $0 })! else { return }
        #expect(words == device.fingerprintWords && words.split(separator: " ").count == 3)
        #expect(fp == device.fingerprint)
        #expect(exp.map { $0 > Date() } == true)
        #expect(hub.deviceFingerprintWords == words)
        let pending = try #require(try await server.command("pending").array?.first)
        #expect(pending["words"]?.string == words)   // what the approving device shows
        try await server.command("approve \(pending["requestId"]!.string!)")
        let paired = try await pairing.value
        #expect(paired.id == r.serverId)
        let s = try await hub.session(environmentId: r.serverId)
        #expect(try await s.call("spaces.list", [:]).array != nil)

        // Declined.
        let (hub2, _) = service()
        let link2 = try #require(try await server.command("invite")["link"]?.string)
        let declined = Task { @MainActor in try await hub2.pair(url: link2) }
        var req: JSON?
        try await eventually("second request") {
            req = (try? await server.command("pending"))?.array?.first
            return req != nil
        }
        try await server.command("deny \(req!["requestId"]!.string!)")
        do {
            _ = try await declined.value
            Issue.record("a declined pairing succeeded")
        } catch MelonKitError.noAccess(let why) {
            #expect(why.contains("declined"))
        }
        #expect(hub2.servers.isEmpty)

        // The used invitation can't be replayed by another device.
        let (hub3, _) = service()
        await #expect(throws: MelonKitError.self) { try await hub3.pair(url: link) }
    }

    @Test func sealedGrantThroughCloudConnectsByKeyWithLeaseDiscovery() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let device = DeviceIdentity.ephemeral()
        // The synced Space id differs from the Space's id on the server (as for a Space on an SSH host): the grant's
        // spaceMap links them, and the phone must translate every call, result and event.
        let synced = "desk-synced-space"
        let g = try await server.command("grant \(device.publicKey) \(device.encPublicKey) \(device.deviceId) \(synced)")
        let sealed = try #require(g["sealed"]?.string), issuer = try #require(g["issuerEdPub"]?.string)

        let host = "grant-v2.test"
        let shares: JSON = ["shares": [["spaceId": .string(synced), "ownerDeviceId": "dev_mac", "environmentId": .string(r.serverId),
                                        "state": "active", "epoch": 1]],
                            "grants": [["id": "g1", "spaceId": .string(synced), "environmentId": .string(r.serverId),
                                        "deviceId": "dev_phone", "state": "active", "sealed": .string(sealed)]],
                            "purges": [], "pending": []]
        MockCloud.routes.withLock {
            $0[host] = ["GET /v1/sync/pull": ["records": [], "cursor": 0, "more": false], "GET /v1/shares": shares,
                        // The issuer isn't on the account (yet): the grant must be refused.
                        "GET /v1/account": ["account": ["id": "acc"], "devices": [["id": "dev_phone", "publicKey": .string(device.publicKey)]]],
                        "GET /v1/servers/\(r.serverId)/endpoint": ["lease": r.lease, "edPub": .string(r.edPub)]]
        }
        let secure = SecureStore(.memory)
        secure.setCodable(CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: "acc",
                                      email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
        let conf = URLSessionConfiguration.ephemeral
        conf.protocolClasses = [MockCloud.self]
        let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                           configuration: conf)
        let cache = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-grant-\(UUID().uuidString.prefix(6)).json")
        let sync = SyncService(api: api, store: SyncedSpacesStore(), cacheFile: cache)
        let (hub, svc) = service(secure, device: device)
        svc.sync = sync
        svc.cloud = api
        await sync.accountChanged()
        try await sync.refreshShares()

        do {
            _ = try await hub.session(for: synced)
            Issue.record("a grant from a device outside the account was accepted")
        } catch MelonKitError.noAccess(let why) {
            #expect(why.contains("one of your devices"))
        }
        #expect(svc.record(r.serverId) == nil)

        MockCloud.routes.withLock {
            $0[host]!["GET /v1/account"] = ["account": ["id": "acc"], "devices": [["id": "dev_mac", "publicKey": .string(issuer)],
                                                                                 ["id": "dev_phone", "publicKey": .string(device.publicKey)]]]
        }
        let session = try await hub.session(for: synced)
        #expect(session.environmentId == r.serverId)
        #expect(hub.status(for: synced) == .connected(route: .direct))
        let rec = try #require(svc.record(r.serverId))
        #expect(rec.edPub == r.edPub && rec.spaceIds.contains(synced) && rec.leaseMark?.generation == 1)
        #expect(rec.spaceMap == [synced: r.spaceId])
        #expect(rec.routes == [Route(kind: .direct, url: "ws://127.0.0.1:\(r.port)", source: .lease)])
        let spaces = try await session.call("spaces.list", [:]).array ?? []
        #expect(spaces.map { $0["id"]?.string } == [synced])               // restricted to the granted Space, in synced ids
        // Calls and events in synced ids reach the server's Space.
        let space = try await session.call("spaces.get", ["id": .string(synced)])
        #expect(space["id"]?.string == synced)
        let bus = Collector()
        let busTask = collect(session.events(), into: bus)
        try await server.command("emit git.changed")
        try await eventually("mapped event") { bus.bus.withLock { $0.contains { $0.name == "git.changed" && $0.payload["spaceId"]?.string == synced } } }
        busTask.cancel()
        let out = Collector()
        let term = try await session.terminal(spaceId: synced, sid: "phone-mapped", cols: 80, rows: 24, resize: true)
        let reader = collect(term, into: out)
        term.send("echo mapped-$((5*5))\r")
        try await eventually("terminal on the mapped Space") { out.has("mapped-25") }
        term.close()
        reader.cancel()
        let seen = MockCloud.seen.withLock { $0.filter { $0.host == host } }
        #expect(seen.contains { $0.method == "GET" && $0.path == "/v1/servers/\(r.serverId)/endpoint" })
        #expect(!seen.contains { $0.path.hasSuffix("/access") })            // the active grant was enough
        sync.stop(clear: true)
        await (session as? RemoteConnection)?.core.close()
    }

    @Test func aDifferentServerAtAKnownAddressIsRefused() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        // Pinned to another key, pointed at this server's address.
        let otherKey = v2Fixtures["otherEdPub"]!.string!
        let rec = ServerRecord(serverId: MelonSecure.serverId(of: otherKey)!, edPub: otherKey, name: "Other",
                               routes: [Route(kind: .direct, url: "ws://127.0.0.1:\(r.port)", source: .pairing)])
        let core = ConnectionCore(record: rec, identity: DeviceIdentity.ephemeral().session(name: "t"), hub: EventHub(),
                                  onState: { _ in }, onRecord: { _ in })
        do {
            try await core.ensureConnected()
            Issue.record("connected to an impostor")
        } catch MelonKitError.offline(let why) {
            #expect(why.contains("different Melon Server"))
        }
        if case .offline = await core.state {} else { Issue.record("expected offline, got \(await core.state)") }
        #expect(await core.record.keyChanged == nil)                       // never re-pinned, never marked as a key change
        await core.close()
    }
}
