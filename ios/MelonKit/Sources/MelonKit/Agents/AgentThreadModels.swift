import Foundation

// The thread protocol's shapes (packages/types/src/agentThread.ts, docs/AGENT-SESSIONS.md §5, §10, §11), decoded
// leniently from the Core's JSON: a field a newer Core adds is ignored, one an older Core lacks gets its default. Times
// are epoch milliseconds, as the Core sends them.

/// Another process that has the native session loaded (`Holder`).
public struct AgentHolder: Hashable, Sendable {
    public var pid: Int?
    /// "Claude Code · Terminal", "Codex app", "another Melon", …
    public var label: String
    public var cwd: String?
    public var since: Double
    /// When it started its current turn (running_external only).
    public var busySince: Double?
    /// certain | heuristic | unknown
    public var confidence: String

    public init(pid: Int? = nil, label: String, cwd: String? = nil, since: Double = 0, busySince: Double? = nil, confidence: String = "certain") {
        self.pid = pid; self.label = label; self.cwd = cwd; self.since = since; self.busySince = busySince; self.confidence = confidence
    }

    init?(json j: JSON?) {
        guard let j, case .object = j else { return nil }
        self.init(pid: j["pid"]?.int, label: j["label"]?.string ?? L("another app"), cwd: j["cwd"]?.string, since: j["since"]?.number ?? 0,
                  busySince: j["busySince"]?.number, confidence: j["confidence"]?.string ?? "unknown")
    }
}

/// Who has the native session loaded (`AvailabilityState`, §7.1).
public struct AgentAvailability: Hashable, Sendable {
    /// idle | melon | open_external | running_external | released | unavailable
    public var availability: String
    /// ready | turn_running | waiting_on_you (with `melon`)
    public var sub: String?
    public var reason: String?
    public var reasonText: String?
    public var holder: AgentHolder?
    /// §7.5: a Melon turn runs and another process opened the same session.
    public var conflict: AgentHolder?
    public var checkedAt: Double

    public init(availability: String, sub: String? = nil, reason: String? = nil, reasonText: String? = nil,
                holder: AgentHolder? = nil, conflict: AgentHolder? = nil, checkedAt: Double = 0) {
        self.availability = availability; self.sub = sub; self.reason = reason; self.reasonText = reasonText
        self.holder = holder; self.conflict = conflict; self.checkedAt = checkedAt
    }

    init?(json j: JSON?) {
        guard let j, let a = j["availability"]?.string else { return nil }
        self.init(availability: a, sub: j["sub"]?.string, reason: j["reason"]?.string, reasonText: j["reasonText"]?.string,
                  holder: AgentHolder(json: j["holder"]), conflict: AgentHolder(json: j["conflict"]), checkedAt: j["checkedAt"]?.number ?? 0)
    }

    /// Held outside Melon: Melon won't write to it (D3).
    public var isExternal: Bool { availability == "open_external" || availability == "running_external" }
}

/// The queue is held (after a Core restart, a Stop, a usage limit).
public struct AgentQueuePause: Hashable, Sendable {
    /// core_restart | stopped | usage_limit | provider_exited
    public var reason: String
    public var since: Double
    public var resumesAt: Double?
}

/// A background import of the native session's history (`ImportProgress`, WP4).
public struct AgentImportProgress: Hashable, Sendable {
    /// recent | history | subagents | reparse
    public var phase: String
    public var bytesDone: Double
    public var bytesTotal: Double
    public var startedAt: Double
    public var error: String?
    public init(phase: String, bytesDone: Double, bytesTotal: Double, startedAt: Double = 0, error: String? = nil) {
        self.phase = phase; self.bytesDone = bytesDone; self.bytesTotal = bytesTotal; self.startedAt = startedAt; self.error = error
    }
    init?(json j: JSON?) {
        guard let j, let phase = j["phase"]?.string else { return nil }
        self.init(phase: phase, bytesDone: j["bytesDone"]?.number ?? 0, bytesTotal: j["bytesTotal"]?.number ?? 0,
                  startedAt: j["startedAt"]?.number ?? 0, error: j["error"]?.string)
    }
    /// 0…1, nil when the size isn't known.
    public var fraction: Double? { bytesTotal > 0 ? min(1, bytesDone / bytesTotal) : nil }
}

