import Foundation
import Synchronization
import Testing
@testable import MelonKit

// The phone's thread client against a REAL Melon Server (Tests/Interop/melon-server.mts: the Core's RemoteRuntime + every
// module in-process, its own temp MELON_HOME and HOME, the mock agent enabled): pair, start a mock agent, subscribe over
// the remote link (the server routes thread frames to this session's `dev:<channel>` downlink), dispatch follow-ups,
// replay after a dropped link, and the `commandId` receipt answering a retried command with the first result.
// Needs `node` and core/node_modules; skipped otherwise.

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
private let coreDir = repo.appendingPathComponent("core")
private let script = repo.appendingPathComponent("ios/MelonKit/Tests/Interop/melon-server.mts")
private let available = findNode() != nil && FileManager.default.fileExists(atPath: coreDir.appendingPathComponent("node_modules/tsx").path)

private final class AgentServer: @unchecked Sendable {
    let process = Process()
    let stdin = Pipe()
    final class Lines: Sendable { let v = Mutex<[String]>([]) }
    let lines = Lines()
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("melon-agent-e2e-\(UUID().uuidString)")
    var link = "", serverId = "", spaceId = ""
    var extraEnv: [String: String] = [:]

    func boot() async throws {
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        process.executableURL = URL(fileURLWithPath: findNode()!)
        process.arguments = ["--import", "tsx", script.path]
        process.currentDirectoryURL = coreDir
        // A clean environment: nothing of this Mac's Melon (no MELON_SOCK), a throwaway HOME, the mock agent on.
        process.environment = ["PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin", "HOME": home.path,
                               "TMPDIR": NSTemporaryDirectory(), "MELON_ENABLE_MOCK_AGENT": "1"].merging(extraEnv) { $1 }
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
        let end = Date().addingTimeInterval(60)
        while Date() < end {
            if let l = lines.v.withLock({ $0.first { $0.hasPrefix("READY ") } }) {
                let j = try JSON.parse(String(l.dropFirst(6)))
                link = j["link"]?.string ?? ""; serverId = j["serverId"]?.string ?? ""; spaceId = j["spaceId"]?.string ?? ""
                return
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw MelonKitError.protocolError("server didn't start")
    }

    /// One control line (see melon-server.mts); answers aren't awaited.
    func send(_ line: String) { stdin.fileHandleForWriting.write(Data((line + "\n").utf8)) }

    func stop() {
        try? stdin.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
        try? FileManager.default.removeItem(at: home)
    }
}

@MainActor private func eventually(_ what: String, timeout: Double = 20, _ cond: () -> Bool) async throws {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if cond() { return }
        try await Task.sleep(for: .milliseconds(50))
    }
    Issue.record("timed out: \(what)")
    throw MelonKitError.protocolError("timed out: \(what)")
}

@MainActor
@Suite(.enabled(if: available, "node + core/node_modules required"), .serialized, .timeLimit(.minutes(3)))
struct AgentThreadEndToEndTests {
    @Test func subscribeDispatchReplayAndReceipts() async throws {
        let server = AgentServer()
        try await server.boot()
        defer { server.stop() }
        let hub = EnvironmentHub()
        let svc = EnvironmentService(device: .ephemeral(), secure: SecureStore(.memory), hub: hub)
        hub.impl = svc
        _ = try await hub.pair(url: server.link) { _ in }
        let session = try await hub.session(environmentId: server.serverId)

        // A mock agent (the Core runs it; its first turn starts at once).
        let run = try await session.call("agents.start", ["spaceId": .string(server.spaceId), "model": "mock",
                                                          "request": ["cwd": ".", "prompt": "hello", "extra": ["permissionMode": "auto"]]])
        let id = try #require(run["id"]?.string)
        let client = AgentThreadClient(session: session, threadId: id)
        await client.start()
        #expect(client.mode == .v2)
        func settled(_ n: Int) -> Bool {
            client.state.timelineTurns.filter { $0.status == "completed" }.count >= n && client.state.activeTurn == nil
        }
        try await eventually("the first turn settles") { settled(1) }
        let first = try #require(client.state.timelineTurns.first)
        #expect(client.state.turnItems(first.turnId).contains { $0.type == "assistant_message" && ($0.payload.text ?? "").contains("Done") })

        // A follow-up, live over the subscription.
        let r = try await client.dispatch("second", mode: "auto", followUp: "queue")
        #expect(r?.outcome.isEmpty == false)
        try await eventually("the second turn settles") { settled(2) }

        // A dropped link: the new session subscribes again from the last seq and misses nothing.
        let conn = try #require(session as? RemoteConnection)
        await conn.core.dropLinkForTesting()
        try await eventually("reconnected") { hub.environmentStatuses[server.serverId] == .connected(route: .direct) }
        let seqBefore = client.state.seq
        try await client.dispatch("third")
        try await eventually("the third turn arrives after the reconnect") { settled(3) }
        #expect(client.state.seq > seqBefore)

        // The receipt: the same commandId again returns the first result and starts nothing new.
        let cmd: JSON = ["commandId": "ios-e2e-fixed", "threadId": .string(id), "text": "fourth", "mode": "auto"]
        let a = try await session.call("agents.dispatch", cmd)
        let b = try await session.call("agents.dispatch", cmd)
        #expect(b["duplicate"]?.bool == true)
        #expect(a["turnId"] == b["turnId"])
        try await eventually("the fourth turn settles") { settled(4) }
        try await Task.sleep(for: .milliseconds(500))
        #expect(client.state.timelineTurns.count == 4)
        client.stop()
        await conn.core.close()
    }

