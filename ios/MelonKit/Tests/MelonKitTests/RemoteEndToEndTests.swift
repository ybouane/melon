import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import MelonVault
import Synchronization
import Testing
@testable import MelonKit

// MelonKit's v2 remote client against a REAL Melon Server: Tests/Interop/melon-server.mts boots the Core's RemoteRuntime +
// Router + every module in-process (as core/test/remote.test.ts does) on 127.0.0.1. Covers QR pairing with a pre-approved
// invitation, RPC, a server-owned terminal, reconnecting by key alone with event resume, terminal re-attach after a
// dropped link, revocation, pairing that waits for approval (approved and declined), the Melon Cloud sealed-grant flow
// (cloud mocked) with lease discovery, a terminal re-attached by sid when the server no longer knows its id, sealed leases
// from Melon Cloud opened with the account keyring (and refused without it or when tampered with), a server that speaks
// none of the offered protocol versions, and a different server answering at a known address.
// Needs `node` and core/node_modules (tsx, ws; Node 22.13+ for node:sqlite); skipped otherwise.

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
private let coreDir = repo.appendingPathComponent("core")
private let script = repo.appendingPathComponent("ios/MelonKit/Tests/Interop/melon-server.mts")
private let available = findNode() != nil && FileManager.default.fileExists(atPath: coreDir.appendingPathComponent("node_modules/tsx").path)

