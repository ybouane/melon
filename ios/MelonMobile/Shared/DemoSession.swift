import Foundation
import UIKit
import MelonKit

/// A canned environment for previews and `MELON_DEMO=1`: answers the calls the mini-apps make with plausible data.
nonisolated final class DemoSession: RemoteSession, @unchecked Sendable {
    let environmentId = "demo"

    /// A stand-in picture for an image path in the demo: a gradient card with the file's name.
    static func demoImage(_ path: String) -> Data {
        let name = (path as NSString).lastPathComponent
        let hue = CGFloat(name.unicodeScalars.reduce(7) { ($0 * 31 + Int($1.value)) % 360 }) / 360
        let size = CGSize(width: 640, height: 420)
        let img = UIGraphicsImageRenderer(size: size).image { c in
            let colors = [UIColor(hue: hue, saturation: 0.6, brightness: 0.9, alpha: 1).cgColor,
                          UIColor(hue: (hue + 0.16).truncatingRemainder(dividingBy: 1), saturation: 0.7, brightness: 0.7, alpha: 1).cgColor]
            let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1])!
            c.cgContext.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            (name as NSString).draw(at: CGPoint(x: 28, y: size.height - 64),
                                    withAttributes: [.font: UIFont.systemFont(ofSize: 30, weight: .semibold), .foregroundColor: UIColor.white])
        }
        return img.pngData() ?? Data()
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON {
        try await Task.sleep(for: .milliseconds(150))
        switch method {
        case "git.status":
            return ["branch": "main", "upstream": "origin/main", "ahead": 2, "behind": 0, "dirty": true, "files": [
                ["path": "ios/MelonMobile/App/MelonMobileApp.swift", "worktree": "modified", "index": "clean"],
                ["path": "ios/MelonMobile/Browser/BrowserView.swift", "worktree": "untracked", "index": "clean"],
                ["path": "docs/MELON-MOBILE.md", "worktree": "clean", "index": "modified"],
            ]]
        case "git.branches":
            return [["name": "main", "current": true, "upstream": "origin/main"], ["name": "mobile-ui", "current": false]]
        case "git.diff", "git.diffDetail":
            let path: JSON = .string(params["path"]?.string ?? "file.swift")
            return [["path": path, "hunks": [["header": "@@ -1,4 +1,5 @@", "oldStart": 1, "oldLines": 4, "newStart": 1, "newLines": 5, "lines": [
                ["kind": "context", "content": "import SwiftUI"],
                ["kind": "del", "content": "struct Old: View {"],
                ["kind": "add", "content": "struct New: View {"],
                ["kind": "add", "content": "    @State private var model = Model()"],
                ["kind": "context", "content": "    var body: some View { Text(\"Hi\") }"],
            ]]]]]
        case "git.commit":
            return ["hash": "abcdef1234", "shortHash": "abcdef1", "author": "Demo", "date": "now", "subject": params["message"] ?? ""]
        case "fs.tree":
            return DemoFiles.tree(params["dir"]?.string ?? "")
        case "fs.read":
            return ["content": .string(DemoFiles.text(params["path"]?.string ?? "") ?? "# Melon\n\nAn AI-first, project-centric browser.\n")]
        case "fs.readBase64":
            let path = params["path"]?.string ?? ""
            if AgentImageRef.drawable(path), DemoFiles.data(path) == nil { return ["dataBase64": .string(Self.demoImage(path).base64EncodedString())] }
            return ["dataBase64": .string((DemoFiles.data(path) ?? Data()).base64EncodedString())]
        case "fs.readRange":
            return DemoFiles.readRange(params["path"]?.string ?? "", offset: Int(params["offset"]?.number ?? 0), length: Int(params["length"]?.number ?? 0))
        case "agents.platforms":
            return [
                ["id": "claude", "label": "Claude Code", "available": true, "models": [
                    ["id": "claude-opus-4-8", "label": "Opus 4.8", "harness": "claude", "available": true, "efforts": ["low", "medium", "high", "xhigh", "max"]],
                    ["id": "claude-sonnet-4-8", "label": "Sonnet 4.8", "harness": "claude", "available": true, "efforts": ["low", "medium", "high", "max"]],
                    ["id": "claude-haiku-4-8", "label": "Haiku 4.8", "harness": "claude", "available": true],
                ], "planLimits": [
                    ["window": "five_hour", "used": 0.42, "resetsAt": .number((Date().timeIntervalSince1970 + 7_200) * 1000), "status": "allowed", "at": .number((Date().timeIntervalSince1970 - 360) * 1000)],
                    ["window": "seven_day", "used": 0.83, "resetsAt": .number((Date().timeIntervalSince1970 + 300_000) * 1000), "status": "allowed_warning", "at": .number((Date().timeIntervalSince1970 - 360) * 1000)],
                ]],
                ["id": "codex", "label": "Codex", "available": false, "models": [
                    ["id": "gpt-5-codex", "label": "GPT-5 Codex", "harness": "codex", "available": false, "efforts": ["low", "medium", "high"]],
                ]],
            ]
        case "fs.stat":
            return DemoFiles.stat(params["path"]?.string ?? "")
        case "search.files":
            return .array(DemoFiles.allPaths.map { .string($0) })
        case "fs.uploadChunk":
            DemoFiles.receive(params["path"]?.string ?? "", Data(base64Encoded: params["dataBase64"]?.string ?? "") ?? Data(),
                              offset: Int(params["offset"]?.number ?? 0))
            return ["bytes": 0]
        case "notes.list":
            return [["id": "/Notes/Ideas.md", "path": "/Notes/Ideas.md", "title": "Ideas", "links": [], "mtime": 1_700_000_000_000],
                    ["id": "/Notes/Mobile.md", "path": "/Notes/Mobile.md", "title": "Mobile", "links": ["Ideas"], "mtime": 1_700_000_000_000]]
        case "notes.read":
            return ["content": "# Mobile\n\nShip the drawer. See [[Ideas]].\n"]
        case "agents.start":
            return ["id": "r-new", "spaceId": params["spaceId"] ?? "melon", "adapter": "claude", "cwd": "/", "state": "thinking",
                    "title": .string(String(params["request"]?["prompt"]?.string?.prefix(60) ?? ""))]
        case "agents.subscribe", "agents.follow":
            // `MELON_DEMO_AGENT=legacy` answers like an older Core, so the conversation falls back to `agents.events`.
            guard let snap = DemoAgentScenes.subscribe() else { throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)") }
            return snap
        case "agents.unsubscribe", "agents.unfollow":
            return .null
        case "agents.commandOutput":
            guard DemoAgentScenes.current != "legacy" else { throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)") }
            return ["chunks": [["itemId": params["itemId"] ?? "", "seq": 0, "chunk": .string(DemoAgentScenes.ansiOut)]], "done": false]
        case "agents.historyPage" where DemoAgentScenes.current == "file":
            try await Task.sleep(for: .milliseconds(Int(ProcessInfo.processInfo.environment["MELON_DEMO_PAGE_MS"] ?? "") ?? 400))
            return DemoAgentScenes.filePage(before: params["before"]?.string, maxTurns: params["maxTurns"]?.int ?? 6)
        case "agents.historyPage" where DemoAgentScenes.current == "long":
            // Slow on purpose: the paging indicator shows (`MELON_DEMO_PAGE_MS`, default 1.5 s).
            let ms = Int(ProcessInfo.processInfo.environment["MELON_DEMO_PAGE_MS"] ?? "") ?? 1500
            try await Task.sleep(for: .milliseconds(ms))
            return DemoAgentScenes.longPage(before: params["before"]?.string, maxTurns: params["maxTurns"]?.int ?? 10)
        case "agents.defaults":
            return ["claude": ["model": "claude-opus-5-5", "effort": "xhigh"]]
        case "agents.items", "agents.historyPage":
            return method == "agents.items" ? [] : ["turns": [], "items": [], "requests": [], "cursor": .null]
        case "agents.dispatch", "agents.queue", "agents.respond", "agents.configure", "agents.takeOver", "agents.release", "agents.stopTask", "agents.continue":
            guard DemoAgentScenes.current != "legacy" else { throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)") }
            if method == "agents.dispatch", DemoAgentScenes.current == "stream", let t = params["text"]?.string { DemoAgentStream.shared.dispatch(t) }
            var r: [String: JSON] = ["commandId": params["commandId"] ?? "", "seq": 80, "threadId": "r-t1", "outcome": "noop"]
            if method == "agents.release" { r["resumeCommand"] = ["command": "claude --resume 7f3c2a10-5b1e-4c8e-9d2a-3e4f5a6b7c8d", "cwd": "/Users/me/melon"] }
            return .object(r)
        case "agents.fork":
            return ["commandId": params["commandId"] ?? "", "seq": 80, "threadId": "r-fork", "outcome": "forked"]
        case "agents.searchSessions":
            // Earlier sessions on the start screen: one to pick, one held by Terminal, one whose folder is gone.
            let now = Date().timeIntervalSince1970 * 1000
            let all: [JSON] = [
                ["provider": "claude", "sessionId": "e1", "cwd": "/Users/me/melon", "title": "Speed up the sidebar drag", "startedAt": .number(now - 7_200_000),
                 "updatedAt": .number(now - 3_600_000), "messageCount": 24, "sourceLabel": "Claude Code", "inSpace": true],
                ["provider": "claude", "sessionId": "e2", "cwd": "/Users/me/melon", "title": "Review the vault sync spec", "startedAt": .number(now - 90_000_000),
                 "updatedAt": .number(now - 300_000), "messageCount": 8, "sourceLabel": "Claude Code", "inSpace": true,
                 "availability": ["state": "running_external", "label": "Claude Code · Terminal"]],
                ["provider": "codex", "sessionId": "e3", "cwd": "/Users/me/old-melon", "title": "Port the PDF viewer", "startedAt": .number(now - 900_000_000),
                 "updatedAt": .number(now - 800_000_000), "messageCount": 41, "sourceLabel": "Codex app", "inSpace": false, "folder": "~/old-melon", "missing": true],
            ]
            let q = (params["query"]?.string ?? "").lowercased()
            return ["sessions": .array(q.isEmpty ? all : all.filter { ($0["title"]?.string ?? "").lowercased().contains(q) }),
                    "hasMore": false, "matched": .number(Double(all.count)), "complete": true]
        case "agents.subscribeSpace":
            // Badges and the start page's agents: one waiting on you and one at work in Melon, one finished in Server.
            let now = Date().timeIntervalSince1970 * 1000
            let sid = params["spaceId"]?.string ?? ""
            let all: [JSON] = [
                ["threadId": "r-t1", "spaceId": "melon", "provider": "claude", "title": "Fix the tab strip", "needsYou": true, "unseen": false,
                 "queued": 0, "updatedAt": .number(now - 120_000)],
                ["threadId": "r-t9", "spaceId": "melon", "provider": "codex", "title": "Speed up sidebar drag", "needsYou": false, "unseen": false,
                 "activeTurnId": "u1", "queued": 0, "updatedAt": .number(now - 30_000)],
                ["threadId": "r-s1", "spaceId": "server", "provider": "claude", "title": "Rotate the TLS certificates", "needsYou": false, "unseen": true,
                 "lastTurnStatus": "completed", "queued": 0, "updatedAt": .number(now - 900_000)],
            ]
            return ["threads": .array(all.filter { $0["spaceId"]?.string == sid }), "defaults": [:]]
        case "agents.importSession":
            return ["runId": "r-t1"]
        case "agents.list":
            return [["id": "r-t1", "spaceId": "melon", "adapter": "claude", "cwd": "/", "state": "waiting", "title": "Fix the tab strip"]]
        case "agents.events":
            return ["headSeq": 6, "events": [
                ["seq": 1, "ts": 0, "event": ["t": "message", "role": "user", "text": "The tab strip flickers when a split closes. Fix it."]],
                ["seq": 2, "ts": 0, "event": ["t": "thinking", "text": "Looking at the split teardown path first."]],
                ["seq": 3, "ts": 0, "event": ["t": "tool_call", "id": "c1", "tool": "Read", "args": ["file_path": "macos/Sources/Melon/UI/SplitTabs.swift"]]],
                ["seq": 4, "ts": 0, "event": ["t": "tool_result", "id": "c1", "result": "412 lines"]],
                ["seq": 5, "ts": 0, "event": ["t": "message", "role": "assistant", "text": "The flicker comes from **two** layout passes. I'll coalesce them:\n\n- defer `rebuild()`\n- keep the row identity"]],
                ["seq": 6, "ts": 0, "event": ["t": "permission_request", "id": "p1", "tool": "Edit", "args": ["file_path": "SplitTabs.swift"]]],
            ]]
        default:
            return .null
        }
    }

    /// The `working` scene's running command keeps printing (its output sheet shows it live).
    func events() -> AsyncStream<RemoteEvent> {
        if DemoAgentScenes.current == "stream" { return DemoAgentStream.shared.events() }
        if DemoAgentScenes.current == "file" {
            // The held-back items arrive live, as a running turn's work does.
            return AsyncStream { cont in
                let t = Task {
                    try? await Task.sleep(for: .seconds(3))
                    for (i, it) in DemoAgentScenes.fileHeld.enumerated() {
                        try? await Task.sleep(for: .milliseconds(250))
                        if Task.isCancelled { return }
                        let seq = Double(101 + i)
                        cont.yield(RemoteEvent(name: "agent.thread", payload: ["threadId": "r-t1", "seq": .number(seq),
                            "event": ["type": "item.upserted", "seq": .number(seq), "threadId": "r-t1", "item": it]], seq: 0))
                    }
                }
                cont.onTermination = { _ in t.cancel() }
            }
        }
        return AsyncStream { cont in
            guard DemoAgentScenes.current == "working" else { return }
            let t = Task {
                for (i, line) in DemoAgentScenes.liveLines.enumerated() {
                    try? await Task.sleep(for: .milliseconds(1400))
                    if Task.isCancelled { return }
                    cont.yield(RemoteEvent(name: "agent.commandOutput", payload: ["threadId": "r-t1", "chunk": [
                        "itemId": .string(DemoAgentScenes.runningCommand), "seq": .number(Double(i + 1)), "chunk": .string(line),
                    ]], seq: 0))
                }
            }
            cont.onTermination = { _ in t.cancel() }
        }
    }

    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        DemoTerminal(cols: 80, rows: 24)
    }
}