    @Test func anUnknownThreadIsAnErrorNotTheLegacyFallback() async throws {
        let server = AgentServer()
        try await server.boot()
        defer { server.stop() }
        let hub = EnvironmentHub()
        let svc = EnvironmentService(device: .ephemeral(), secure: SecureStore(.memory), hub: hub)
        hub.impl = svc
        _ = try await hub.pair(url: server.link) { _ in }
        let session = try await hub.session(environmentId: server.serverId)
        let client = AgentThreadClient(session: session, threadId: "no-such-thread")
        await client.start()
        #expect(client.mode == .pending)
        #expect(client.error != nil)
        client.stop()
    }

    /// The app comes back after a while: the old socket is dead (the server stopped answering), the foreground check
    /// replaces it, and the open thread carries on with no error left behind.
    @Test func aForegroundAfterADeadSocketLeavesNoError() async throws {
        let server = AgentServer()
        try await server.boot()
        defer { server.stop() }
        let hub = EnvironmentHub()
        let svc = EnvironmentService(device: .ephemeral(), secure: SecureStore(.memory), hub: hub)
        hub.impl = svc
        _ = try await hub.pair(url: server.link) { _ in }
        let session = try await hub.session(environmentId: server.serverId)
        let run = try await session.call("agents.start", ["spaceId": .string(server.spaceId), "model": "mock",
                                                          "request": ["cwd": ".", "prompt": "hello", "extra": ["permissionMode": "auto"]]])
        let id = try #require(run["id"]?.string)
        let client = AgentThreadClient(session: session, threadId: id)
        await client.start()
        try await eventually("turn 1") { client.state.timelineTurns.first?.status == "completed" }
        // "Background": the server process stops answering (as a suspended phone's socket does), then the app returns.
        kill(server.process.processIdentifier, SIGSTOP)
        let conn = try #require(session as? RemoteConnection)
        let fg = Task { await svc.reconnectAll() }
        try await Task.sleep(for: .seconds(1))
        let send = Task { try await client.dispatch("after foreground") }
        try await Task.sleep(for: .seconds(5))
        kill(server.process.processIdentifier, SIGCONT)
        await fg.value
        _ = try await send.value
        try await eventually("turn 2 after the foreground", timeout: 40) {
            client.state.timelineTurns.filter { $0.status == "completed" }.count >= 2
        }
        #expect(client.error == nil)
        client.stop()
        await conn.core.close()
    }

