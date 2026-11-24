import Foundation
import Observation

/// Maps one event of the Core's AgentEvent union (packages/types/src/agent.ts) to display items. Streaming deltas map to
/// partial items; `AgentFolder` (used by `agentItems` and `AgentConversation`) folds them into the message they build.
public enum AgentItemMapper {
    public static func items(event e: JSON, seq: Int, ts: Double?) -> [AgentItem] {
        let at = (e["at"]?.number ?? ts).map { Date(timeIntervalSince1970: $0 > 1e12 ? $0 / 1000 : $0) }
        let id = seq > 0 ? "\(seq)" : UUID().uuidString
        func item(_ k: AgentItem.Kind) -> [AgentItem] { [AgentItem(id: id, seq: seq, kind: k, at: at)] }
        switch e["t"]?.string {
        case "message":
            return item(.message(role: e["role"]?.string ?? "assistant", text: e["text"]?.string ?? ""))
        case "delta":
            return item(.message(role: "assistant", text: e["text"]?.string ?? ""))
        case "thinking", "thinking_delta":
            return item(.thinking(text: e["text"]?.string ?? ""))
        case "tool_call":
            let args = e["args"] ?? e["input"]
            return item(.toolCall(id: e["id"]?.string ?? id, name: e["tool"]?.string ?? e["name"]?.string ?? "tool",
                                  summary: args.flatMap(argsSummary) ?? ""))
        case "tool_result":
            return item(.toolResult(id: e["id"]?.string ?? id, text: resultText(e["result"] ?? e["output"]), isError: e["isError"]?.bool ?? false))
        case "permission_request":
            let summary = e["args"].flatMap(argsSummary) ?? e["reason"]?.string ?? e["scope"]?.string ?? ""
            return item(.permission(requestId: e["id"]?.string ?? id, tool: e["tool"]?.string ?? "", summary: summary))
        case "question":
            let qs = (e["questions"]?.array ?? []).compactMap { $0["question"]?.string }
            return item(.question(requestId: e["id"]?.string ?? id, text: qs.isEmpty ? (e["text"]?.string ?? "") : qs.joined(separator: "\n")))
        case "diff":
            let patch = e["diff"]?.string ?? e["patch"]?.string ?? ""
            return item(.diff(path: diffFiles(patch).joined(separator: ", "), patch: patch))
        case "status":
            return item(.status(text: e["state"]?.string ?? e["text"]?.string ?? ""))
        case "plan":
            let steps = (e["steps"]?.array ?? []).map { s -> String in
                let mark = switch s["status"]?.string { case "completed": "[x]"; case "in_progress": "[~]"; default: "[ ]" }
                return "\(mark) \(s["text"]?.string ?? "")"
            }
            return item(.status(text: ([e["explanation"]?.string].compactMap { $0 } + steps).joined(separator: "\n")))
        default:
            return []    // usage, rate_limit, session, file_changed: not conversation items
        }
    }

    /// A one-line summary of tool arguments (`command`, `file_path`, …).
    static func argsSummary(_ input: JSON) -> String? {
        if let s = input.string { return s }
        for k in ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt"] {
            if let v = input[k]?.string { return v }
            if let a = input[k]?.array { return a.compactMap(\.string).joined(separator: " ") }
        }
        if case .object(let o) = input, o.isEmpty { return nil }
        let t = input.text
        return t.count > 200 ? String(t.prefix(200)) + "…" : t
    }

    /// Tool results are strings, MCP-style content arrays (`[{type:"text", text}]`), or arbitrary JSON.
    static func resultText(_ r: JSON?) -> String {
        guard let r else { return "" }
        if let s = r.string { return s }
        if let a = r.array {
            let texts = a.compactMap { $0["text"]?.string ?? $0.string }
            if !texts.isEmpty { return texts.joined(separator: "\n") }
        }
        if let c = r["content"] { return resultText(c) }
        if let o = r["output"]?.string ?? r["stdout"]?.string { return o }
        if case .null = r { return "" }
        return r.text
    }

    static func diffFiles(_ patch: String) -> [String] {
        var out: [String] = []
        for line in patch.split(separator: "\n", omittingEmptySubsequences: true) where line.hasPrefix("diff --git ") {
            if let r = line.range(of: " b/") { out.append(String(line[r.upperBound...])) }
        }
        return out
    }
}

/// One question of a `question` request (Claude's AskUserQuestion, Codex's request_user_input).
public struct AgentQuestionPrompt: Hashable, Sendable, Identifiable {
    public struct Option: Hashable, Sendable {
        public var label: String; public var description: String?
        public init(label: String, description: String? = nil) { self.label = label; self.description = description }
    }
    public var id: String
    public var header: String?
    public var question: String
    public var options: [Option]
    public var multiSelect: Bool
    public var allowOther: Bool
    public var secret: Bool

