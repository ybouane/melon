#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import Testing
@testable import MelonKit

// Vectors computed with Node's crypto (the same calls the Core and Melon Cloud make).

@Test func buildSignatureMatchesNode() {
    // node -e "crypto.createHmac('sha256', Buffer.from(key,'utf8')).update('ios-0.1\n1730000000\nGET\n/v1/sync/pull').digest('hex')"
    let sig = cloudBuildSignature(key: "0123456789abcdef0123456789abcdef", version: "ios-0.1", timestamp: 1_730_000_000,
                                  method: "get", path: "/v1/sync/pull")
    #expect(sig == "2a4480ee479590b176adcca437c606f548aec16b03d2a919dc1a60a31c365fbe")
}

@Test func buildHeadersSignThePathWithoutQuery() async {
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://cloud.example")!, buildKey: "k", version: "ios-0.1"),
                       store: SecureStore(.memory))
    let h = await api.buildHeaders(method: "GET", url: URL(string: "https://cloud.example/v1/sync/pull?cursor=5&limit=1000")!)
    let ts = Int(h["X-Melon-Timestamp"]!)!
    #expect(h["X-Melon-Version"] == "ios-0.1")
    #expect(h["X-Melon-Signature"] == cloudBuildSignature(key: "k", version: "ios-0.1", timestamp: ts, method: "GET", path: "/v1/sync/pull"))
}

@Test func hlcFormatAndOrdering() {
    var c = HybridClock()
    let t = Date(timeIntervalSince1970: 1_730_000_000.123)
    let a = c.tick(deviceId: "dev_x", now: t)
    #expect(a == "001730000000123-0000-dev_x")
    let b = c.tick(deviceId: "dev_x", now: t)
    #expect(b == "001730000000123-0001-dev_x")
    #expect(b > a)
    c.observe("001730000009999-00ff-dev_y")
    let d = c.tick(deviceId: "dev_x", now: t)
    #expect(d == "001730000009999-0100-dev_x")
    #expect(HybridClock.format(ms: 5, counter: 0x2a, deviceId: "d") == "000000000000005-002a-d")
}

@Test func base64URL() {
    let d = Data([0xfb, 0xff, 0xfe, 0x00, 0x01])
    #expect(B64U.encode(d) == "-__-AAE")
    #expect(B64U.decode("-__-AAE") == d)
    #expect(B64U.decode(B64U.encode(Data(repeating: 7, count: 32))) == Data(repeating: 7, count: 32))
}

private let nodeSeed = Data((1...32).map { UInt8($0) })
private let nodePub = "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ"

/// Swift's Ed25519 signature verified by Node (the Core's `verifyMessage`), and the key derivation matching Node's.
@Test func swiftSignatureVerifiesInNode() throws {
    let id = DeviceIdentity(signing: try Curve25519.Signing.PrivateKey(rawRepresentation: nodeSeed), noiseStatic: .init(),
                            encryption: .init(), deviceId: "AAAAAAAAAAAAAAAAAAAAAA")
    #expect(id.publicKey == nodePub)
    guard let node = findNode() else { return }
    let msg = "melon-grant/1\n{\"v\":1}"
    let sig = id.sign(msg)
    let script = """
    const c=require('crypto');const [pub,msg,sig]=process.argv.slice(1);
    const k=c.createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(pub,'base64url')]),format:'der',type:'spki'});
    process.stdout.write(String(c.verify(null,Buffer.from(msg),k,Buffer.from(sig,'base64url'))));
    """
    let out = try run(node, ["-e", script, id.publicKey, msg, sig])
    #expect(out == "true")
}

/// `MELON_NODE`, else the first `node` on PATH (the one the Core's native modules were built for), else common locations.
func findNode() -> String? {
    let env = ProcessInfo.processInfo.environment
    if let n = env["MELON_NODE"], FileManager.default.isExecutableFile(atPath: n) { return n }
    let dirs = (env["PATH"] ?? "").split(separator: ":").map(String.init) + ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
    return dirs.map { "\($0)/node" }.first { FileManager.default.isExecutableFile(atPath: $0) }
}

@discardableResult
func run(_ exe: String, _ args: [String], cwd: String? = nil) throws -> String {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exe)
    p.arguments = args
    if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    try p.run()
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return String(decoding: data, as: UTF8.self)
}