private struct ServerReady: Sendable {
    let port: Int
    let serverId, edPub, spaceId, link: String
    var path: String = ""
    let lease: JSON
    /// The server's own display name (what its sealed lease carries).
    var name: String = ""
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
                            spaceId: j["spaceId"]!.string!, link: j["link"]!.string!, path: j["path"]?.string ?? "", lease: j["lease"]!,
                            name: j["name"]?.string ?? "")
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
        // After a server restart the terminal's id is unknown there (not_found; older servers said permission_denied),
        // and the phone must still re-attach by its sid instead of ending the terminal.
        let conn = try #require(session as? RemoteConnection)
        do {
            _ = try await conn.call("pty.attach", ["id": "pty-gone-after-restart"])
            Issue.record("attached an unknown terminal")
        } catch MelonKitError.server(let code, _) {
            #expect(code == "not_found" || code == "permission_denied")
        }
        let (again, _) = try await PtyStream.attachOrCreate(conn: conn, spaceId: synced, sid: "phone-mapped", knownId: "pty-gone-after-restart",
                                                             cols: 80, rows: 24, resize: true)
        #expect(again["id"]?.string == term.id)
        term.close()
        reader.cancel()
        let seen = MockCloud.seen.withLock { $0.filter { $0.host == host } }
        #expect(seen.contains { $0.method == "GET" && $0.path == "/v1/servers/\(r.serverId)/endpoint" })
        #expect(!seen.contains { $0.path.hasSuffix("/access") })            // the active grant was enough
        sync.stop(clear: true)
        await (session as? RemoteConnection)?.core.close()
    }

    @Test func sealedLeaseFromCloudOpensOnlyWithTheAccountKeyring() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let device = DeviceIdentity.ephemeral()
        // Paired through the QR link, then every cached address is forgotten: only Melon Cloud's sealed lease can say
        // where the server is now.
        let paired = SecureStore(.memory)
        let (hub, svc) = service(paired, device: device)
        _ = try await hub.pair(url: r.link)
        var rec = try #require(svc.record(r.serverId))
        await svc.connection(for: rec).core.close()
        rec.routes = []
        rec.lease = nil
        rec.leaseMark = nil
        rec.lastGoodRoute = nil

        let accountId = "acc-lease"
        let keyring = Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey())
        let sealed = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        #expect(sealed["urls"] == nil && sealed["box"] != nil)          // what the cloud stores: no address in the clear
        let generation = try #require(sealed["generation"]?.int)
        let base = "ws://127.0.0.1:\(r.port)"

        /// A fresh phone run whose Melon Cloud serves `lease` and whose vault holds `keyring` (if any).
        func run(_ name: String, lease: JSON, keyring: Keyring?) async -> (connected: Bool, record: ServerRecord) {
            let host = "sealed-\(name).test"
            MockCloud.routes.withLock { $0[host] = ["GET /v1/servers/\(r.serverId)/endpoint": ["lease": lease, "edPub": .string(r.edPub)]] }
            let store = SecureStore(.memory)
            store.setCodable([rec], for: EnvironmentService.recordsAccount)
            let tokens = CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: accountId,
                                     email: "a@b.c", deviceId: "dev_phone")
            store.setCodable(tokens, for: "cloud-session")
            if let keyring { store.set(keyring.canonicalData, for: VaultService.keyringAccount(accountId)) }
            let conf = URLSessionConfiguration.ephemeral
            conf.protocolClasses = [MockCloud.self]
            let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: store,
                               configuration: conf)
            let vault = VaultService(api: api, device: device, secure: store, facade: SyncVault())
            vault.accountChanged(tokens)
            let (_, svc) = service(store, device: device)
            svc.cloud = api
            svc.vault = vault
            let conn = svc.connection(for: svc.record(r.serverId)!)
            var connected = true
            do { try await conn.core.ensureConnected() } catch { connected = false }
            let out = await conn.core.record
            await conn.core.close()
            withExtendedLifetime(vault) {}
            return (connected, out)
        }

        // No keyring on this phone (vault not set up yet): the box can't be opened, so there is no address.
        let none = await run("nokey", lease: sealed, keyring: nil)
        #expect(!none.connected && none.record.leaseMark == nil && none.record.routes.isEmpty)
        // Another account's keyring derives another lease key.
        let other = await run("otherkey", lease: sealed, keyring: Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey()))
        #expect(!other.connected && other.record.leaseMark == nil)
        // The cloud adds an address of its own next to the box: the signature covers only the box, so the urls must be
        // exactly what it opens to.
        var tampered = sealed
        tampered[set: "urls"] = [["kind": "direct", "url": "ws://127.0.0.1:9"]]
        let forged = await run("tampered", lease: tampered, keyring: keyring)
        #expect(!forged.connected && forged.record.leaseMark == nil && forged.record.routes.isEmpty)
        // The same urls the box holds (how an opened lease looks) are fine.
        var opened = sealed
        opened[set: "urls"] = [["kind": "direct", "url": .string(base)]]
        #expect(await run("opened", lease: opened, keyring: keyring).connected)
        // The account keyring opens it: the phone finds the server and connects.
        let good = await run("good", lease: sealed, keyring: keyring)
        #expect(good.connected)
        #expect(good.record.leaseMark?.generation == generation)
        #expect(good.record.routes == [Route(kind: .direct, url: base, source: .lease)])
        #expect(good.record.lastGoodRoute == base)
    }

    @Test func aServerThatSpeaksNoOfferedVersionIsReportedAndNotHammered() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let port = try #require(try await server.command("refuser")["port"]?.int)
        let rec = ServerRecord(serverId: r.serverId, edPub: r.edPub, name: "Old",
                               routes: [Route(kind: .direct, url: "ws://127.0.0.1:\(port)", source: .pairing)])
        let core = ConnectionCore(record: rec, identity: DeviceIdentity.ephemeral().session(name: "t"), hub: EventHub(),
                                  onState: { _ in }, onRecord: { _ in })
        do {
            try await core.ensureConnected()
            Issue.record("connected to a server without protocol 2")
        } catch MelonKitError.protocolError(let why) {
            #expect(why.contains("incompatible"))
        }
        if case .offline(let why) = await core.state { #expect(why.contains("incompatible")) } else {
            Issue.record("expected offline, got \(await core.state)")
        }
        // A version mismatch won't fix itself: no retry loop against that server.
        try await Task.sleep(for: .seconds(2.5))
        #expect(try await server.command("refused")["count"]?.int == 1)
        await core.close()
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

    /// On the tunnel, a direct route shows up (Bonjour): the session moves to it make-before-break, and calls, events and a
    /// terminal carry on as after any reconnect. (Here the "tunnel" is the same server under another name.)
    @Test func aBetterRouteThatAnswersTakesOverTheLiveSession() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let secure = SecureStore(.memory)
        let device = DeviceIdentity.ephemeral()
        let (hub, svc) = service(secure, device: device)
        _ = try await hub.pair(url: r.link)
        try await eventually("paired") { hub.environmentStatuses[r.serverId] == .connected(route: .direct) }
        let first = try #require(try await hub.session(environmentId: r.serverId) as? RemoteConnection)
        await first.core.close()

        // The same phone later, knowing only the server's tunnel.
        var rec = try #require(svc.record(r.serverId))
        let tunnel = Route(kind: .tunnel, url: "ws://localhost:\(r.port)", source: .lease)
        rec.routes = [tunnel]
        rec.lastGoodRoute = nil
        secure.setCodable([rec], for: EnvironmentService.recordsAccount)
        let (hub2, svc2) = service(secure, device: device)
        let conn = svc2.connection(for: try #require(svc2.record(r.serverId)))
        try await conn.core.ensureConnected()
        #expect(await conn.core.connectedRoute?.url == tunnel.url)
        try await eventually("tunnel route published") { hub2.linkRoutes[r.serverId]?.active?.url == tunnel.url }
        #expect(hub2.environmentStatuses[r.serverId] == .connected(route: .tunnel))

        let out = Collector()
        let term = try await conn.terminal(spaceId: r.spaceId, sid: "phone-route", cols: 80, rows: 24, resize: true)
        let reader = collect(term, into: out)
        term.send("echo before-$((1+1))\r")
        try await eventually("terminal output") { out.has("before-2") }
        let bus = Collector()
        let busTask = collect(conn.events(), into: bus)
        let generation = await conn.core.generationForTesting

        // Found on the local network: checked at once, and the session moves.
        let direct = Route(kind: .direct, url: "ws://127.0.0.1:\(r.port)", source: .bonjour, via: .lan)
        await conn.core.setNearby([direct])
        try await eventually("moved to the direct route") { await conn.core.connectedRoute?.url == direct.url }
        #expect(await conn.core.generationForTesting == generation + 1)
        try await eventually("direct status") { hub2.environmentStatuses[r.serverId] == .connected(route: .direct) }
        try await eventually("routes published") {
            let l = hub2.linkRoutes[r.serverId]
            return l?.active?.url == direct.url && l?.latencyMs != nil
                && l?.entries.first { $0.route.url == tunnel.url }?.state != .active
        }
        // Calls, events and the terminal carry on.
        let spaces = try await conn.call("spaces.list", [:]).array ?? []
        #expect(spaces.contains { $0["id"]?.string == r.spaceId })
        try await server.command("emit git.changed")
        try await eventually("event after the move") { bus.bus.withLock { $0.contains { $0.name == "git.changed" } } }
        term.send("echo after-$((2+2))\r")
        try await eventually("terminal output after the move") { out.has("after-4") }
        // On the best route already: nothing more to check.
        await conn.core.checkBetterRoutes()
        #expect(await conn.core.generationForTesting == generation + 1)
        term.close()
        reader.cancel()
        busTask.cancel()
        await conn.core.close()
    }
}