/// A thread (`Thread`): the header, the composer's mode, the ownership banner.
public struct AgentThreadInfo: Hashable, Sendable {
    public var threadId: String
    public var spaceId: String
    public var provider: String
    public var title: String
    public var cwd: String
    public var model: String?
    public var effort: String?
    public var permissionMode: String?
    public var availability: AgentAvailability?
    public var activeTurnId: String?
    public var lastSeq: Int
    public var queuePaused: AgentQueuePause?
    public var takeOverArmed: Bool
    public var releaseAtSettle: Bool
    public var lastTurnStatus: String?
    public var turnStartedAt: Double?
    public var contextTokens: Int?
    public var contextWindow: Int?
    /// The native history is still being imported.
    public var importProgress: AgentImportProgress?
    /// Work the agent started in the background that still runs after its turn ended (nil when there is none).
    public var background: AgentBackground?
    /// What the conversation used (tokens in, from cache, out, reasoning; the cost on an API key).
    public var usage: AgentThreadUsage?
    /// What fills the context window, by part (Claude's categories, Codex's breakdown), when the provider reports it.
    public var contextCategories: [AgentContextPart] = []

    public init(threadId: String, spaceId: String = "", provider: String = "", title: String = "", cwd: String = "",
                model: String? = nil, effort: String? = nil, permissionMode: String? = nil, availability: AgentAvailability? = nil,
                activeTurnId: String? = nil, lastSeq: Int = 0, queuePaused: AgentQueuePause? = nil, takeOverArmed: Bool = false,
                releaseAtSettle: Bool = false, lastTurnStatus: String? = nil, turnStartedAt: Double? = nil,
                contextTokens: Int? = nil, contextWindow: Int? = nil, importProgress: AgentImportProgress? = nil,
                background: AgentBackground? = nil) {
        self.threadId = threadId; self.spaceId = spaceId; self.provider = provider; self.title = title; self.cwd = cwd
        self.model = model; self.effort = effort; self.permissionMode = permissionMode; self.availability = availability
        self.activeTurnId = activeTurnId; self.lastSeq = lastSeq; self.queuePaused = queuePaused; self.takeOverArmed = takeOverArmed
        self.releaseAtSettle = releaseAtSettle; self.lastTurnStatus = lastTurnStatus; self.turnStartedAt = turnStartedAt
        self.contextTokens = contextTokens; self.contextWindow = contextWindow; self.importProgress = importProgress
        self.background = background
    }

    init?(json j: JSON?) {
        guard let j, let id = j["threadId"]?.string else { return nil }
        let pause: AgentQueuePause? = j["queuePaused"].flatMap { p in
            p["reason"]?.string.map { AgentQueuePause(reason: $0, since: p["since"]?.number ?? 0, resumesAt: p["resumesAt"]?.number) }
        }
        self.init(threadId: id, spaceId: j["spaceId"]?.string ?? "", provider: j["provider"]?.string ?? "", title: j["title"]?.string ?? "",
                  cwd: j["cwd"]?.string ?? "", model: j["model"]?.string, effort: j["effort"]?.string,
                  permissionMode: j["permissionMode"]?.string, availability: AgentAvailability(json: j["availability"]),
                  activeTurnId: j["activeTurnId"]?.string, lastSeq: j["lastSeq"]?.int ?? 0, queuePaused: pause,
                  takeOverArmed: j["takeOverArmed"]?.bool ?? false, releaseAtSettle: j["releaseAtSettle"]?.bool ?? false,
                  lastTurnStatus: j["lastTurnStatus"]?.string, turnStartedAt: j["turnStartedAt"]?.number,
                  contextTokens: j["context"]?["tokens"]?.int, contextWindow: j["context"]?["window"]?.int,
                  importProgress: AgentImportProgress(json: j["importProgress"]), background: AgentBackground(json: j["background"]))
        usage = AgentThreadUsage(json: j["usage"])
        contextCategories = (j["context"]?["categories"]?.array ?? []).compactMap { c in
            guard let n = c["name"]?.string, let t = c["tokens"]?.int, t > 0 else { return nil }
            return AgentContextPart(name: n, tokens: t)
        }
    }
}

