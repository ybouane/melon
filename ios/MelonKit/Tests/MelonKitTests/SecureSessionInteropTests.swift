#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Synchronization
import struct MelonVault.Keyring
import enum MelonVault.Vault
import Testing
@testable import MelonKit

// End to end against the REAL Node server handshake (core/src/secure/session.ts `serverHandshake`), driven by
// Tests/Interop/secure-server.ts. Needs `node` on PATH and core/node_modules (tsx, ws); skipped otherwise.

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
private let coreDir = repo.appendingPathComponent("core")
private let script = repo.appendingPathComponent("ios/MelonKit/Tests/Interop/secure-server.ts")

private let nodePath: String? = {
    let path = ProcessInfo.processInfo.environment["PATH"] ?? ""
    for dir in path.split(separator: ":") {
        let p = "\(dir)/node"
        if FileManager.default.isExecutableFile(atPath: p) { return p }
    }
    return nil
}()

private let interopAvailable = nodePath != nil
    && FileManager.default.fileExists(atPath: coreDir.appendingPathComponent("node_modules/tsx").path)
    && FileManager.default.fileExists(atPath: coreDir.appendingPathComponent("node_modules/ws").path)

/// The default interop server's identity key (seed 0x40…), printed by secure-server.ts.
private let defaultServerEdPub = "JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0"

private struct Ready: Decodable { let port: Int; let serverId, edPub, hpkePub, hpkePriv: String }

private final class OutputBuffer: Sendable { let text = Mutex("") }

private final class InteropServer: @unchecked Sendable {
    let process = Process()
    let stdin = Pipe()
    let out = OutputBuffer()
    let ready: Ready