// MARK: - Account access (docs/ACCOUNT-ACCESS.md)

/// A phone signed in to the account and holding its keyring, whose Melon Cloud serves `records` (plain: the legacy sync
/// path keeps the test independent of record sealing), no shares or grants, and the server's sealed lease.
@MainActor private func accountPhone(_ name: String, server r: ServerReady, keyring: Keyring, lease: JSON, records: [JSON],
                                     device: DeviceIdentity = .ephemeral(), pinned: ServerRecord? = nil) async
    -> (hub: EnvironmentHub, svc: EnvironmentService, sync: SyncService, vault: VaultService, host: String) {
    let host = "account-\(name)-\(UUID().uuidString.prefix(6).lowercased()).test"
    MockCloud.routes.withLock {
        $0[host] = ["GET /v1/servers/\(r.serverId)/endpoint": ["lease": lease, "edPub": .string(r.edPub)],
                    "GET /v1/servers": ["servers": [["serverId": .string(r.serverId), "edPub": .string(r.edPub), "lease": lease]]],   // no name: it is in the sealed lease
                    "GET /v1/sync/pull": ["records": .array(records), "cursor": 1, "more": false],
                    "GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []],
                    "GET /v1/account": ["account": ["id": .string(keyring.accountId)], "devices": []]]
    }
    let store = SecureStore(.memory)
    let tokens = CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: keyring.accountId,
                             email: "a@b.c", deviceId: "dev_\(name)")
    store.setCodable(tokens, for: "cloud-session")
    store.set(keyring.canonicalData, for: VaultService.keyringAccount(keyring.accountId))
    if let pinned { store.setCodable([pinned], for: EnvironmentService.recordsAccount) }
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: store,
                       configuration: conf)
    let vault = VaultService(api: api, device: device, secure: store, facade: SyncVault())
    vault.accountChanged(tokens)
    let cache = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-account-\(UUID().uuidString.prefix(6)).json")
    let sync = SyncService(api: api, store: SyncedSpacesStore(), cacheFile: cache)
    await sync.accountChanged()
    sync.apply(records, keyring: nil)
    let (hub, svc) = service(store, device: device)
    svc.sync = sync
    svc.cloud = api
    svc.vault = vault
    sync.onAccountAccessChanged = { [weak svc] sid, on in svc?.accountAccessChanged(spaceId: sid, on: on) }
    return (hub, svc, sync, vault, host)
}