    /// The link goes silent (the app was suspended, the network changed): the socket looks open but nothing passes.
    /// Coming back to the foreground replaces it; whatever the agent tool asks for meanwhile (the open thread, a thread
    /// opened right then, the model list, a message sent) ends up answered, with no "connection lost" left on screen.
    @Test func aSilentLinkAtForegroundLeavesNoLostError() async throws {
        let server = AgentServer()
        server.extraEnv = ["MELON_INTEROP_PROXY": "1"]
        try await server.boot()
        defer { server.stop() }
        let hub = EnvironmentHub()
        let svc = EnvironmentService(device: .ephemeral(), secure: SecureStore(.memory), hub: hub)
        hub.impl = svc
        _ = try await hub.pair(url: server.link) { _ in }
        let session = try await hub.session(environmentId: server.serverId)
        let run = try await session.call("agents.start", ["spaceId": .string(server.spaceId), "model": "mock",
                                                          "request": ["cwd": ".", "prompt": "hello", "extra": ["permissionMode": "auto"]]])
        let id = try #require(run["id"]?.string)
        let client = AgentThreadClient(session: session, threadId: id)
        await client.start()
        try await eventually("turn 1") { client.state.timelineTurns.first?.status == "completed" }

        server.send("blackhole")
        try await Task.sleep(for: .milliseconds(300))
        let fg = Task { await svc.reconnectAll() }
        try await Task.sleep(for: .milliseconds(300))
        // Opened right after the app came back.
        let opened = AgentThreadClient(session: session, threadId: id)
        let open = Task { await opened.start() }
        let platforms = Task { () -> String in
            do { _ = try await session.call("agents.platforms", ["spaceId": .string(server.spaceId)]); return "ok" }
            catch { return (error as? LocalizedError)?.errorDescription ?? "\(error)" }
        }
        let send = Task { try await client.dispatch("after foreground") }
        await fg.value
        await open.value
        _ = try await send.value
        let p = await platforms.value
        // Sent on the silent link; the link was replaced under it and the read was sent again (it used to fail with
        // "The connection to the server was lost.", which the model picker then showed for good).
        #expect(p == "ok")
        try await eventually("turn 2", timeout: 40) { client.state.timelineTurns.filter { $0.status == "completed" }.count >= 2 }
        try await eventually("the thread opened at the foreground loads", timeout: 20) { !opened.state.timelineTurns.isEmpty }
        #expect(opened.error == nil)
        #expect(client.error == nil)
        opened.stop()
        client.stop()
        let conn = try #require(session as? RemoteConnection)
        await conn.core.close()
    }

    /// Drafts through a real Core (when it has them): the phone's typing is saved, another device's edit reaches a
    /// phone that isn't typing, and a sent prompt clears it everywhere.
    @Test func draftsSyncThroughTheServer() async throws {
        let server = AgentServer()
        try await server.boot()
        defer { server.stop() }
        let hub = EnvironmentHub()
        let svc = EnvironmentService(device: .ephemeral(), secure: SecureStore(.memory), hub: hub)
        hub.impl = svc
        _ = try await hub.pair(url: server.link) { _ in }
        let session = try await hub.session(environmentId: server.serverId)
        let run = try await session.call("agents.start", ["spaceId": .string(server.spaceId), "model": "mock",
                                                          "request": ["cwd": ".", "prompt": "hello", "extra": ["permissionMode": "auto"]]])
        let id = try #require(run["id"]?.string)
        let store = AgentDraftStore(defaults: UserDefaults(suiteName: "melon-e2e-\(UUID().uuidString)")!)
        let client = AgentThreadClient(session: session, threadId: id, drafts: store)
        await client.start()
        try await eventually("turn 1") { client.state.timelineTurns.first?.status == "completed" }
        guard (try? await session.call("agents.draft", ["threadId": .string(id)])) != nil else {
            print("this Core has no drafts yet: skipped"); client.stop(); return
        }
        client.draft.focused = true
        client.draft.text = "typed on the phone"
        client.draft.focused = false
        try await eventually("saved") { client.draft.state.rev > 0 && !client.draft.state.dirty }
        let saved = try await session.call("agents.draft", ["threadId": .string(id)])
        #expect(saved["text"]?.string == "typed on the phone")
        // Another device writes on top of it: the phone (not typing) shows it.
        let other = try await session.call("agents.setDraft", ["threadId": .string(id), "text": "from the Mac",
                                                               "baseRev": .number(Double(client.draft.state.rev)), "deviceId": "mac"])
        #expect(other["rev"] != nil)
        try await eventually("the Mac's draft arrives") { client.draft.text == "from the Mac" }
        // Sending clears it.
        client.draft.sent()
        try await client.dispatch("from the Mac")
        try await eventually("turn 2") { client.state.timelineTurns.filter { $0.status == "completed" }.count >= 2 }
        let after = try await session.call("agents.draft", ["threadId": .string(id)])
        #expect(after == .null)
        client.stop()
        let conn = try #require(session as? RemoteConnection)
        await conn.core.close()
    }
}