/// A conversation's token counts as its provider reported them.
public struct AgentThreadUsage: Hashable, Sendable {
    public var input: Int
    public var output: Int
    public var cached: Int?
    public var reasoning: Int?
    public var costUsd: Double?
    init?(json j: JSON?) {
        guard let j, let i = j["inputTokens"]?.int, let o = j["outputTokens"]?.int, i > 0 || o > 0 else { return nil }
        input = i
        output = o
        cached = j["cachedInputTokens"]?.int
        reasoning = j["reasoningTokens"]?.int
        costUsd = j["costUsd"]?.number
    }
}

/// One part of what fills the context window ("System prompt", "Messages", …).
public struct AgentContextPart: Hashable, Sendable, Identifiable {
    public var name: String
    public var tokens: Int
    public var id: String { name }
}

/// Background work an agent started (commands, subagents, monitors) that still runs after its turn ended: the agent comes
/// back when it finishes. Replaced whole on every thread upsert.
public struct AgentBackground: Hashable, Sendable {
    public struct Task: Hashable, Sendable, Identifiable {
        public var id: String
        /// command | agent | monitor | task
        public var kind: String
        /// What it is, in the agent's words ("Run the browser suites").
        public var label: String?
        public init(id: String, kind: String = "task", label: String? = nil) { self.id = id; self.kind = kind; self.label = label }
    }
    public var tasks: [Task]
    /// When the background work started being waited on (ms epoch).
    public var since: Double
    public init(tasks: [Task], since: Double) { self.tasks = tasks; self.since = since }

    /// Nil when there's nothing running (no tasks, or not the expected shape).
    init?(json j: JSON?) {
        guard let j, let list = j["tasks"]?.array else { return nil }
        let tasks = list.compactMap { t -> Task? in
            guard let id = t["id"]?.string ?? t["id"]?.number.map({ String(Int($0)) }) else { return nil }
            let label = t["label"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
            return Task(id: id, kind: t["kind"]?.string ?? "task", label: label?.isEmpty == false ? label : nil)
        }
        guard !tasks.isEmpty else { return nil }
        self.init(tasks: tasks, since: j["since"]?.number ?? 0)
    }
}

/// A steer sent into a running turn: sent → delivered, or unread (it became the next queued message).
public struct AgentSteer: Hashable, Sendable {
    public var uuid: String
    public var text: String
    public var status: String
    public var requeuedAs: String?
}

/// One dispatched message and everything it causes (`Turn`).
public struct AgentTurn: Hashable, Sendable, Identifiable {
    public var turnId: String
    public var ordinal: Int
    /// user | mcp | external | import | continuation
    public var origin: String
    /// queued | starting | running | waiting | interrupting | completed | interrupted | failed | cancelled
    public var status: String
    /// Queued turns: nil (next) | external_free | manual
    public var gate: String?
    public var queuePos: Double?
    public var requestedAt: Double?
    public var startedAt: Double?
    public var completedAt: Double?
    public var text: String
    public var mode: String?
    public var steers: [AgentSteer]
    public var failure: String?
    public var externalLabel: String?
    public var compact: Bool

    public var id: String { turnId }

    public init(turnId: String, ordinal: Int, origin: String = "user", status: String, gate: String? = nil, queuePos: Double? = nil,
                requestedAt: Double? = nil, startedAt: Double? = nil, completedAt: Double? = nil, text: String = "", mode: String? = nil,
                steers: [AgentSteer] = [], failure: String? = nil, externalLabel: String? = nil, compact: Bool = false) {
        self.turnId = turnId; self.ordinal = ordinal; self.origin = origin; self.status = status; self.gate = gate
        self.queuePos = queuePos; self.requestedAt = requestedAt; self.startedAt = startedAt; self.completedAt = completedAt
        self.text = text; self.mode = mode; self.steers = steers; self.failure = failure; self.externalLabel = externalLabel
        self.compact = compact
    }