/// End to end against the REAL server's account access (core/src/remote/authority.ts). The server side is being built
/// alongside this client: while the Core under test has no account access yet (`accountaccess` → `ERR unsupported`), or
/// no `account.access.*` RPC methods (narrowing), those parts return early and say so on stdout.
@MainActor
@Suite(.enabled(if: available, "node + core/node_modules required"), .serialized, .timeLimit(.minutes(3)))
struct AccountAccessEndToEndTests {
    @Test func anAccountDeviceOpensTheSpaceWithoutAGrantAndTurningItOffNarrowsTheServer() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let keyring = Keyring.new(accountId: "acc-access", recoveryKey: Vault.newRecoveryKey())
        let accessPub = try #require(Vault.accountAccessKey(keyring, serverId: r.serverId)).publicKey.rawRepresentation
        do {
            try await server.command("accountaccess \(keyring.epoch) \(MelonSecure.b64u(accessPub)) \(r.spaceId)")
        } catch MelonKitError.protocolError(let why) where why.contains("unsupported") {
            print("PENDING (server): this Core has no account access yet (docs/ACCOUNT-ACCESS.md §3)")
            return
        }
        let lease = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        // The Space lives on an SSH host: its synced id differs from its id on the server, given by the record.
        let synced = "desk-account-space"
        let space: JSON = ["collection": "spaces", "id": .string(synced), "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1,
                           "data": ["name": "Devbox", "order": 0, "ownerDeviceId": "dev_mac", "environment": ["kind": "ssh"],
                                    "environmentId": .string(r.serverId), "serverSpaceId": .string(r.spaceId)]]