    public init(id: String, header: String? = nil, question: String, options: [Option] = [], multiSelect: Bool = false, allowOther: Bool = false, secret: Bool = false) {
        self.id = id; self.header = header; self.question = question; self.options = options; self.multiSelect = multiSelect
        self.allowOther = allowOther; self.secret = secret
    }
}

/// Folds a run's ordered events into conversation items: deltas grow the in-progress assistant message (or thinking)
/// and the final `message`/`thinking` replaces what streamed. Deduplicates by `seq`. This is the legacy path (a Core
/// without `agents.subscribe`); `AgentThreadClient` uses it through `AgentLegacyAdapter`.
struct AgentFolder {
    var items: [AgentItem] = []
    var lastSeq = 0
    var pending: [String: AgentItem] = [:]          // open permission / question requests by id
    var questions: [String: [AgentQuestionPrompt]] = [:]
    /// The raw event behind a tool call, request or plan item (by item id): the thread adapter reads its arguments.
    var raw: [String: JSON] = [:]
    private var streamingText: Int?
    private var streamingThinking: Int?

    mutating func apply(event e: JSON, seq: Int, ts: Double?) {
        if seq > 0 {
            if seq <= lastSeq { return }
            lastSeq = seq
        }
        let t = e["t"]?.string ?? ""
        guard let item = AgentItemMapper.items(event: e, seq: seq, ts: ts).first else { return }
        switch t {
        case "delta":
            let d = e["text"]?.string ?? ""
            if let i = streamingText, i < items.count, case .message(let role, let text) = items[i].kind {
                items[i].kind = .message(role: role, text: text + d)
            } else {
                items.append(item)
                streamingText = items.count - 1
            }
        case "thinking_delta":
            let d = e["text"]?.string ?? ""
            if let i = streamingThinking, i < items.count, case .thinking(let text) = items[i].kind {
                items[i].kind = .thinking(text: text + d)
            } else {
                items.append(item)
                streamingThinking = items.count - 1
            }
        case "thinking":
            if let i = streamingThinking, i < items.count { items[i].kind = item.kind } else { items.append(item) }
            streamingThinking = nil
        case "message":
            let role = e["role"]?.string ?? "assistant"
            if role == "assistant", let i = streamingText, i < items.count {
                items[i].kind = item.kind
            } else {
                items.append(item)
            }
            streamingText = nil
            if role == "user" { streamingThinking = nil; pending = [:] }
        default:
            items.append(item)
            if ["tool_call", "permission_request", "question", "plan"].contains(t) { raw[item.id] = e }
            switch item.kind {
            case .permission(let rid, _, _):
                pending[rid] = item
            case .question(let rid, _):
                pending[rid] = item
                questions[rid] = (e["questions"]?.array ?? []).map { q in
                    AgentQuestionPrompt(id: q["id"]?.string ?? "", header: q["header"]?.string, question: q["question"]?.string ?? "",
                                        options: (q["options"]?.array ?? []).map { .init(label: $0["label"]?.string ?? "", description: $0["description"]?.string) },
                                        multiSelect: q["multiSelect"]?.bool ?? false, allowOther: q["allowOther"]?.bool ?? false,
                                        secret: q["secret"]?.bool ?? false)
                }
            case .status(let state) where t == "status" && state != "waiting":
                pending = [:]       // the run moved on: whatever it asked was answered (here or on the desktop)
            default:
                break
            }
        }
    }

    mutating func resolve(_ requestId: String) { pending[requestId] = nil }
}

/// A live agent conversation: the run's durable history (`agents.events`) folded into items, kept current from the
/// `agent.event` bus (deduplicated by `seq`), refetched after a `melon.resync`, with the run's state and open requests.
///
///     let convo = AgentConversation(session: session, runId: tab.runId)
///     await convo.start()            // in .task {}; returns once the history is loaded
///     ... convo.items, convo.run?.state, convo.pendingRequests
///     try await convo.send("Now add tests")
///     convo.stop()                   // in onDisappear
@Observable @MainActor
public final class AgentConversation {
    public let runId: String
    public private(set) var items: [AgentItem] = []
    public private(set) var run: AgentRun? { didSet { revision &+= 1 } }
    /// Bumped whenever the items, the open requests or the run change (a cheap key for derived views).
    public private(set) var revision = 0
    /// Permission and question requests the agent is waiting on (oldest first).
    public private(set) var pendingRequests: [AgentItem] = []
    public private(set) var isLoading = false
    public private(set) var error: String?
    /// The run's state (`thinking`, `running`, `waiting`, `done`, `error`), from `agent.updated` or the latest status event.
    public var state: String? { run?.state ?? lastStatus }
    public var isWorking: Bool { ["thinking", "running"].contains(state ?? "") }