// MARK: - Record mapping

@MainActor @Test func recordsMapToModels() throws {
    let share = SpaceShare(spaceId: "S1", ownerDeviceId: "dev_mac", environmentId: "env-1", state: .active, epoch: 1)
    let records: [String: JSON] = [
        "spaces/S1": ["name": "Melon", "order": 2, "accent": "#ff8800", "ownerDeviceId": "dev_mac", "environment": ["kind": "ssh"], "ssh": "box"],
        "spaces/L": ["name": "Legacy", "order": 1, "environment": ["kind": "local"]],
        "spaces/D": ["name": "Detached", "order": 3],
        "folders/F1": ["spaceId": "S1", "name": "Docs", "collapsed": true, "order": 1, "parentId": "F0"],
        "tabs/T1": ["spaceId": "S1", "url": "https://a.dev", "title": "A", "pinned": false, "order": 2, "folderId": "F1", "splitId": "G1"],
        "tabs/T2": ["spaceId": "S1", "url": "http://localhost:5173", "title": "", "pinned": true, "order": 0, "listPinned": true, "customTitle": "Dev"],
        "tooltabs/X1": ["spaceId": "S1", "kind": "terminal", "title": "zsh", "order": 3, "sid": "sid-1", "splitId": "G1"],
        "tooltabs/X2": ["spaceId": "S1", "kind": "agents", "title": "Fix", "order": 4, "runId": "run-1"],
        "tooltabs/X3": ["spaceId": "S1", "kind": "editor", "title": "", "order": 5, "path": "/src/main.swift"],
        "tooltabs/X4": ["spaceId": "S1", "kind": "unknown-tool", "title": "?", "order": 6],
        "tabs/TD": ["spaceId": "D", "url": "https://hidden", "title": "", "order": 0],
        "splits/G1": ["spaceId": "S1", "axisVertical": false, "fractions": [0.5, 0.5],
                      "tree": ["vertical": false, "fractions": [0.4, 0.6], "children": [["tab": "T1"], ["vertical": true, "children": [["tab": "X1"], ["tab": "T2"]]]]]],
    ]
    let detached = SpaceShare(spaceId: "D", ownerDeviceId: "dev_mac", environmentId: nil, state: .detached, epoch: 2)
    let snap = SyncMapper.build(records: records, shares: ["S1": share, "D": detached])

    // D's owner stopped syncing it and kept the copies: it stays as an independent copy, marked.
    #expect(snap.spaces.map(\.id) == ["L", "S1", "D"])
    #expect(snap.spaces.first { $0.id == "D" }?.isDetached == true)
    let s1 = snap.spaces.first { $0.id == "S1" }!
    #expect(s1.name == "Melon" && s1.accent == "#ff8800" && s1.environment == .ssh && s1.ownerDeviceId == "dev_mac")
    #expect(snap.spaces.first { $0.id == "L" }?.environment == EnvironmentKind.none)       // legacy: no share doc → no environment
    #expect(snap.folders == [SyncedFolder(id: "F1", spaceId: "S1", name: "Docs", collapsed: true, parentId: "F0", order: 1)])
    #expect(snap.tabs.contains { $0.spaceId == "D" })   // a kept copy keeps its tabs

    let byId = Dictionary(uniqueKeysWithValues: snap.tabs.map { ($0.id, $0) })
    #expect(byId["X4"] == nil)
    #expect(byId["T1"]?.content == .web(url: "https://a.dev") && byId["T1"]?.folderId == "F1" && byId["T1"]?.splitId == "G1")
    #expect(byId["T2"]?.pinned == true && byId["T2"]?.listPinned == true && byId["T2"]?.shownTitle == "Dev")
    #expect(byId["X1"]?.content == .tool(kind: .terminal, sid: "sid-1", runId: nil, path: nil))
    #expect(byId["X2"]?.content == .tool(kind: .agents, sid: nil, runId: "run-1", path: nil))
    #expect(byId["X3"]?.shownTitle == "main.swift")
    #expect(snap.tabs.filter { $0.spaceId == "S1" }.map(\.id) == ["T2", "T1", "X1", "X2", "X3"])

    let split = try #require(snap.splits["G1"])
    #expect(split.tree.leaves == ["T1", "X1", "T2"])
    if case .split(let v, let kids, let fr) = split.tree { #expect(!v && kids.count == 2 && fr == [0.4, 0.6]) } else { Issue.record("not a split") }
    let store = SyncedSpacesStore()
    store.tabs = snap.tabs
    store.splits = snap.splits
    #expect(store.leaves(of: split).map(\.id) == ["T1", "X1", "T2"])
}

@Test func sharesAndGrantsParse() throws {
    let share = try #require(SyncMapper.share(["_id": "acc_1:S1", "ownerDeviceId": "dev_mac", "environmentId": "ms2_abc", "state": "active", "epoch": 3]))
    #expect(share.spaceId == "S1" && share.state == .active && share.epoch == 3 && share.environmentId == "ms2_abc")
    let g = try #require(SyncMapper.grant([
        "id": "g1", "spaceId": "S1", "environmentId": "ms2_abc", "deviceId": "dev_phone", "state": "active", "sealed": "Zm9v",
    ]))
    #expect(g.sealed == "Zm9v" && g.environmentId == "ms2_abc")
    #expect(SyncMapper.grant(["id": "g3", "spaceId": "S3", "state": "pending", "deviceId": "d"])?.state == .pending)
}