        // 1. A phone that never reached this server: Melon Cloud's sealed lease pins it, the account proof admits it.
        let device = DeviceIdentity.ephemeral()
        let a = await accountPhone("a", server: r, keyring: keyring, lease: lease, records: [space], device: device)
        #expect(a.sync.accountAccess(for: synced))                          // default on for a Space on an SSH host
        let session = try await a.hub.session(for: synced)
        #expect(a.hub.status(for: synced) == .connected(route: .direct))
        let rec = try #require(a.svc.record(r.serverId))
        #expect(rec.edPub == r.edPub && rec.accountAdmitted == true && rec.spaceMap == [synced: r.spaceId])
        // Named from the sealed lease (Melon Cloud lists no name): the server's own name, opened with the keyring.
        #expect(!r.name.isEmpty && rec.name == r.name)
        a.svc.applyServerList([["serverId": .string(r.serverId), "edPub": .string(r.edPub), "lease": lease]])
        #expect(a.hub.serverNames[r.serverId] == SpacePlace.displayName(r.name))
        let spaces = try await session.call("spaces.list", [:]).array ?? []
        #expect(spaces.map { $0["id"]?.string } == [synced])
        let row = try await server.command("device \(device.publicKey)")["device"]
        #expect(row?["basis"]?.string == "account")
        #expect(row?["spaces"]?.array?.compactMap(\.string) == [r.spaceId])
        let seen = MockCloud.seen.withLock { $0.filter { $0.host == a.host } }
        #expect(!seen.contains { $0.path.hasSuffix("/access") })            // no grant was asked for

        // 2. A phone that knows the server (pinned, e.g. from before) but has no row there: refused as unknown, it
        //    proves account access on the next handshake and is admitted.
        let device2 = DeviceIdentity.ephemeral()
        let known = ServerRecord(serverId: r.serverId, edPub: r.edPub, name: "Interop Server",
                                 routes: [Route(kind: .direct, url: "ws://127.0.0.1:\(r.port)", source: .pairing)])
        let b = await accountPhone("b", server: r, keyring: keyring, lease: lease, records: [space], device: device2, pinned: known)
        let session2 = try await b.hub.session(for: synced)
        #expect(try await session2.call("spaces.list", [:]).array?.count == 1)
        #expect(b.svc.record(r.serverId)?.accountAdmitted == true)
        #expect(try await server.command("device \(device2.publicKey)")["device"]?["basis"]?.string == "account")

        // 3. Without the account's keyring (another account), the proof fails and there is no grant to fall back on.
        let stranger = Keyring.new(accountId: "acc-access", recoveryKey: Vault.newRecoveryKey())
        let strangerLease = try #require(try await server.command("sealedlease \(stranger.discoveryKey)")["lease"])
        let c = await accountPhone("c", server: r, keyring: stranger, lease: strangerLease, records: [space])
        await #expect(throws: MelonKitError.self) { _ = try await c.hub.session(for: synced) }

        // 4. Turning "Available on all my devices" off on phone A writes the record and narrows the server: the account
        //    devices let in for that Space are signed out.
        guard try await server.command("has account.access.remove")["has"]?.bool == true else {
            print("PENDING (server): this Core has no account.access.* RPC methods yet (docs/ACCOUNT-ACCESS.md §3–4)")
            for p in [a, b, c] { p.sync.stop(clear: true) }
            return
        }
        a.sync.setAccountAccess(spaceId: synced, on: false)
        #expect(a.sync.accountAccess(for: synced) == false)
        #expect(a.sync.cache.outbox["spaces/\(synced)"]?.data?["access"]?["account"]?.bool == false)
        try await eventually("account access narrowed on the server") {
            (try? await server.command("accountaccessget"))?["access"]?["spaces"]?.array?.isEmpty ?? true
        }
        try await eventually("phone B signed out") { b.hub.status(for: synced) == .revoked }
        #expect(try await server.command("device \(device2.publicKey)")["device"] == .null)
        _ = await a.svc.flushNarrowing(r.serverId)
        #expect(a.svc.pendingNarrowings.isEmpty)
        for p in [a, b, c] { p.sync.stop(clear: true) }
        withExtendedLifetime([a.vault, b.vault, c.vault]) {}
    }
}

