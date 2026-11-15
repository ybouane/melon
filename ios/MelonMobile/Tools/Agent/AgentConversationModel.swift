import Foundation
import Observation
import MelonKit

/// The agent run as a conversation: Core AgentEvents (packages/types/src/agent.ts) folded into display entries, with
/// streaming deltas merged. Loads the durable log (`agents.events`) then follows `agent.event`; a resync after a
/// reconnect fetches only what came after the last seen sequence number, so nothing is duplicated.
///
/// This is the app-side adapter until MelonKit's `AgentConversation` lands; it maps the raw event JSON itself because
/// MelonKit's `AgentItemMapper` doesn't carry deltas, tool args/results, questions or plans yet.
@Observable @MainActor
final class AgentConversationModel {
    struct Question: Hashable, Identifiable {
        struct Option: Hashable { var label: String; var description: String? }
        var id: String
        var header: String?
        var text: String
        var options: [Option]
        var multiSelect: Bool
        var allowOther: Bool
    }

    struct PlanStep: Hashable { var text: String; var status: String }

    enum Kind: Hashable {
        case user(String)
        case assistant(String, streaming: Bool)
        case thinking(String, streaming: Bool)
        case tool(callId: String, name: String, summary: String, result: String?, isError: Bool)
        case permission(requestId: String, tool: String, summary: String, reason: String?)
        case question(requestId: String, questions: [Question])
        case diff(String)
        case plan([PlanStep])
        case notice(String)
    }

    struct Entry: Identifiable, Hashable {
        var id: String
        var kind: Kind
    }

    let ctx: ToolContext
    let runId: String
    private(set) var entries: [Entry] = []
    private(set) var state: String = "done"
    private(set) var title: String?
    private(set) var loaded = false
    private(set) var error: String?
    /// Permission/question requests answered from here (until the run's events catch up).
    private(set) var answered: Set<String> = []
    var sending = false

    @ObservationIgnored private var headSeq = 0
    @ObservationIgnored private var seenSeqs = Set<Int>()
    @ObservationIgnored private var nextLocalId = 0
    /// Live events that arrive before the log is loaded, applied after it so the order holds.
    @ObservationIgnored private var early: [(JSON, Int?)] = []

    init(ctx: ToolContext, runId: String) {
        self.ctx = ctx
        self.runId = runId
    }

    var isBusy: Bool { state == "thinking" || state == "running" }

    /// Requests still waiting for an answer.
    func isPending(_ requestId: String) -> Bool {
        guard !answered.contains(requestId) else { return false }
        return state == "waiting" || state == "running" || state == "thinking"
    }

    // MARK: Loading

