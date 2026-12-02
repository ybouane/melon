import Foundation
import MelonKit

/// Agent thread fixtures for previews and `MELON_DEMO=1` (docs/AGENT-SESSIONS.md §18 WP7: "develops against DemoSession
/// fixtures"). Each scene is the `agents.subscribe` snapshot a v2 Core would send, covering one state of the conversation
/// and between them every row the phone draws. Pick one with `MELON_DEMO_AGENT=<scene>`; `legacy` answers like an older
/// Core (no `agents.subscribe`), so the fallback is exercised too. The same scenes as the desktop pane's `fixture/scenes.ts`.
nonisolated enum DemoAgentScenes {
    static let all = ["working", "thinking", "needs", "question", "plan", "external", "queued", "paused", "retry", "settled", "markdown", "background", "long", "stream", "legacy"]

    static var current: String { ProcessInfo.processInfo.environment["MELON_DEMO_AGENT"] ?? "working" }

    /// The running command's id in the `working` scene (its output streams).
    static let runningCommand = "t2-cmd"

    static func now() -> Double { Date().timeIntervalSince1970 * 1000 }

    static let ansiOut = [
        "\u{1B}[1m> melon@0.0.1 test\u{1B}[22m",
        "\u{1B}[2m> vitest run src/server\u{1B}[22m",
        "",
        " \u{1B}[32m✓\u{1B}[39m src/server/routes.test.ts \u{1B}[2m(18 tests)\u{1B}[22m 9ms",
        " \u{1B}[32m✓\u{1B}[39m src/server/limit.test.ts \u{1B}[2m(6 tests)\u{1B}[22m 4ms",
        " \u{1B}[33m❯\u{1B}[39m src/server/login.test.ts \u{1B}[2m(12 tests)\u{1B}[22m",
        "   \u{1B}[31m×\u{1B}[39m returns 429 with Retry-After after 5 tries",
        "",
    ].joined(separator: "\n")

    static let reply = """
    Fixed. The login form sent the password field twice, so the server rejected the second copy.

    - `src/auth/form.ts` now builds the body once.
    - Added a regression test in `src/auth/form.test.ts`.

    ```ts
    const body = new URLSearchParams({ user, password });
    ```
    """

    /// The `markdown` scene's answer: what agents write (a table, nested and task lists, a code block, a quote, a rule).
    static let richReply = #"""
    ## Login rate limit — review

    The limiter works, but two routes still skip it. Here's where each one stands:

    | Route | Limit | Status | Notes |
    |:------|------:|:------:|:------|
    | `POST /login` | 5/min | Done | Sliding window per user, `Retry-After` in **seconds** |
    | `POST /signup` | — | Missing | Not wired yet; shares `limit.ts` |
    | `POST /reset` | 3/min | Partial | Counts by IP, so a shared NAT trips it early |
    | `GET /health` | none | Done | Excluded on purpose (`a \| b` matcher) |

    ### What changed
    1. Added `src/server/limit.ts` with a *sliding* window (open [the limiter source](src/server/limit.ts:12)).
    2. Wired it into the login route:
       - before the body parser
       - after the session check
    3. ~~Fixed-window counter~~ replaced, see the [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585#section-4) note.

    ```ts
    export function limit(max: number, windowMs: number) {
      const hits = new Map<string, number[]>();
      return (req: Request, res: Response, next: () => void) => {
        const now = Date.now(), key = req.user?.id ?? req.ip;
        const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
        if (recent.length >= max) return res.status(429).set("Retry-After", String(Math.ceil(windowMs / 1000))).end();
        hits.set(key, [...recent, now]);
        next();
      };
    }
    ```

    > The `/reset` route should probably count by account, not IP.

    ---

    **Next steps**
    - [x] Login route
    - [ ] Signup route
    - [ ] Reset route by account
    """#

    // MARK: Builders

    static func turn(_ n: Int, _ text: String, status: String = "completed", start: Double, end: Double? = nil, extra: [String: JSON] = [:]) -> JSON {
        var o: [String: JSON] = ["turnId": .string("t\(n)"), "threadId": "r-t1", "ordinal": .number(Double(n)), "origin": "user", "status": .string(status),
                                 "text": .string(text), "mode": "auto", "providerTurnIds": [], "steers": [], "requestedAt": .number(start), "startedAt": .number(start)]
        if let end { o["completedAt"] = .number(end) }
        for (k, v) in extra { o[k] = v }
        return .object(o)
    }

    final class Ord: @unchecked Sendable { var n = 0 }

    static func item(_ ord: Ord, _ turn: String, _ id: String, _ type: String, status: String = "completed", streaming: Bool = false,
                             start: Double? = nil, end: Double? = nil, parent: String? = nil, _ payload: JSON) -> JSON {
        ord.n += 1
        var o: [String: JSON] = ["itemId": .string(id), "threadId": "r-t1", "turnId": .string(turn), "ordinal": .number(Double(ord.n)), "type": .string(type),
                                 "status": .string(status), "streaming": .bool(streaming), "updatedAt": 0, "payload": payload]
        if let start { o["startedAt"] = .number(start) }
        if let end { o["completedAt"] = .number(end) }
        if let parent { o["parentItemId"] = .string(parent) }
        return .object(o)
    }

    static func thread(_ availability: JSON = ["availability": "melon", "sub": "ready", "checkedAt": 0], extra: [String: JSON] = [:]) -> JSON {
        var o: [String: JSON] = ["threadId": "r-t1", "spaceId": "melon", "provider": "claude", "title": "Fix the tab strip", "cwd": "/Users/me/melon",
                                 "model": "claude-opus-4-8", "effort": "high", "permissionMode": "auto", "origin": "melon", "availability": availability,
                                 "lastSeq": 80, "createdAt": 0, "updatedAt": 0, "counts": ["turns": 2, "queued": 0, "pendingRequests": 0],
                                 "context": ["tokens": 64_000, "window": 200_000, "categories": [["name": "System prompt", "tokens": 9_800], ["name": "Tools", "tokens": 12_400], ["name": "Messages", "tokens": 41_800]]],
                                 "usage": ["inputTokens": 182_000, "outputTokens": 9_400, "cachedInputTokens": 151_000]]
        for (k, v) in extra { o[k] = v }
        return .object(o)
    }

    /// A settled turn: thinking, a read, a search, a failing then passing test run, two edits, the reply and the turn's diff.
    static func settled(_ ord: Ord, start: Double) -> (JSON, [JSON]) {
        let t = turn(1, "The login form fails on the second try. Find out why and fix it.", start: start, end: start + 125_000)
        let items: [JSON] = [
            item(ord, "t1", "t1-u", "user_message", ["text": "The login form fails on the second try. Find out why and fix it."]),
            item(ord, "t1", "t1-r", "reasoning", start: start + 1000, end: start + 13_000, ["text": "**Looking at the form submit**\nThe second request carries the password twice."]),
            item(ord, "t1", "t1-read", "file_read", ["tool": "Read", "path": "/Users/me/melon/src/auth/form.ts", "input": ["file_path": "/Users/me/melon/src/auth/form.ts"]]),
            item(ord, "t1", "t1-grep", "file_search", ["tool": "Grep", "query": "password", "input": ["pattern": "password"]]),
            item(ord, "t1", "t1-c1", "command_execution", status: "failed", ["tool": "Bash", "command": "npm test -- src/auth", "exitCode": 1, "durationMs": 8200, "output": .string(ansiOut)]),
            item(ord, "t1", "t1-e1", "file_change", ["tool": "Edit", "path": "/Users/me/melon/src/auth/form.ts",
                                                    "changes": [["path": "/Users/me/melon/src/auth/form.ts", "add": 3, "del": 5, "kind": "modify"]]]),
            item(ord, "t1", "t1-e2", "file_change", ["tool": "Write", "path": "/Users/me/melon/src/auth/form.test.ts",
                                                    "changes": [["path": "/Users/me/melon/src/auth/form.test.ts", "add": 24, "del": 0, "kind": "create"]]]),
            item(ord, "t1", "t1-c2", "command_execution", ["tool": "Bash", "command": "npm test -- src/auth", "exitCode": 0, "durationMs": 7400, "output": "\u{1B}[32m✓\u{1B}[39m 2 passed"]),
            item(ord, "t1", "t1-a", "assistant_message", ["text": .string(reply)]),
            item(ord, "t1", "t1-cp", "checkpoint", ["checkpoint": "abc123",
                                                   "diff": "diff --git a/src/auth/form.ts b/src/auth/form.ts\n--- a/src/auth/form.ts\n+++ b/src/auth/form.ts\n@@ -10,7 +10,5 @@\n-body.append(\"password\", p);\n-body.append(\"password\", p);\n+const body = new URLSearchParams({ user, password });\ndiff --git a/src/auth/form.test.ts b/src/auth/form.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/auth/form.test.ts\n@@ -0,0 +1,3 @@\n+import { test } from \"vitest\";\n+test(\"sends the password once\", () => {});\n+// …\n"]),
        ]
        return (t, items)
    }

    /// A running turn: a steer, tasks, thinking, reads and edits, a subagent with its own steps, a hook, an MCP tool, a
    /// web search, and (unless `thinking`) a running test command whose output streams.
    private static func working(_ ord: Ord, start: Double, thinking: Bool = false, extra: [String: JSON] = [:]) -> (JSON, [JSON]) {
        let n = now()
        var t = turn(2, "Now add a **rate limit** to the login route: 5 tries a minute, then a 429 with `Retry-After`.", status: "running", start: start,
                     extra: ["steers": [["uuid": "s1", "text": "Use seconds for Retry-After, not a date", "status": "delivered", "at": .number(start + 20_000)]]])
        for (k, v) in extra { if case .object(var o) = t { o[k] = v; t = .object(o) } }
        var items: [JSON] = [
            item(ord, "t2", "t2-u", "user_message", ["text": "Now add a **rate limit** to the login route: 5 tries a minute, then a 429 with `Retry-After`."]),
            item(ord, "t2", "t2-todo", "todo_list", ["steps": [["text": "Find the login route", "status": "completed"], ["text": "Add the limiter middleware", "status": "completed"],
                                                              ["text": "Return 429 with Retry-After", "status": "in_progress"], ["text": "Write the tests", "status": "pending"],
                                                              ["text": "Run the suite", "status": "pending"]]]),
            item(ord, "t2", "t2-r1", "reasoning", start: start + 1000, end: start + 9000, ["text": "**Planning the limiter**\nA sliding window per user keeps it fair."]),
            item(ord, "t2", "t2-read", "file_read", ["tool": "Read", "path": "/Users/me/melon/src/server/routes.ts"]),
            item(ord, "t2", "t2-web", "web_search", ["tool": "WebSearch", "query": "Retry-After header seconds vs date"]),
            item(ord, "t2", "t2-edit", "file_change", ["tool": "Write", "path": "/Users/me/melon/src/server/limit.ts",
                                                      "changes": [["path": "/Users/me/melon/src/server/limit.ts", "add": 31, "del": 0, "kind": "create"]]]),
            item(ord, "t2", "t2-hook", "hook", ["hook": ["name": "prettier", "event": "PostToolUse", "outcome": "success", "output": "src/server/limit.ts 42ms"]]),
            item(ord, "t2", "t2-mcp", "mcp_tool", ["tool": "mcp__github__search_issues", "server": "github", "input": ["query": "rate limit login"]]),
            item(ord, "t2", "t2-sub", "subagent", status: "running", start: n - 62_000,
                 ["tool": "Task", "subagentType": "Explorer", "description": "Find every caller of login()", "summary": "Reading the auth module", "toolUses": 14, "tokens": 18_400]),
            item(ord, "t2", "t2-sub-1", "file_search", parent: "t2-sub", ["tool": "Grep", "query": "login(", "input": ["pattern": "login("]]),
            item(ord, "t2", "t2-sub-2", "file_read", status: "running", parent: "t2-sub", ["tool": "Read", "path": "/Users/me/melon/src/auth/session.ts"]),
        ]
        if thinking {
            items.append(item(ord, "t2", "t2-r2", "reasoning", status: "running", streaming: true, start: n - 12_000,
                              ["text": "**Choosing the response**\nThe client retries on 429 if Retry-After is set.\nThe header takes seconds, not a date.\nThe middleware must run before the body parser.\nTests should fake the clock instead of sleeping."]))
        } else {
            items.append(item(ord, "t2", runningCommand, "command_execution", status: "running", start: n - 12_000,
                              ["tool": "Bash", "command": "npm test -- src/server", "cwd": "/Users/me/melon", "output": .string(ansiOut)]))
        }
        return (t, items)
    }

    static func snapshot(seq: Int = 80, thread: JSON, turns: [JSON], items: [JSON], requests: [JSON] = [], live: JSON = .null, queue: [JSON] = []) -> JSON {
        ["kind": "snapshot", "seq": .number(Double(seq)), "thread": thread, "turns": .array(turns), "items": .array(items), "requests": .array(requests),
         "live": live, "queue": .array(queue), "historyCursor": .null]
    }

    private static func queued(_ id: String, _ n: Int, _ text: String, gate: JSON = .null, pos: Double) -> JSON {
        ["turnId": .string(id), "threadId": "r-t1", "ordinal": .number(Double(n)), "origin": "user", "status": "queued", "gate": gate, "queuePos": .number(pos),
         "text": .string(text), "mode": "queue", "providerTurnIds": [], "steers": [], "requestedAt": .number(now())]
    }

    // MARK: A long thread (paging)

    /// `long`: 40 settled turns on Opus 5.5 at XHigh; the snapshot holds the newest 10, older pages come slowly.
    static let longTurns = 40

    private static func longTurn(_ n: Int, base: Double) -> (JSON, [JSON]) {
        let ord = Ord()
        ord.n = n * 10
        let start = base + Double(n) * 600_000
        let id = "t\(n)"
        let ask = "Step \(n): tighten the \(["parser", "renderer", "sync queue", "tab strip", "omnibox"][n % 5]) and check the tests."
        let t = turn(n, ask, start: start, end: start + 90_000)
        let items: [JSON] = [
            item(ord, id, "\(id)-u", "user_message", ["text": .string(ask)]),
            item(ord, id, "\(id)-r", "reasoning", start: start + 1000, end: start + 6000, ["text": "**Reading the code first**\nThe change is local to one module."]),
            item(ord, id, "\(id)-c", "command_execution", ["tool": "Bash", "command": "npm test", "exitCode": 0, "durationMs": 4200, "output": "\u{1B}[32m✓\u{1B}[39m 48 passed"]),
            item(ord, id, "\(id)-a", "assistant_message", ["text": .string("Done with step \(n). The \(["parser", "renderer", "sync queue", "tab strip", "omnibox"][n % 5]) now handles the edge case, and all 48 tests pass.\n\n- Kept the public API as it was.\n- Added one regression test.")]),
        ]
        return (t, items)
    }

    private static let longBase = now() - Double(longTurns + 2) * 600_000

    static func longSnapshot() -> JSON {
        var turns: [JSON] = [], items: [JSON] = []
        for n in (longTurns - 9)...longTurns { let (t, i) = longTurn(n, base: longBase); turns.append(t); items += i }
        var s = snapshot(thread: thread(extra: ["model": "claude-opus-5-5", "effort": "xhigh", "title": "Polish pass"]), turns: turns, items: items)
        if case .object(var o) = s { o["historyCursor"] = .string("o\(longTurns - 9)"); s = .object(o) }
        return s
    }

    /// `agents.historyPage` for the long thread.
    static func longPage(before: String?, maxTurns: Int) -> JSON {
        let first = Int(before?.dropFirst() ?? "") ?? (longTurns + 1)
        let from = max(1, first - max(1, maxTurns))
        guard from < first else { return ["turns": [], "items": [], "requests": [], "cursor": .null] }
        var turns: [JSON] = [], items: [JSON] = []
        for n in from..<first { let (t, i) = longTurn(n, base: longBase); turns.append(t); items += i }
        return ["turns": .array(turns), "items": .array(items), "requests": [], "cursor": from > 1 ? .string("o\(from)") : .null]
    }

    // MARK: A real thread from a file (MELON_DEMO_AGENT=file, MELON_DEMO_THREAD_FILE=<{thread,turns,items}>)

    /// An exported conversation, served as the Core pages it (roughly): the phone's first snapshot (newest turns up to
    /// 4 turns / 80 items / 96 KB, at least one turn), then pages of whole turns. For reproducing a real long thread.
    private static let fileThread: (thread: JSON, turns: [JSON], items: [String: [JSON]])? = {
        guard let path = ProcessInfo.processInfo.environment["MELON_DEMO_THREAD_FILE"],
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let j = try? JSONDecoder().decode(JSON.self, from: data) else { return nil }
        var byTurn: [String: [JSON]] = [:]
        for it in j["items"]?.array ?? [] { if let t = it["turnId"]?.string { byTurn[t, default: []].append(it) } }
        var thread = j["thread"] ?? .null
        if case .object(var o) = thread { o["threadId"] = "r-t1"; o["spaceId"] = "melon"; thread = .object(o) }
        return (thread, j["turns"]?.array ?? [], byTurn)
    }()

    private static func size(_ j: JSON) -> Int { (try? JSONEncoder().encode(j).count) ?? 0 }

    /// The newest turn's last items, held back from the snapshot and sent as live events (`MELON_DEMO_HOLD`, default 40).
    static var fileHeld: [JSON] {
        guard let f = fileThread, let last = f.turns.last?["turnId"]?.string else { return [] }
        let n = Int(ProcessInfo.processInfo.environment["MELON_DEMO_HOLD"] ?? "") ?? 40
        return Array((f.items[last] ?? []).suffix(n))
    }

    private static func fileTurns(_ range: Range<Int>) -> ([JSON], [JSON]) {
        guard let f = fileThread else { return ([], []) }
        let held = Set(fileHeld.compactMap { $0["itemId"]?.string })
        var turns: [JSON] = [], items: [JSON] = []
        for k in range { let t = f.turns[k]; turns.append(t); items += (f.items[t["turnId"]?.string ?? ""] ?? []).filter { !held.contains($0["itemId"]?.string ?? "") } }
        return (turns, items)
    }

    static func fileSnapshot() -> JSON? {
        guard let f = fileThread else { return nil }
        var start = f.turns.count
        var items = 0, bytes = 0
        while start > 0 {
            let its = f.items[f.turns[start - 1]["turnId"]?.string ?? ""] ?? []
            let b = its.reduce(0) { $0 + size($1) }
            if start < f.turns.count, f.turns.count - start >= 4 || items + its.count > 80 || bytes + b > 98_304 { break }
            items += its.count; bytes += b; start -= 1
        }
        let (turns, its) = fileTurns(start..<f.turns.count)
        var s = snapshot(seq: 100, thread: f.thread, turns: turns, items: its)
        if case .object(var o) = s { o["historyCursor"] = start > 0 ? .string("f\(start)") : .null; s = .object(o) }
        return s
    }

    static func filePage(before: String?, maxTurns: Int) -> JSON {
        guard let f = fileThread else { return ["turns": [], "items": [], "requests": [], "cursor": .null] }
        let end = Int(before?.dropFirst() ?? "") ?? f.turns.count
        var start = end, items = 0, bytes = 0
        while start > 0, end - start < max(1, maxTurns) {
            let its = f.items[f.turns[start - 1]["turnId"]?.string ?? ""] ?? []
            let b = its.reduce(0) { $0 + size($1) }
            if start < end, items + its.count > 200 || bytes + b > 512 * 1024 { break }
            items += its.count; bytes += b; start -= 1
        }
        let (turns, its) = fileTurns(start..<end)
        return ["turns": .array(turns), "items": .array(its), "requests": [], "cursor": start > 0 ? .string("f\(start)") : .null]
    }

    // MARK: Scenes

    /// The snapshot for a scene (nil for `legacy`: that scene answers like an older Core).
    static func subscribe(_ scene: String = current) -> JSON? {
        let n = now()
        let ord = Ord()
        let (t1, i1) = settled(ord, start: n - 3_600_000)
        let running: JSON = ["availability": "melon", "sub": "turn_running", "checkedAt": 0]
        switch scene {
        case "legacy":
            return nil
        case "long":
            return longSnapshot()
        case "file":
            return fileSnapshot()
        case "stream":
            return DemoAgentStream.snapshot()
        case "settled":
            // Also: an import still running, and an earlier branch (rewound in Claude Code) folded away.
            let compaction = item(ord, "t1", "t1-compact", "compaction", ["trigger": "auto", "preTokens": 182_000, "postTokens": 41_000])
            let old1 = item(ord, "t1", "t1-old1", "assistant_message", ["text": "The form posts twice because of a double submit handler.", "superseded": true])
            let old2 = item(ord, "t1", "t1-old2", "command_execution", ["command": "git stash", "exitCode": 0, "superseded": true])
            return snapshot(thread: thread(extra: ["importProgress": ["phase": "history", "bytesDone": 31_000_000, "bytesTotal": 74_000_000, "startedAt": .number(n - 8000)]]),
                            turns: [t1], items: i1 + [compaction, old1, old2])
        case "markdown":
            let t2 = turn(2, "Review the rate limit work and tell me what's left.", start: n - 600_000, end: n - 540_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": "Review the rate limit work and tell me what's left."]),
                item(ord, "t2", "t2-read", "file_read", ["tool": "Read", "path": "/Users/me/melon/src/server/limit.ts"]),
                item(ord, "t2", "t2-a", "assistant_message", ["text": .string(richReply)]),
            ]
            return snapshot(thread: thread(), turns: [t1, t2], items: i1 + i2)
        case "images":
            // Images from everywhere: an attached one, a screenshot the agent read, a chart it wrote, a file its reply names.
            let ask = "Here is how it looks now. Make the header match the mockup.\n\n[Attached image: .melon/attachments/1795-mockup.png]"
            let t2 = turn(2, ask, start: n - 300_000, end: n - 180_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": .string(ask)]),
                item(ord, "t2", "t2-read", "file_read", ["tool": "Read", "path": "/tmp/melon/before.png"]),
                item(ord, "t2", "t2-cmd", "command_execution", ["tool": "Bash", "command": "npm run build", "exitCode": 0, "durationMs": 4200]),
                item(ord, "t2", "t2-w", "file_change", ["tool": "Write", "path": "/Users/me/melon/docs/header-chart.png"]),
                item(ord, "t2", "t2-a", "assistant_message", ["text": "Done: the header now uses the mockup's spacing and type. The new screenshot is at `/tmp/melon/after.png`."]),
            ]
            return snapshot(thread: thread(), turns: [t1, t2], items: i1 + i2)
        case "background":
            // The turn ended but two commands and a subagent it started still run: "Waiting on 3 background tasks".
            let t2 = turn(2, "Run the browser suites in the background and tell me when they pass.", start: n - 260_000, end: n - 190_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": "Run the browser suites in the background and tell me when they pass."]),
                item(ord, "t2", "t2-c", "command_execution", ["tool": "Bash", "command": "npm run test:browser", "background": true, "exitCode": 0, "durationMs": 400]),
                item(ord, "t2", "t2-a", "assistant_message", ["text": "Started the browser suites in the background. I'll report back when they finish."]),
            ]
            let bg: JSON = ["since": .number(n - 190_000), "tasks": [["id": "bg9", "kind": "command", "label": "Run the browser suites"],
                                                                    ["id": "bg10", "kind": "command"], ["id": "a1", "kind": "agent", "label": "Watch the flaky tests"]]]
            return snapshot(thread: thread(extra: ["background": bg, "lastTurnStatus": "completed"]), turns: [t1, t2], items: i1 + i2)
        case "thinking":
            let (t2, i2) = working(ord, start: n - 65_000, thinking: true)
            return snapshot(thread: thread(running, extra: ["activeTurnId": "t2"]), turns: [t1, t2], items: i1 + i2,
                            live: ["phase": "thinking", "since": .number(n - 12_000), "thinkingTokens": 1200])
        case "needs":
            var i2 = working(ord, start: n - 65_000).1
            i2.removeLast()   // the command waits for the approval
            let t2 = turn(2, "Now add a **rate limit** to the login route: 5 tries a minute, then a 429 with `Retry-After`.", status: "waiting", start: n - 65_000)
            i2.append(item(ord, "t2", "t2-ask", "approval_request", status: "pending",
                           ["requestId": "req-1", "tool": "Bash", "input": ["command": "npm install express-rate-limit"], "text": "Installs a new dependency"]))
            return snapshot(thread: thread(["availability": "melon", "sub": "waiting_on_you", "checkedAt": 0], extra: ["activeTurnId": "t2"]),
                            turns: [t1, t2], items: i1 + i2,
                            requests: [["requestId": "req-1", "threadId": "r-t1", "turnId": "t2", "itemId": "t2-ask", "kind": "approval", "status": "pending", "resumable": false,
                                        "createdAt": .number(n - 4000), "payload": ["tool": "Bash", "args": ["command": "npm install express-rate-limit"], "reason": "Installs a new dependency"]]],
                            live: ["phase": "waiting_on_you", "since": .number(n - 4000)])
        case "question":
            let t2 = turn(2, "Set up the release workflow.", status: "waiting", start: n - 30_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": "Set up the release workflow."]),
                item(ord, "t2", "t2-read", "file_read", ["tool": "Read", "path": "/Users/me/melon/package.json"]),
                item(ord, "t2", "t2-q", "user_input_request", status: "pending", ["requestId": "req-q", "questions": [
                    ["id": "q1", "header": "Release", "question": "Where should releases be published?", "multiSelect": false, "allowOther": true,
                     "options": [["label": "GitHub Releases", "description": "Tag and attach the build"], ["label": "npm", "description": "Publish the package"]]],
                ]]),
            ]
            return snapshot(thread: thread(["availability": "melon", "sub": "waiting_on_you", "checkedAt": 0], extra: ["activeTurnId": "t2"]),
                            turns: [t1, t2], items: i1 + i2,
                            requests: [["requestId": "req-q", "threadId": "r-t1", "turnId": "t2", "itemId": "t2-q", "kind": "question", "status": "pending", "resumable": false,
                                        "createdAt": .number(n - 3000), "payload": ["questions": [["id": "q1", "header": "Release", "question": "Where should releases be published?",
                                                                                                     "options": [["label": "GitHub Releases", "description": "Tag and attach the build"], ["label": "npm", "description": "Publish the package"]],
                                                                                                     "allowOther": true]]]]],
                            live: ["phase": "waiting_on_you", "since": .number(n - 3000)])
        case "plan":
            let plan = "## Rate limit the login route\n\n1. Add `express-rate-limit` behind a sliding window per user.\n2. Return **429** with `Retry-After` in seconds.\n3. Fake the clock in the tests."
            let t2 = turn(2, "Plan the rate limit first.", status: "waiting", start: n - 40_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": "Plan the rate limit first."]),
                item(ord, "t2", "t2-read", "file_read", ["tool": "Read", "path": "/Users/me/melon/src/server/routes.ts"]),
                item(ord, "t2", "t2-plan", "proposed_plan", ["text": .string(plan), "requestId": "req-p"]),
            ]
            return snapshot(thread: thread(["availability": "melon", "sub": "waiting_on_you", "checkedAt": 0], extra: ["activeTurnId": "t2"]),
                            turns: [t1, t2], items: i1 + i2,
                            requests: [["requestId": "req-p", "threadId": "r-t1", "turnId": "t2", "itemId": "t2-plan", "kind": "plan_review", "status": "pending", "resumable": false,
                                        "createdAt": .number(n - 2000), "payload": ["tool": "ExitPlanMode", "plan": .string(plan)]]],
                            live: ["phase": "waiting_on_you", "since": .number(n - 2000)])
        case "external":
            let ext = turn(2, "also update the README", start: n - 50_000, end: n - 41_000, extra: ["origin": "external", "externalLabel": "Claude Code · Terminal"])
            let i2 = [
                item(ord, "t2", "t2-div", "divider", ["divider": "external", "text": "2 messages added in Claude Code · Terminal"]),
                item(ord, "t2", "t2-u", "user_message", ["text": "also update the README"]),
                item(ord, "t2", "t2-a", "assistant_message", ["text": "Updated the README's **Login** section with the new limits."]),
            ]
            let holder: JSON = ["availability": "running_external", "checkedAt": .number(n),
                                "holder": ["label": "Claude Code · Terminal", "pid": 4242, "since": .number(n - 300_000), "busySince": .number(n - 40_000), "confidence": "certain"]]
            return snapshot(thread: thread(holder), turns: [t1, ext], items: i1 + i2,
                            queue: [queued("q1", 3, "Then bump the version and tag a release.", gate: "external_free", pos: 1)])
        case "queued":
            let (t2, i2) = working(ord, start: n - 65_000)
            let bg = item(ord, "t2", "t2-bg", "background_task", status: "running", start: n - 30_000,
                          ["tool": "Bash", "command": "npm run dev", "background": true, "description": "Dev server", "subagentType": "Background"])
            return snapshot(thread: thread(running, extra: ["activeTurnId": "t2"]), turns: [t1, t2], items: i1 + i2 + [bg],
                            live: ["phase": "tool", "since": .number(n - 10_000)],
                            queue: [queued("q1", 3, "Add the limiter to /signup too.", pos: 1),
                                    queued("q2", 4, "Write a short changelog entry.", gate: "manual", pos: 2)])
        case "paused":
            var (t2, i2) = working(ord, start: n - 400_000)
            t2 = turn(2, "Now add a **rate limit** to the login route: 5 tries a minute, then a 429 with `Retry-After`.", status: "interrupted",
                      start: n - 400_000, end: n - 30_000, extra: ["failure": ["message": "Melon restarted while this was running", "cause": "core_restart"]])
            i2 = i2.map { j in
                guard j["status"]?.string == "running", case .object(var o) = j else { return j }
                o["status"] = "interrupted"; o["streaming"] = false
                return .object(o)
            }
            i2.append(item(ord, "t2", "t2-div", "divider", ["divider": "restart", "text": "Melon restarted while this was running. Nothing was re-run."]))
            i2.append(item(ord, "t2", "t2-err", "error", ["text": "The agent stopped before it finished.", "failure": ["message": "The agent stopped before it finished: Melon restarted."]]))
            return snapshot(thread: thread(extra: ["queuePaused": ["reason": "core_restart", "since": .number(n - 30_000)], "lastTurnStatus": "interrupted"]),
                            turns: [t1, t2], items: i1 + i2,
                            queue: [queued("q1", 3, "Add the limiter to /signup too.", pos: 1), queued("q2", 4, "Write a short changelog entry.", gate: "manual", pos: 2)])
        case "retry":
            let t2 = turn(2, "Summarize what changed this week.", status: "running", start: n - 95_000)
            let i2 = [
                item(ord, "t2", "t2-u", "user_message", ["text": "Summarize what changed this week."]),
                item(ord, "t2", "t2-git", "command_execution", ["tool": "Bash", "command": "git log --since=1.week --oneline", "exitCode": 0, "durationMs": 300, "output": "c1aabe3 Chromium bump skill\n6f481d6 Engine overlay for Chromium 157"]),
                item(ord, "t2", "t2-n", "system_notice", ["notice": "retry", "text": "The API is overloaded. Retrying."]),
            ]
            return snapshot(thread: thread(running, extra: ["activeTurnId": "t2"]), turns: [t1, t2], items: i1 + i2,
                            live: ["phase": "retrying", "since": .number(n - 20_000), "retry": ["attempt": 2, "max": 10, "delayMs": 8000, "why": "Overloaded"]])
        default:
            let (t2, i2) = working(ord, start: n - 65_000)
            return snapshot(thread: thread(running, extra: ["activeTurnId": "t2"]), turns: [t1, t2], items: i1 + i2,
                            live: ["phase": "tool", "since": .number(n - 12_000)])
        }
    }

    /// The running command's output so far (the ring buffer), then a few more lines live.
    static let liveLines = [
        "     → expected 429, got 200\n",
        "   \u{1B}[32m✓\u{1B}[39m returns 429 with Retry-After after 5 tries \u{1B}[2m(retry)\u{1B}[22m\n",
        " \u{1B}[32m✓\u{1B}[39m src/server/login.test.ts \u{1B}[2m(12 tests)\u{1B}[22m 31ms\n",
        "\n \u{1B}[1mTest Files\u{1B}[22m  \u{1B}[32m3 passed\u{1B}[39m (3)\n",
        "      \u{1B}[1mTests\u{1B}[22m  \u{1B}[32m36 passed\u{1B}[39m (36)\n",
    ]
}