/// A Space owns its server (docs/REMOTE-PROTOCOL.md §7.1): its encrypted record names the server (`environmentId`), the
/// Space's id there (`serverSpaceId`) and the server's name (`serverName`). A phone holding only the account keyring
/// resolves Space → server id → Melon Cloud's sealed lease → the server's address → the account proof: no grant, no
/// computer. Several Spaces may share one server (and one folder) and stay distinct.
@MainActor
@Suite(.enabled(if: available, "node + core/node_modules required"), .serialized, .timeLimit(.minutes(3)))
struct SpaceServerEndToEndTests {
    private func record(_ id: String, server r: ServerReady, serverSpaceId: String, name: String = "Space", extra: [String: JSON] = [:]) -> JSON {
        var data: [String: JSON] = ["name": .string(name), "order": 0, "ownerDeviceId": "dev_mac", "environmentId": .string(r.serverId),
                                    "serverSpaceId": .string(serverSpaceId), "serverName": "webyze-old", "access": ["account": true]]
        for (k, v) in extra { data[k] = v }
        return ["collection": "spaces", "id": .string(id), "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1, "data": .object(data)]
    }

    @Test func aPhoneWithOnlyTheKeyringOpensTheSpaceItsRecordNames() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let keyring = Keyring.new(accountId: "acc-owns", recoveryKey: Vault.newRecoveryKey())
        let accessPub = try #require(Vault.accountAccessKey(keyring, serverId: r.serverId)).publicKey.rawRepresentation
        try await server.command("accountaccess \(keyring.epoch) \(MelonSecure.b64u(accessPub)) \(r.spaceId)")
        let lease = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        // Just the Space's server link: no environment kind, no SSH host, nothing about its owner computer.
        let synced = "desk-owned-space"
        let device = DeviceIdentity.ephemeral()
        let p = await accountPhone("owns", server: r, keyring: keyring, lease: lease, records: [record(synced, server: r, serverSpaceId: r.spaceId, name: "Old S1")], device: device)
        let s = try #require(SyncMapper.build(records: p.sync.cache.records.compactMapValues(\.data), shares: [:]).spaces.first)
        #expect(s.onRemoteServer && s.serverId == r.serverId)
        // Named after its server, from its own record (no cloud lookup), never after the computer that owns it.
        #expect(SpacePlace.of(s, ownerName: "Yassine's MacBook Air (2)", serverName: nil).title == "On webyze-old")

        let session = try await p.hub.session(for: synced)
        #expect(p.hub.status(for: synced) == .connected(route: .direct))
        #expect(try await session.call("spaces.list", [:]).array?.map { $0["id"]?.string } == [synced])
        #expect(try await server.command("device \(device.publicKey)")["device"]?["basis"]?.string == "account")
        let seen = MockCloud.seen.withLock { $0.filter { $0.host == p.host } }
        #expect(!seen.contains { $0.path.hasSuffix("/access") }, "no grant was asked for")
        p.sync.stop(clear: true)
        withExtendedLifetime(p.vault) {}
    }