    init?(json j: JSON?) {
        guard let j, let id = j["turnId"]?.string else { return nil }
        let steers = (j["steers"]?.array ?? []).compactMap { s -> AgentSteer? in
            guard let u = s["uuid"]?.string else { return nil }
            return AgentSteer(uuid: u, text: s["text"]?.string ?? "", status: s["status"]?.string ?? "sent", requeuedAs: s["requeuedAs"]?.string)
        }
        self.init(turnId: id, ordinal: j["ordinal"]?.int ?? 0, origin: j["origin"]?.string ?? "user", status: j["status"]?.string ?? "completed",
                  gate: j["gate"]?.string, queuePos: j["queuePos"]?.number, requestedAt: j["requestedAt"]?.number,
                  startedAt: j["startedAt"]?.number, completedAt: j["completedAt"]?.number, text: j["text"]?.string ?? "",
                  mode: j["mode"]?.string, steers: steers, failure: j["failure"]?["message"]?.string,
                  externalLabel: j["externalLabel"]?.string, compact: j["compact"]?.bool ?? false)
    }

    static let activeStatuses: Set<String> = ["starting", "running", "waiting", "interrupting"]
    public var isActive: Bool { Self.activeStatuses.contains(status) }
}

/// What an item carries (`ItemPayload`): one shape for every item type, kept as the Core sent it, read through typed
/// accessors. `text` is writable (the streamed overlay folds into it).
public struct AgentItemPayload: Hashable, Sendable {
    public var raw: JSON

    public init(_ raw: JSON = [:]) { self.raw = raw }

    public subscript(key: String) -> JSON? { raw[key] }