// MARK: - Agent folding

@Test func agentEventsFold() {
    var f = AgentFolder()
    let events: [(JSON, Int)] = [
        (["t": "message", "role": "user", "text": "Fix it"], 1),
        (["t": "thinking_delta", "text": "Hmm"], 2),
        (["t": "thinking_delta", "text": "…"], 3),
        (["t": "delta", "text": "I'll "], 4),
        (["t": "delta", "text": "look."], 5),
        (["t": "thinking", "text": "Hmm, the test."], 6),
        (["t": "message", "role": "assistant", "text": "I'll look."], 7),
        (["t": "tool_call", "tool": "Bash", "args": ["command": "npm test"], "id": "tu1"], 8),
        (["t": "tool_result", "id": "tu1", "result": [["type": "text", "text": "ok"]], "isError": false], 9),
        (["t": "permission_request", "id": "p1", "tool": "Edit", "args": ["file_path": "/a.ts"]], 10),
        (["t": "question", "id": "q1", "questions": [["id": "q", "question": "Which?", "options": [["label": "A"], ["label": "B"]]]]], 11),
        (["t": "diff", "diff": "diff --git a/x.ts b/x.ts\n+1\ndiff --git a/y.ts b/y.ts\n"], 12),
        (["t": "status", "state": "running"], 13),
        (["t": "usage", "inputTokens": 1, "outputTokens": 2], 14),
    ]
    for (e, s) in events { f.apply(event: e, seq: s, ts: 1_730_000_000_000) }
    f.apply(event: ["t": "delta", "text": "dup"], seq: 5, ts: nil)        // already seen: ignored
    let kinds = f.items.map(\.kind)
    #expect(kinds == [
        .message(role: "user", text: "Fix it"),
        .thinking(text: "Hmm, the test."),
        .message(role: "assistant", text: "I'll look."),
        .toolCall(id: "tu1", name: "Bash", summary: "npm test"),
        .toolResult(id: "tu1", text: "ok", isError: false),
        .permission(requestId: "p1", tool: "Edit", summary: "/a.ts"),
        .question(requestId: "q1", text: "Which?"),
        .diff(path: "x.ts, y.ts", patch: "diff --git a/x.ts b/x.ts\n+1\ndiff --git a/y.ts b/y.ts\n"),
        .status(text: "running"),
    ])
    #expect(f.pending.isEmpty)                      // status "running" closed the open requests
    #expect(f.questions["q1"]?.first?.options.map(\.label) == ["A", "B"])
    #expect(f.items[0].at == Date(timeIntervalSince1970: 1_730_000_000))
}

@Test func agentStreamingWithoutFinalMessageKeepsText() {
    var f = AgentFolder()
    f.apply(event: ["t": "delta", "text": "a"], seq: 1, ts: nil)
    f.apply(event: ["t": "delta", "text": "b"], seq: 2, ts: nil)
    f.apply(event: ["t": "permission_request", "id": "p", "tool": "Bash", "args": ["command": "rm"]], seq: 3, ts: nil)
    #expect(f.items.first?.kind == .message(role: "assistant", text: "ab"))
    #expect(f.pending["p"] != nil)
}