nonisolated final class DemoTerminal: TerminalStream, @unchecked Sendable {
    let id = "demo-pty"
    let cols: Int, rows: Int
    let scrollback = "\u{1B}[1;32m➜\u{1B}[0m  \u{1B}[1;36mmelon\u{1B}[0m git:(\u{1B}[31mmain\u{1B}[0m) ls\r\nREADME.md  core  docs  ios  macos\r\n\u{1B}[1;32m➜\u{1B}[0m  \u{1B}[1;36mmelon\u{1B}[0m "
    private let lock = NSLock()
    private var continuation: AsyncStream<String>.Continuation?

    init(cols: Int, rows: Int) { self.cols = cols; self.rows = rows }

    func output() -> AsyncStream<String> {
        AsyncStream { c in lock.withLock { continuation = c } }
    }
    func send(_ text: String) {
        // Echo, turning Return into a fresh prompt.
        let out = text.replacingOccurrences(of: "\r", with: "\r\n\u{1B}[1;32m➜\u{1B}[0m  ")
        lock.withLock { _ = continuation?.yield(out) }
    }
    func resize(cols: Int, rows: Int) async {}
    func close() { lock.withLock { continuation?.finish() } }
}

/// Paired servers for `MELON_DEMO=1`: one reachable, one whose identity key changed (the warning), one from an older Melon.
@MainActor
enum DemoServers {
    static let all: [PairedServer] = [
        PairedServer(id: "ms2_demostudio", name: "MacBook Pro", fingerprint: "k3vq-m7tx-p2aa-x9fd-41lm-qe2u-zz7c-b8wn",
                     addresses: [MelonKit.Route(kind: .direct, url: "ws://192.168.1.24:43117", source: .lease),
                                 MelonKit.Route(kind: .tunnel, url: "wss://quiet-river-1234.trycloudflare.com", source: .lease)],
                     spaceIds: ["melon", "web"]),
        PairedServer(id: "ms2_demobuild", name: "build-box", fingerprint: "a7d2-9kq4-mm3x-t6ue-pp0c-3hzn-w2rj-x8vb", keyChanged: true,
                     addresses: [MelonKit.Route(kind: .tunnel, url: "wss://bright-owl-77.trycloudflare.com", source: .pairing)], spaceIds: ["server"]),
        PairedServer(id: "env-legacy-demo", name: "Old iMac", fingerprint: nil, needsPairing: true),
    ]

    /// The demo studio Mac: on the local network, its tunnel checked too.
    static func link(_ id: String) -> LinkRoutes? {
        guard id == "ms2_demostudio", let server = all.first else { return nil }
        let lan = server.addresses[0], tunnel = server.addresses[1]
        let tailnet = MelonKit.Route(kind: .direct, url: "ws://studio.tail-demo.ts.net:43117", source: .lease, via: .tailnet)
        return LinkRoutes(active: lan, handshakeMs: 6, rttMs: 4,
                          entries: [.init(route: lan, state: .active, checkedAt: .now),
                                    .init(route: tailnet, state: .reachable(ms: 21), checkedAt: .now),
                                    .init(route: tunnel, state: .reachable(ms: 85), checkedAt: .now)])
    }

    static func status(_ id: String) -> EnvironmentStatus {
        switch id {
        case "ms2_demostudio": .connected(route: .direct)
        case "ms2_demobuild": .keyChanged
        default: .needsPairing
        }
    }
}