    public var text: String? {
        get { raw["text"]?.string }
        set {
            guard case .object(var o) = raw else { raw = newValue.map { ["text": .string($0)] } ?? [:]; return }
            o["text"] = newValue.map(JSON.string)
            raw = .object(o)
        }
    }
    public var tool: String? { raw["tool"]?.string }
    public var input: JSON? { raw["input"] }
    public var output: String? { raw["output"]?.string }
    public var outputBytes: Int? { raw["outputBytes"]?.int }
    public var isError: Bool { raw["isError"]?.bool ?? false }
    public var command: String? { raw["command"]?.string }
    public var cwd: String? { raw["cwd"]?.string }
    public var exitCode: Int? { raw["exitCode"]?.int }
    public var durationMs: Double? { raw["durationMs"]?.number }
    public var path: String? { raw["path"]?.string }
    public var changes: [AgentFileChange] { (raw["changes"]?.array ?? []).compactMap(AgentFileChange.init(json:)) }
    public var query: String? { raw["query"]?.string }
    public var url: String? { raw["url"]?.string }
    public var server: String? { raw["server"]?.string }
    public var taskId: String? { raw["taskId"]?.string }
    public var subagentType: String? { raw["subagentType"]?.string }
    public var description: String? { raw["description"]?.string }
    public var summary: String? { raw["summary"]?.string }
    public var tokens: Int? { raw["tokens"]?.int }
    public var toolUses: Int? { raw["toolUses"]?.int }
    public var lastTool: String? { raw["lastTool"]?.string }
    public var elapsedMs: Double? { raw["elapsedMs"]?.number }
    public var background: Bool { raw["background"]?.bool ?? false }
    public var groupLabel: String? { raw["groupLabel"]?.string }
    public var title: String? { raw["title"]?.string }
    public var steps: [AgentTodoStep] {
        (raw["steps"]?.array ?? []).map { AgentTodoStep(text: $0["text"]?.string ?? "", status: $0["status"]?.string ?? "pending") }
    }
    public var explanation: String? { raw["explanation"]?.string }
    public var requestId: String? { raw["requestId"]?.string }
    public var hookName: String? { raw["hook"]?["name"]?.string }
    /** Images a tool returned or looked at: inline data, a stored copy (`agents.media`), or a file on disk. */
    public var images: [AgentImageRef] {
        (raw["images"]?.array ?? []).compactMap { j in
            let r = AgentImageRef(data: j["data"]?.string, ref: j["ref"]?.string, path: j["path"]?.string)
            return r.data == nil && r.ref == nil && r.path == nil ? nil : r
        }
    }
    public var hookEvent: String? { raw["hook"]?["event"]?.string }
    public var hookOutcome: String? { raw["hook"]?["outcome"]?.string }
    public var hookOutput: String? { raw["hook"]?["output"]?.string }
    public var trigger: String? { raw["trigger"]?.string }
    public var preTokens: Int? { raw["preTokens"]?.int }
    public var postTokens: Int? { raw["postTokens"]?.int }
    public var notice: String? { raw["notice"]?.string }
    public var failureMessage: String? { raw["failure"]?["message"]?.string }
    public var diff: String? { raw["diff"]?.string }
    public var checkpoint: String? { raw["checkpoint"]?.string }
    public var divider: String? { raw["divider"]?.string }
    public var steer: AgentSteer? {
        raw["steer"].flatMap { s in s["uuid"]?.string.map { AgentSteer(uuid: $0, text: "", status: s["status"]?.string ?? "sent", requeuedAs: nil) } }
    }
    public var supersededFlag: Bool { raw["superseded"]?.bool ?? false }
    public var questions: [AgentQuestionPrompt] { AgentQuestionPrompt.list(raw["questions"]) }
    /// A question's answers, by question id (or text): the person's reply, or read back from a session file.
    public var answers: [String: [String]]? { AgentQuestionPrompt.answers(raw["answers"]) }
}

public struct AgentFileChange: Hashable, Sendable {
    public var path: String
    /// create | modify | delete | rename
    public var kind: String?
    public var add: Int?
    public var del: Int?
    public init(path: String, kind: String? = nil, add: Int? = nil, del: Int? = nil) { self.path = path; self.kind = kind; self.add = add; self.del = del }
    init?(json j: JSON) {
        guard let p = j["path"]?.string else { return nil }
        self.init(path: p, kind: j["kind"]?.string, add: j["add"]?.int, del: j["del"]?.int)
    }
}

public struct AgentTodoStep: Hashable, Sendable {
    public var text: String
    /// pending | in_progress | completed
    public var status: String
    public init(text: String, status: String) { self.text = text; self.status = status }
}

/// One thing in a turn (`Item`, §10.2).
public struct AgentThreadItem: Hashable, Sendable, Identifiable {
    public var itemId: String
    public var turnId: String
    public var ordinal: Int
    public var parentItemId: String?
    /// user_message | assistant_message | reasoning | command_execution | file_change | … (§10.2)
    public var type: String
    /// pending | running | completed | failed | declined | interrupted
    public var status: String
    public var nativeId: String?
    public var streaming: Bool
    public var startedAt: Double?
    public var completedAt: Double?
    public var payload: AgentItemPayload

    public var id: String { itemId }

    public init(itemId: String, turnId: String, ordinal: Int, parentItemId: String? = nil, type: String, status: String = "completed",
                nativeId: String? = nil, streaming: Bool = false, startedAt: Double? = nil, completedAt: Double? = nil,
                payload: AgentItemPayload = AgentItemPayload()) {
        self.itemId = itemId; self.turnId = turnId; self.ordinal = ordinal; self.parentItemId = parentItemId; self.type = type
        self.status = status; self.nativeId = nativeId; self.streaming = streaming; self.startedAt = startedAt
        self.completedAt = completedAt; self.payload = payload
    }

    init?(json j: JSON?) {
        guard let j, let id = j["itemId"]?.string, let type = j["type"]?.string else { return nil }
        self.init(itemId: id, turnId: j["turnId"]?.string ?? "", ordinal: j["ordinal"]?.int ?? 0, parentItemId: j["parentItemId"]?.string,
                  type: type, status: j["status"]?.string ?? "completed", nativeId: j["nativeId"]?.string,
                  streaming: j["streaming"]?.bool ?? false, startedAt: j["startedAt"]?.number, completedAt: j["completedAt"]?.number,
                  payload: AgentItemPayload(j["payload"] ?? [:]))
    }