    @Test func aSpaceWhoseRecordHasNoServerWaitsForItWithoutAskingAnyone() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let keyring = Keyring.new(accountId: "acc-wait", recoveryKey: Vault.newRecoveryKey())
        let lease = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        let bare: JSON = ["collection": "spaces", "id": "desk-bare", "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1,
                          "data": ["name": "Old S1", "order": 0, "ownerDeviceId": "dev_mac", "environment": ["kind": "ssh"], "ssh": "s-1.example-OLD"]]
        let p = await accountPhone("wait", server: r, keyring: keyring, lease: lease, records: [bare])
        #expect(p.hub.status(for: "desk-bare") == .waitingForServer)
        await #expect(throws: MelonKitError.self) { _ = try await p.hub.session(for: "desk-bare") }
        #expect(p.hub.status(for: "desk-bare") == .waitingForServer)
        let seen = MockCloud.seen.withLock { $0.filter { $0.host == p.host } }
        #expect(!seen.contains { $0.path.hasSuffix("/access") }, "no grant, no computer asked")
        let s = try #require(SyncMapper.build(records: p.sync.cache.records.compactMapValues(\.data), shares: [:]).spaces.first)
        #expect(SpacePlace.of(s, ownerName: "Yassine's MacBook Air (2)", serverName: nil).title == "On s-1.example-OLD")
        p.sync.stop(clear: true)
        withExtendedLifetime(p.vault) {}
    }

    @Test func twoSpacesOnOneServerInOneFolderStayDistinct() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let second = try #require(try await server.command("space Second")["space"]?["id"]?.string)   // the same folder
        #expect(second != r.spaceId)
        let keyring = Keyring.new(accountId: "acc-two", recoveryKey: Vault.newRecoveryKey())
        let accessPub = try #require(Vault.accountAccessKey(keyring, serverId: r.serverId)).publicKey.rawRepresentation
        try await server.command("accountaccess \(keyring.epoch) \(MelonSecure.b64u(accessPub)) \(r.spaceId),\(second)")
        let lease = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        let (a, b) = ("desk-space-a", "desk-space-b")
        let p = await accountPhone("two", server: r, keyring: keyring, lease: lease,
                                   records: [record(a, server: r, serverSpaceId: r.spaceId, name: "A"), record(b, server: r, serverSpaceId: second, name: "B")])
        let sa = try await p.hub.session(for: a)
        let sb = try await p.hub.session(for: b)
        #expect((sa as AnyObject) === (sb as AnyObject), "one connection to the server, shared by its Spaces")
        let ids = Set((try await sa.call("spaces.list", [:]).array ?? []).compactMap { $0["id"]?.string })
        #expect(ids == [a, b])
        // A terminal in each, each listed under its own Space only.
        let ta = try await sa.terminal(spaceId: a, sid: "two-a", cols: 80, rows: 24, resize: true)
        let tb = try await sb.terminal(spaceId: b, sid: "two-b", cols: 80, rows: 24, resize: true)
        let listA = (try await sa.call("pty.list", ["spaceId": .string(a)]).array ?? []).compactMap { $0["sid"]?.string ?? $0["id"]?.string }
        let listB = (try await sb.call("pty.list", ["spaceId": .string(b)]).array ?? []).compactMap { $0["sid"]?.string ?? $0["id"]?.string }
        #expect(listA.count == 1 && listB.count == 1 && listA != listB)
        _ = (ta, tb)
        // Turning B's "Available on all my devices" off takes only B out; A keeps working.
        p.sync.setAccountAccess(spaceId: b, on: false)
        try await eventually("B out of account access") {
            (try? await server.command("accountaccessget"))?["access"]?["spaces"]?.array?.compactMap(\.string) == [r.spaceId]
        }
        try await eventually("A still open") { (try? await p.hub.session(for: a).call("spaces.list", [:]).array?.count) == 1 }
        p.sync.stop(clear: true)
        withExtendedLifetime(p.vault) {}
    }

    @Test func aRecordGetsWhatItLacksOfItsServerAndIsNeverOverwritten() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let keyring = Keyring.new(accountId: "acc-fill", recoveryKey: Vault.newRecoveryKey())
        let lease = try #require(try await server.command("sealedlease \(keyring.discoveryKey)")["lease"])
        let theirs = "ms2_" + String(repeating: "b", count: 32)
        let lacking: JSON = ["collection": "spaces", "id": "desk-lacking", "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1,
                             "data": ["name": "L", "order": 0, "environment": ["kind": "ssh"], "ssh": "h"]]
        let linked = record("desk-linked", server: r, serverSpaceId: "srv-x", extra: ["environmentId": .string(theirs)])
        let p = await accountPhone("fill", server: r, keyring: keyring, lease: lease, records: [lacking, linked])
        // A device that knows the Space's server (a signed grant, its pinned connection) fills in what's missing…
        p.sync.fillServer(spaceId: "desk-lacking", serverId: r.serverId, serverSpaceId: "srv-1", serverName: "devbox")
        let l = p.sync.cache.records["spaces/desk-lacking"]?.data
        #expect(l?["environmentId"]?.string == r.serverId && l?["serverSpaceId"]?.string == "srv-1" && l?["serverName"]?.string == "devbox")
        #expect(l?["ssh"]?.string == "h", "the rest of the record stays")
        // …and never rewrites a Space's server: a different one is reported, the record kept.
        p.sync.fillServer(spaceId: "desk-linked", serverId: r.serverId, serverSpaceId: "srv-1", serverName: "devbox")
        let k = p.sync.cache.records["spaces/desk-linked"]?.data
        #expect(k?["environmentId"]?.string == theirs && k?["serverSpaceId"]?.string == "srv-x" && k?["serverName"]?.string == "webyze-old")
        p.sync.stop(clear: true)
        withExtendedLifetime(p.vault) {}
    }
}