    init(env: [String: String] = [:]) async throws {
        process.executableURL = URL(fileURLWithPath: nodePath!)
        process.arguments = ["--import", "tsx", script.path]
        process.currentDirectoryURL = coreDir
        var e = ProcessInfo.processInfo.environment
        for (k, v) in env { e[k] = v }
        process.environment = e
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        process.standardInput = stdin // the server exits when this closes (test process gone)
        let out = self.out
        pipe.fileHandleForReading.readabilityHandler = { h in
            let s = String(decoding: h.availableData, as: UTF8.self)
            out.text.withLock { $0 += s }
        }
        try process.run()
        let end = Date().addingTimeInterval(20)
        var found: Ready?
        while found == nil, Date() < end {
            if let line = out.text.withLock({ $0 }).split(separator: "\n").first(where: { $0.hasPrefix("READY ") }) {
                found = try JSONDecoder().decode(Ready.self, from: Data(line.dropFirst(6).utf8))
            } else {
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        guard let found else { throw SecureSessionError.protocolError("interop server didn't start: \(out.text.withLock { $0 })") }
        ready = found
    }

    deinit { stop() }

    func stop() {
        try? stdin.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
    }

    /// The client closed the socket on failure (the server saw the close at once, instead of waiting out its timeout).
    func expectClosedDuringHandshake() async throws {
        for _ in 0..<60 {
            if out.text.withLock({ $0.contains("handshake failed: connection closed during handshake") }) { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        Issue.record("the server never saw the socket close: \(out.text.withLock { $0 })")
    }

    func socket() -> URLSessionWebSocketTask {
        let url = URL(string: "ws://127.0.0.1:\(ready.port)\(MelonSecure.wsPath)")!
        return URLSession(configuration: .ephemeral).webSocketTask(with: url, protocols: [MelonSecure.wsSubprotocol])
    }
}

private func device() -> SecureIdentity { .generateDevice(name: "Interop iPhone", platform: "ios") }

/// The next frame (the suite's time limit bounds a hang).
private func next(_ it: inout AsyncStream<Frame>.Iterator) async throws -> Frame {
    guard let f = await it.next() else { throw SecureSessionError.closed(code: 0, reason: "stream ended") }
    return f
}

private func rpc(_ ch: SecureChannel, _ it: inout AsyncStream<Frame>.Iterator, _ req: JSON) async throws -> JSON {
    await ch.send(type: .rpc, json: req)
    let f = try await next(&it)
    #expect(f.type == .rpc)
    return try JSON.parse(f.body)
}

private func expectError(_ want: SecureSessionError, _ body: () async throws -> Void) async {
    do {
        try await body()
        Issue.record("expected \(want), got success")
    } catch let e as SecureSessionError {
        #expect(e == want)
    } catch {
        Issue.record("expected \(want), got \(error)")
    }
}

@Suite(.enabled(if: interopAvailable, "node + core/node_modules (tsx, ws) required"), .timeLimit(.minutes(2)))
struct SecureSessionInteropTests {
    @Test func handshakeFragmentedEchoRekeyPingAndHPKE() async throws {
        let server = try await InteropServer(env: ["MELON_INTEROP_REKEY": "4"])
        defer { server.stop() }
        #expect(server.ready.edPub == defaultServerEdPub)
        #expect(MelonSecure.serverId(of: server.ready.edPub) == server.ready.serverId)
        let me = device()
        var opts = SecureChannel.Options()
        opts.rekeyMessages = 3
        opts.pingInterval = .milliseconds(200)
        let s = try await MelonSecure.clientHandshake(task: server.socket(), identity: me, serverId: server.ready.serverId,
                                                      pinnedEdPub: server.ready.edPub, app: "melonkit-test/1", options: opts)
        #expect(s.status == .welcome)
        #expect(s.approval == nil)
        #expect(s.statusMessage["deviceId"]?.string == me.id)
        #expect(s.statusMessage["encPub"]?.string == me.encPub)
        #expect(s.serverHello.serverId == server.ready.serverId)
        #expect(s.serverHello.app == "interop/1")
        #expect(s.serverHello.name == "interop")
        #expect(s.serverHello.features == ["interop"])
        let ch = s.channel
        var it = ch.frames.makeAsyncIterator()

        // 200 KB, fragmented into 4 Noise messages each way, echoed byte for byte.
        var big = Data(count: 200 * 1024)
        big = Data((0..<big.count).map { _ in UInt8.random(in: .min ... .max) })
        await ch.send(type: .rpc, channel: 7, body: big)
        let echoed = try await next(&it)
        #expect(echoed.type == .rpc && echoed.channel == 7)
        #expect(echoed.body == big)

        // Many small messages across several rekeys in both directions.
        for i in 0..<25 {
            let r = try await rpc(ch, &it, ["id": .number(Double(i)), "method": "echo", "params": ["i": .number(Double(i))]])
            #expect(r["id"]?.int == i)
            #expect(r["params"]?["i"]?.int == i)
        }
        #expect(await ch.rekeysSent >= 8)
        #expect(await ch.rekeysReceived >= 5)

        // HPKE both ways: Swift seals → Node opens; Node seals → Swift opens.
        let recipient = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: MelonSecure.fromB64u(server.ready.hpkePub)!)
        let box = try MelonHPKE.seal(recipient: recipient, info: MelonHPKE.grantInfo, plaintext: Data("grant from swift ✓".utf8))
        let opened = try await rpc(ch, &it, ["id": 100, "method": "hpke.open", "params": ["box": .string(MelonSecure.b64u(box))]])
        #expect(opened["result"]?["plaintext"]?.string == "grant from swift ✓")
        let sealed = try await rpc(ch, &it, ["id": 101, "method": "hpke.seal", "params": ["plaintext": "grant from node"]])
        let sk = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: MelonSecure.fromB64u(server.ready.hpkePriv)!)
        let nodeBox = try #require(sealed["result"]?["box"]?.string.flatMap(MelonSecure.fromB64u))
        #expect(try MelonHPKE.open(recipient: sk, info: MelonHPKE.grantInfo, sealed: nodeBox) == Data("grant from node".utf8))

        // Heartbeat: the 200 ms pings were answered.
        try await Task.sleep(for: .milliseconds(700))
        #expect(await ch.pongsReceived >= 1)

        await ch.close()
        #expect(await ch.isOpen == false)
        #expect(await it.next() == nil)
    }

    @Test func wrongServerIdIsRefused() async throws {
        let server = try await InteropServer()
        defer { server.stop() }
        let other = MelonSecure.serverId(of: MelonSecure.b64u(Curve25519.Signing.PrivateKey().publicKey.rawRepresentation))!
        let task = server.socket()
        await expectError(.wrongServer("the server did not prove it is \(other)")) {
            _ = try await MelonSecure.clientHandshake(task: task, identity: device(), serverId: other, app: "t")
        }
        try await server.expectClosedDuringHandshake()
    }

    @Test func pinnedKeyMismatchIsAKeyChange() async throws {
        let server = try await InteropServer(env: ["MELON_INTEROP_KEY": "alt"])
        defer { server.stop() }
        #expect(server.ready.edPub != defaultServerEdPub)
        // The client means this server ID (e.g. from a lease) but has the old key pinned.
        let task = server.socket()
        await expectError(.keyChanged(presented: server.ready.edPub)) {
            _ = try await MelonSecure.clientHandshake(task: task, identity: device(), serverId: server.ready.serverId,
                                                      pinnedEdPub: defaultServerEdPub, app: "t")
        }
        try await server.expectClosedDuringHandshake()
    }

    @Test func deniedIsReported() async throws {
        let server = try await InteropServer(env: ["MELON_INTEROP_MODE": "denied"])
        defer { server.stop() }
        await expectError(.denied(reason: "unknown-device")) {
            _ = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: server.ready.serverId,
                                                      pinnedEdPub: server.ready.edPub, app: "t")
        }
    }

    @Test func invitationPendingThenWelcomeAndBadProofDenied() async throws {
        let server = try await InteropServer()
        defer { server.stop() }
        let secret = Data((0..<16).map { UInt8($0) })
        let s = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: server.ready.serverId,
                                                      app: "t", invite: SecureInvite(id: "inv1", secret: secret))
        #expect(s.status == .pending)
        let welcome = try await #require(s.approval).value
        #expect(welcome["t"]?.string == "welcome")
        var it = s.channel.frames.makeAsyncIterator()
        let r = try await rpc(s.channel, &it, ["id": 1, "method": "echo"])
        #expect(r["id"]?.int == 1)
        await s.channel.close()

        await expectError(.denied(reason: "invite-invalid")) {
            _ = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: server.ready.serverId,
                                                      app: "t", invite: SecureInvite(id: "inv1", secret: Data(count: 16)))
        }
    }

    /// Account access (docs/ACCOUNT-ACCESS.md §3): the ClientHello `account` proof made with MelonVault's access key is
    /// verified by the Node reference (`accountAccessKey` + `accountProofMessage` in core/src/secure/vault.ts) over the
    /// session's h2 — the Swift and Node keys, message and encoding agree. A proof from another account, for another
    /// epoch, or none at all is refused as an unknown device.
    @Test func accountProofIsVerifiedByTheNodeReference() async throws {
        let keyring = Keyring.new(accountId: "acc-interop", recoveryKey: Vault.newRecoveryKey()).rotated()
        #expect(keyring.epoch == 2)
        let env = ["MELON_INTEROP_KEYRING": String(decoding: keyring.canonicalData, as: UTF8.self)]
        let server = try await InteropServer(env: env)
        defer { server.stop() }
        let sid = server.ready.serverId
        func proof(_ k: Keyring, epoch: Int? = nil) throws -> SecureAccountProof {
            let e = epoch ?? k.epoch
            return SecureAccountProof(epoch: e, key: try #require(Vault.accountAccessKey(k, serverId: sid, epoch: e)))
        }

        let s = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: sid,
                                                      pinnedEdPub: server.ready.edPub, app: "t", account: try proof(keyring))
        #expect(s.status == .welcome)
        #expect(s.statusMessage["account"]?.int == 2)
        await s.channel.close()

        // Another account's keyring, the previous epoch (the server holds epoch 2), or no proof: unknown device.
        let other = Keyring.new(accountId: "acc-interop", recoveryKey: Vault.newRecoveryKey()).rotated()
        for p in [try proof(other), try proof(keyring, epoch: 1)] {
            await expectError(.denied(reason: "unknown-device")) {
                _ = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: sid,
                                                          pinnedEdPub: server.ready.edPub, app: "t", account: p)
            }
        }
        await expectError(.denied(reason: "unknown-device")) {
            _ = try await MelonSecure.clientHandshake(task: server.socket(), identity: device(), serverId: sid,
                                                      pinnedEdPub: server.ready.edPub, app: "t")
        }

        // A server still on the previous epoch (not given the rotated key yet) accepts epoch 1's proof.
        let old = try await InteropServer(env: env.merging(["MELON_INTEROP_ACCOUNT_EPOCH": "1"]) { $1 })
        defer { old.stop() }
        let s1 = try await MelonSecure.clientHandshake(task: old.socket(), identity: device(), serverId: sid,
                                                       pinnedEdPub: old.ready.edPub, app: "t", account: try proof(keyring, epoch: 1))
        #expect(s1.statusMessage["account"]?.int == 1)
        await s1.channel.close()
    }
}