    /// Running, waiting, or still streaming.
    public var isActive: Bool { status == "running" || status == "pending" || streaming }

    /// On an earlier branch (Claude `/rewind`, a rewritten native file): shown collapsed as "Earlier attempt".
    public var superseded: Bool { status == "superseded" || payload.supersededFlag }
}

/// An approval, a question or a plan review (`ThreadRequest`).
public struct AgentThreadRequest: Hashable, Sendable, Identifiable {
    public var requestId: String
    public var turnId: String
    public var itemId: String?
    /// approval | question | plan_review | elicitation
    public var kind: String
    /// pending | answered | expired | cancelled
    public var status: String
    public var createdAt: Double
    public var payload: JSON

    public var id: String { requestId }

    public init(requestId: String, turnId: String, itemId: String? = nil, kind: String, status: String = "pending", createdAt: Double = 0, payload: JSON = [:]) {
        self.requestId = requestId; self.turnId = turnId; self.itemId = itemId; self.kind = kind; self.status = status
        self.createdAt = createdAt; self.payload = payload
    }

    init?(json j: JSON?) {
        guard let j, let id = j["requestId"]?.string else { return nil }
        self.init(requestId: id, turnId: j["turnId"]?.string ?? "", itemId: j["itemId"]?.string, kind: j["kind"]?.string ?? "approval",
                  status: j["status"]?.string ?? "pending", createdAt: j["createdAt"]?.number ?? 0, payload: j["payload"] ?? [:])
    }

    public var tool: String? { payload["tool"]?.string }
    public var args: JSON? { payload["args"] }
    public var reason: String? { payload["reason"]?.string }
    public var plan: String? { payload["plan"]?.string }
    public var questions: [AgentQuestionPrompt] { AgentQuestionPrompt.list(payload["questions"]) }
    /// The answers it got (`decision.answers`), and whether it was skipped (`decision.decision` other than allow).
    public var answers: [String: [String]]? { AgentQuestionPrompt.answers(payload["decision"]?["answers"]) }
    public var skipped: Bool { payload["decision"]?["decision"]?.string.map { $0 != "allow" } ?? false }
}

public struct AgentRetry: Hashable, Sendable {
    public var attempt: Int
    public var max: Int?
    public var delayMs: Double?
    public var why: String?
    public init(attempt: Int, max: Int? = nil, delayMs: Double? = nil, why: String? = nil) { self.attempt = attempt; self.max = max; self.delayMs = delayMs; self.why = why }
}

/// The live overlay of a running turn (`ThreadLive`, §10.3).
public struct AgentLive: Hashable, Sendable {
    /// starting | requesting | thinking | streaming | tool | compacting | retrying | waiting_on_you | settling
    public var phase: String
    public var hint: String?
    public var since: Double
    public var retry: AgentRetry?
    public var thinkingTokens: Int?

    public init(phase: String, hint: String? = nil, since: Double = 0, retry: AgentRetry? = nil, thinkingTokens: Int? = nil) {
        self.phase = phase; self.hint = hint; self.since = since; self.retry = retry; self.thinkingTokens = thinkingTokens
    }