/// Which servers stay connected and which are remembered: only servers of listed Spaces keep a connection; signing out
/// forgets the servers reached through the account and keeps the ones paired by code.
// In the end-to-end suite (serialized), so its server never runs beside another test's.
extension RemoteEndToEndTests {
    @Test func aPairedServerClosesWhenNoListedSpaceNeedsItAndSurvivesSigningOut() async throws {
        let server = try await MelonServer.start()
        defer { server.stop() }
        let r = server.ready!
        let (hub, svc) = service()
        svc.freshConnectionGrace = .zero
        _ = try await hub.pair(url: r.link) { _ in }
        try await eventually("connected") { hub.environmentStatuses[r.serverId] == .connected(route: .direct) }
        #expect(svc.record(r.serverId)?.knownThrough == .paired)
        #expect(hub.servers.first { $0.id == r.serverId }?.pairedHere == true)

        // A listed Space on another server: this one has nothing to do, so its connection closes; the pairing stays.
        hub.retain(spaceIds: ["somewhere-else"])
        try await eventually("closed") { hub.environmentStatuses[r.serverId] == nil && hub.linkRoutes[r.serverId] == nil }
        #expect(svc.record(r.serverId) != nil)

        // Used again: it reconnects.
        _ = try await hub.session(environmentId: r.serverId)
        try await eventually("reconnected") { hub.environmentStatuses[r.serverId] == .connected(route: .direct) }

        // Signing out keeps a server paired by code (idle).
        await svc.signedOut()
        #expect(svc.record(r.serverId) != nil)
        try await eventually("idle after sign-out") { hub.environmentStatuses[r.serverId] == nil }
    }
}

@Test func serverOriginIsKeptAndInferredForOlderRecords() throws {
    var account = ServerRecord(serverId: "ms2_a", edPub: nil, name: "A", routes: [Route(kind: .tunnel, url: "wss://a.example", source: .lease)])
    #expect(account.knownThrough == .share)             // an older record from a grant
    account.accountAdmitted = true
    #expect(account.knownThrough == .account)            // an older record from account access
    var paired = ServerRecord(serverId: "ms2_b", edPub: nil, name: "B", routes: [Route(kind: .direct, url: "ws://10.0.0.2:1", source: .pairing)])
    #expect(paired.knownThrough == .paired)              // a pairing code's address
    paired.knownThrough(.account)
    #expect(paired.knownThrough == .paired)              // pairing by code isn't undone by the account
    account.knownThrough(.paired)
    #expect(account.knownThrough == .paired)             // pairing by code wins
    let data = try JSONEncoder().encode([account, paired])
    let back = ServerRecord.decodeAll(data)
    #expect(back.map(\.knownThrough) == [.paired, .paired])
}