    func load() async {
        do {
            if let run = try? await ctx.session.agentRuns(spaceId: ctx.spaceId).first(where: { $0.id == runId }) {
                state = run.state
                title = run.title
            }
            try await fetch(after: 0)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
        loaded = true
        for (e, seq) in early { apply(e, seq: seq) }
        early.removeAll()
    }

    private func fetch(after: Int) async throws {
        let r = try await ctx.session.call("agents.events", ["runId": .string(runId), "afterSeq": .number(Double(after))])
        for e in r["events"]?.array ?? [] {
            apply(e["event"] ?? .null, seq: e["seq"]?.int)
        }
        headSeq = max(headSeq, r["headSeq"]?.int ?? headSeq)
    }

    func listen() async {
        for await e in ctx.session.events() {
            switch e.name {
            case "agent.event" where e.payload["runId"]?.string == runId:
                if loaded { apply(e.payload["event"] ?? .null, seq: e.payload["seq"]?.int) }
                else { early.append((e.payload["event"] ?? .null, e.payload["seq"]?.int)) }
            case "agent.updated" where e.payload["run"]?["id"]?.string == runId:
                if let s = e.payload["run"]?["state"]?.string { state = s }
                if let t = e.payload["run"]?["title"]?.string { title = t }
            case "melon.resync":
                try? await fetch(after: headSeq)
            default:
                break
            }
        }
    }

    // MARK: Actions

    func send(_ text: String) async {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        sending = true
        defer { sending = false }
        do {
            // While a turn runs, queue it (the Core's default) — the desktop shows the same queue.
            try await ctx.session.agentSend(runId: runId, text: t)
        } catch {
            append(.notice("Couldn't send: \(error.localizedDescription)"))
        }
    }

    func interrupt() async {
        do { try await ctx.session.agentInterrupt(runId: runId) } catch { append(.notice(error.localizedDescription)) }
    }

    func decide(_ requestId: String, allow: Bool) async {
        answered.insert(requestId)
        do {
            if allow { try await ctx.session.agentAllow(runId: runId, requestId: requestId) }
            else { try await ctx.session.agentDeny(runId: runId, requestId: requestId) }
        } catch {
            answered.remove(requestId)
            append(.notice(error.localizedDescription))
        }
    }

    func answer(_ requestId: String, answers: [String: [String]]) async {
        answered.insert(requestId)
        let a = JSON.object(answers.mapValues { .array($0.map(JSON.string)) })
        do {
            _ = try await ctx.session.call("agents.permission", ["runId": .string(runId), "requestId": .string(requestId),
                                                                  "decision": ["decision": "allow", "answers": a]])
        } catch {
            answered.remove(requestId)
            append(.notice(error.localizedDescription))
        }
    }

    // MARK: Folding events

    private func append(_ kind: Kind, id: String? = nil) {
        nextLocalId += 1
        entries.append(Entry(id: id ?? "l\(nextLocalId)", kind: kind))
    }

    func apply(_ e: JSON, seq: Int?) {
        if let seq {
            guard seenSeqs.insert(seq).inserted else { return }
            headSeq = max(headSeq, seq)
        }
        let id = seq.map { "s\($0)" }
        switch e["t"]?.string {
        case "message":
            let text = e["text"]?.string ?? ""
            switch e["role"]?.string {
            case "user":
                append(.user(text), id: id)
            case "system":
                if !text.isEmpty { append(.notice(text), id: id) }
            default:
                if let i = entries.lastIndex(where: { if case .assistant(_, true) = $0.kind { true } else { false } }) {
                    entries[i].kind = .assistant(text, streaming: false)
                } else {
                    append(.assistant(text, streaming: false), id: id)
                }
            }
        case "delta":
            let text = e["text"]?.string ?? ""
            if let last = entries.indices.last, case .assistant(let s, true) = entries[last].kind {
                entries[last].kind = .assistant(s + text, streaming: true)
            } else {
                append(.assistant(text, streaming: true), id: id)
            }
        case "thinking":
            let text = e["text"]?.string ?? ""
            if let i = entries.lastIndex(where: { if case .thinking(_, true) = $0.kind { true } else { false } }) {
                entries[i].kind = .thinking(text, streaming: false)
            } else if !text.isEmpty {
                append(.thinking(text, streaming: false), id: id)
            }
        case "thinking_delta":
            let text = e["text"]?.string ?? ""
            if let last = entries.indices.last, case .thinking(let s, true) = entries[last].kind {
                entries[last].kind = .thinking(s + text, streaming: true)
            } else {
                append(.thinking(text, streaming: true), id: id)
            }
        case "tool_call":
            let callId = e["id"]?.string ?? id ?? UUID().uuidString
            let name = e["tool"]?.string ?? e["name"]?.string ?? "Tool"
            append(.tool(callId: callId, name: name, summary: Self.summary(e["args"] ?? e["input"]), result: nil, isError: false), id: id)
        case "tool_result":
            let callId = e["id"]?.string ?? ""
            let text = Self.text(e["result"] ?? e["output"] ?? e["text"])
            let isError = e["isError"]?.bool ?? false
            if let i = entries.lastIndex(where: { if case .tool(callId, _, _, _, _) = $0.kind { true } else { false } }),
               case .tool(_, let name, let summary, _, _) = entries[i].kind {
                entries[i].kind = .tool(callId: callId, name: name, summary: summary, result: text, isError: isError)
            }
        case "permission_request":
            let rid = e["id"]?.string ?? e["requestId"]?.string ?? id ?? ""
            append(.permission(requestId: rid, tool: e["tool"]?.string ?? "Tool", summary: Self.summary(e["args"] ?? e["input"]),
                               reason: e["reason"]?.string), id: id)
        case "question":
            let rid = e["id"]?.string ?? id ?? ""
            let qs = (e["questions"]?.array ?? []).map { q in
                Question(id: q["id"]?.string ?? q["question"]?.string ?? "q", header: q["header"]?.string, text: q["question"]?.string ?? "",
                         options: (q["options"]?.array ?? []).map { Question.Option(label: $0["label"]?.string ?? "", description: $0["description"]?.string) },
                         multiSelect: q["multiSelect"]?.bool ?? false, allowOther: q["allowOther"]?.bool ?? true)
            }
            append(.question(requestId: rid, questions: qs), id: id)
        case "diff":
            let patch = e["diff"]?.string ?? e["patch"]?.string ?? ""
            guard !patch.isEmpty else { return }
            // The diff is cumulative for the turn: replace this turn's previous one.
            let lastUser = entries.lastIndex { if case .user = $0.kind { true } else { false } } ?? -1
            if let i = entries.lastIndex(where: { if case .diff = $0.kind { true } else { false } }), i > lastUser {
                entries[i].kind = .diff(patch)
            } else {
                append(.diff(patch), id: id)
            }
        case "plan":
            let steps = (e["steps"]?.array ?? []).map { PlanStep(text: $0["text"]?.string ?? "", status: $0["status"]?.string ?? "pending") }
            if let i = entries.lastIndex(where: { if case .plan = $0.kind { true } else { false } }) {
                entries[i].kind = .plan(steps)
            } else {
                append(.plan(steps), id: id)
            }
        case "status":
            if let s = e["state"]?.string {
                state = s
                if s == "done" || s == "error" { finishStreaming() }
            }
        default:
            break
        }
    }

    private func finishStreaming() {
        for i in entries.indices {
            if case .assistant(let s, true) = entries[i].kind { entries[i].kind = .assistant(s, streaming: false) }
            if case .thinking(let s, true) = entries[i].kind { entries[i].kind = .thinking(s, streaming: false) }
        }
    }

    static func summary(_ args: JSON?) -> String {
        guard let args else { return "" }
        if let s = args.string { return s }
        for k in ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt"] {
            if let v = args[k]?.string, !v.isEmpty { return v }
        }
        return text(args).prefix(160).replacingOccurrences(of: "\n", with: " ")
    }

    static func text(_ v: JSON?) -> String {
        guard let v else { return "" }
        if let s = v.string { return String(s.prefix(6000)) }
        if let arr = v.array {
            // Content blocks: [{type:"text", text:"…"}]
            let texts = arr.compactMap { $0["text"]?.string }
            if !texts.isEmpty { return String(texts.joined(separator: "\n").prefix(6000)) }
        }
        if let t = v["text"]?.string ?? v["output"]?.string ?? v["stdout"]?.string { return String(t.prefix(6000)) }
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let s = (try? e.encode(v)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        return String(s.prefix(6000))
    }
}