    init?(json j: JSON?) {
        guard let j, let phase = j["phase"]?.string else { return nil }
        let retry = j["retry"].flatMap { r in r["attempt"]?.int.map { AgentRetry(attempt: $0, max: r["max"]?.int, delayMs: r["delayMs"]?.number, why: r["why"]?.string) } }
        self.init(phase: phase, hint: j["hint"]?.string, since: j["since"]?.number ?? 0, retry: retry, thinkingTokens: j["thinkingTokens"]?.int)
    }
}

extension AgentQuestionPrompt {
    /// `{ id: ["a", "b"] }` as sent back with a question's answers.
    public static func answers(_ j: JSON?) -> [String: [String]]? {
        guard let o = j?.object, !o.isEmpty else { return nil }
        return o.mapValues { v in v.array?.compactMap(\.string) ?? [] }
    }
    static func list(_ j: JSON?) -> [AgentQuestionPrompt] {
        (j?.array ?? []).map { q in
            AgentQuestionPrompt(id: q["id"]?.string ?? "", header: q["header"]?.string, question: q["question"]?.string ?? "",
                                options: (q["options"]?.array ?? []).map { .init(label: $0["label"]?.string ?? "", description: $0["description"]?.string) },
                                multiSelect: q["multiSelect"]?.bool ?? false, allowOther: q["allowOther"]?.bool ?? false,
                                secret: q["secret"]?.bool ?? false)
        }
    }
}

// MARK: - Stream

/// A committed thread event (§10.1): a full-entity upsert.
public enum AgentThreadEvent: Hashable, Sendable {
    /// The thread projection (merged into what we hold, so a partial one only changes what it carries).
    case thread(JSON)
    case turn(AgentTurn)
    case item(AgentThreadItem)
    case request(AgentThreadRequest)
    case ownership(AgentAvailability)
    case deleted
    /// native_ref.upserted and anything newer: nothing the phone shows.
    case other

    public init(json j: JSON) {
        switch j["type"]?.string {
        case "thread.upserted":
            self = j["thread"].map(Self.thread) ?? .other
        case "turn.upserted": self = AgentTurn(json: j["turn"]).map(Self.turn) ?? .other
        case "item.upserted": self = AgentThreadItem(json: j["item"]).map(Self.item) ?? .other
        case "request.upserted": self = AgentThreadRequest(json: j["request"]).map(Self.request) ?? .other
        case "ownership.changed": self = AgentAvailability(json: j["availability"]).map(Self.ownership) ?? .other
        case "thread.deleted": self = .deleted
        default: self = .other
        }
    }
}

/// A live-only frame (§10.3): not persisted, never replayed.
public enum AgentLiveFrame: Hashable, Sendable {
    /// Streamed text; `from` is the UTF-16 offset (a JavaScript string index) it starts at.
    case append(itemId: String, from: Int, text: String, kind: String)
    case live(AgentLive?)
    case toolProgress(itemId: String, elapsedMs: Double)
    case other

    public init(json j: JSON) {
        switch j["type"]?.string {
        case "item.append":
            guard let id = j["itemId"]?.string else { self = .other; return }
            self = .append(itemId: id, from: j["from"]?.int ?? 0, text: j["text"]?.string ?? "", kind: j["kind"]?.string ?? "text")
        case "thread.live":
            self = .live(AgentLive(json: j["live"]))
        case "tool.progress":
            guard let id = j["itemId"]?.string else { self = .other; return }
            self = .toolProgress(itemId: id, elapsedMs: j["elapsedMs"]?.number ?? 0)
        default:
            self = .other
        }
    }
}

/// What `agents.subscribe` answers: a snapshot, or a bounded replay of what was missed (§11.1).
public enum AgentSubscribeResult: Sendable {
    case snapshot(seq: Int, thread: AgentThreadInfo?, turns: [AgentTurn], items: [AgentThreadItem], requests: [AgentThreadRequest],
                  live: AgentLive?, queue: [AgentTurn], historyCursor: String?)
    /// `live` is nil when the replay didn't say (an older build), `.some(nil)` when no turn runs.
    case replay(events: [(seq: Int, event: AgentThreadEvent)], seq: Int, live: AgentLive??)