    @ObservationIgnored private let session: RemoteSession
    @ObservationIgnored private var folder = AgentFolder()
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var buffered: [(JSON, Int, Double?)] = []
    private var lastStatus: String?

    public init(session: RemoteSession, runId: String) {
        self.session = session
        self.runId = runId
    }

    /// The question prompts of an open `question` request.
    public func questions(for requestId: String) -> [AgentQuestionPrompt] { folder.questions[requestId] ?? [] }

    /// The raw event behind an item (a tool call's arguments, a request's reason), when it has one.
    public func rawEvent(for itemId: String) -> JSON? { folder.raw[itemId] }

    /// Whether a permission / question request is still open.
    public func isPending(_ requestId: String) -> Bool { folder.pending[requestId] != nil }

    /// Load the history and follow live events. Safe to call again (it refetches what's missing).
    public func start() async {
        if listener == nil {
            let events = session.events()
            listener = Task { [weak self] in
                for await e in events {
                    guard let self else { return }
                    self.receive(e)
                }
            }
        }
        await refetch()
        if run == nil, let r = try? await session.call("agents.list", [:]).array?.first(where: { $0["id"]?.string == runId }) {
            run = try? r.decode(AgentRun.self)
        }
    }

    public func stop() {
        listener?.cancel()
        listener = nil
    }

    private func receive(_ e: RemoteEvent) {
        switch e.name {
        case "agent.event":
            guard e.payload["runId"]?.string == runId, let ev = e.payload["event"] else { return }
            let seq = e.payload["seq"]?.int ?? 0
            if loading { buffered.append((ev, seq, nil)); return }
            apply(ev, seq: seq, ts: nil)
            publish()
        case "agent.updated":
            guard let r = e.payload["run"], r["id"]?.string == runId else { return }
            run = try? r.decode(AgentRun.self)
            if run?.state != "waiting", !folder.pending.isEmpty { folder.pending = [:]; publish() }
        case "melon.resync":
            Task { await self.refetch() }
        default:
            break
        }
    }

    private func apply(_ ev: JSON, seq: Int, ts: Double?) {
        folder.apply(event: ev, seq: seq, ts: ts)
        if ev["t"]?.string == "status", let s = ev["state"]?.string { lastStatus = s }
    }

    private func publish() {
        revision &+= 1
        items = folder.items
        pendingRequests = folder.items.filter { item in
            switch item.kind {
            case .permission(let rid, _, _), .question(let rid, _): folder.pending[rid] != nil
            default: false
            }
        }
    }

    /// Fetch every event after the last one seen (all of them the first time).
    public func refetch() async {
        guard !loading else { return }
        loading = true
        isLoading = items.isEmpty
        defer { loading = false; isLoading = false }
        do {
            let r = try await session.call("agents.events", ["runId": .string(runId), "afterSeq": .number(Double(folder.lastSeq))])
            for e in r["events"]?.array ?? [] { apply(e["event"] ?? .null, seq: e["seq"]?.int ?? 0, ts: e["ts"]?.number) }
            for (ev, seq, ts) in buffered { apply(ev, seq: seq, ts: ts) }
            buffered = []
            error = nil
            publish()
        } catch {
            for (ev, seq, ts) in buffered { apply(ev, seq: seq, ts: ts) }
            buffered = []
            publish()
            self.error = (error as? LocalizedError)?.errorDescription ?? "\(error)"
        }
    }

    // MARK: Actions

    /// A follow-up turn (queued after the running turn by default; `steer` delivers it into the running turn).
    public func send(_ text: String, steer: Bool = false) async throws {
        var p: [String: JSON] = ["runId": .string(runId), "text": .string(text)]
        if steer { p["mode"] = "steer" }
        _ = try await session.call("agents.sendMessage", .object(p))
    }

    public func interrupt() async throws { try await session.agentInterrupt(runId: runId) }

    public func allow(requestId: String) async throws {
        try await session.agentAllow(runId: runId, requestId: requestId)
        folder.resolve(requestId)
        publish()
    }

    public func deny(requestId: String) async throws {
        try await session.agentDeny(runId: runId, requestId: requestId)
        folder.resolve(requestId)
        publish()
    }

    /// Answer any request with a `PermissionDecision` (`{decision: "allow" | "deny", answers?, remember?, reason?}`).
    public func respond(requestId: String, decision: JSON) async throws {
        _ = try await session.call("agents.permission", ["runId": .string(runId), "requestId": .string(requestId), "decision": decision])
        folder.resolve(requestId)
        publish()
    }

    /// Answer a question request: question id → chosen labels / typed text.
    public func answer(requestId: String, answers: [String: [String]]) async throws {
        try await session.agentAnswer(runId: runId, requestId: requestId, answers: answers)
        folder.resolve(requestId)
        publish()
    }
}