    public init?(json j: JSON) {
        switch j["kind"]?.string {
        case "snapshot":
            self = .snapshot(seq: j["seq"]?.int ?? 0, thread: AgentThreadInfo(json: j["thread"]),
                             turns: (j["turns"]?.array ?? []).compactMap(AgentTurn.init(json:)),
                             items: (j["items"]?.array ?? []).compactMap(AgentThreadItem.init(json:)),
                             requests: (j["requests"]?.array ?? []).compactMap(AgentThreadRequest.init(json:)),
                             live: AgentLive(json: j["live"]), queue: (j["queue"]?.array ?? []).compactMap(AgentTurn.init(json:)),
                             historyCursor: j["historyCursor"]?.string)
        case "replay":
            let events = (j["events"]?.array ?? []).compactMap { e -> (seq: Int, event: AgentThreadEvent)? in
                guard let s = e["seq"]?.int else { return nil }
                return (s, AgentThreadEvent(json: e))
            }
            let live: AgentLive?? = j["live"].map { AgentLive(json: $0) }
            self = .replay(events: events, seq: j["seq"]?.int ?? events.map(\.seq).max() ?? 0, live: live)
        default:
            return nil
        }
    }
}

/// What an accepted command returns (`CommandResult`).
public struct AgentCommandResult: Sendable, Hashable {
    public var commandId: String
    public var seq: Int
    public var threadId: String?
    public var turnId: String?
    /// started | queued | steered | cancelled | interrupted | answered | released | armed | noop | …
    public var outcome: String
    public var duplicate: Bool
    /// Release: how to carry the session on in its CLI (run `command` in `cwd`).
    public var resumeCommand: AgentResumeCommand?

    public init(json j: JSON, commandId: String) {
        self.commandId = j["commandId"]?.string ?? commandId
        seq = j["seq"]?.int ?? 0
        threadId = j["threadId"]?.string
        turnId = j["turnId"]?.string
        outcome = j["outcome"]?.string ?? ""
        duplicate = j["duplicate"]?.bool ?? false
        resumeCommand = j["resumeCommand"].flatMap { r in r["command"]?.string.map { AgentResumeCommand(command: $0, cwd: r["cwd"]?.string ?? "") } }
    }
}

public struct AgentResumeCommand: Sendable, Hashable {
    public var command: String
    public var cwd: String
    public init(command: String, cwd: String) { self.command = command; self.cwd = cwd }
}

/// One image in a thread: inline base64 data, a stored copy's name (read with `agents.media`), or a path on the host.
public struct AgentImageRef: Hashable, Sendable {
    public var data: String?
    public var ref: String?
    public var path: String?
    public init(data: String? = nil, ref: String? = nil, path: String? = nil) {
        self.data = data
        self.ref = ref
        self.path = path
    }
    public var label: String { path.map { ($0 as NSString).lastPathComponent } ?? "image" }
    /// Image files the phone can draw (no SVG).
    public static func drawable(_ path: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tiff", "bmp"].contains((path as NSString).pathExtension.lowercased())
    }
    /// The image a step read or wrote, by its path.
    public static func ofStep(type: String, path: String?) -> AgentImageRef? {
        guard let path, drawable(path), type == "file_read" || type == "file_change" else { return nil }
        return AgentImageRef(path: path)
    }
    /// Image files a reply names (`/tmp/shot.png`, `~/Desktop/a.jpg`, `docs/chart.png`) that it doesn't already show as
    /// markdown images; each once, at most 8. Paths without a folder are too vague to look up.
    public static func named(in text: String) -> [String] {
        let shown = Set(matches(#"!\[[^\]]*\]\(([^)\s]+)"#, in: text))
        var out: [String] = []
        for p in matches(#"(?:^|[\s`'"(\[])((?:~|\.{0,2})?/?[\w@.+-]+(?:/[\w@.+ -]*[\w@.+-])*\.(?:png|jpe?g|gif|webp|heic))(?=$|[\s`'"),.:;\]])"#, in: text) {
            guard p.contains("/"), !p.lowercased().hasPrefix("http"), !shown.contains(p), !out.contains(p) else { continue }
            out.append(p)
            if out.count >= 8 { break }
        }
        return out
    }
    private static func matches(_ pattern: String, in text: String) -> [String] {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .anchorsMatchLines]) else { return [] }
        let ns = text as NSString
        return re.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap { m in
            m.numberOfRanges > 1 && m.range(at: 1).location != NSNotFound ? ns.substring(with: m.range(at: 1)) : nil
        }
    }
}
