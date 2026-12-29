import Foundation

/// A Core without `agents.subscribe` (older Melon Servers and Macs stay in the field): its legacy event log, folded by
/// `AgentFolder`, turned into the same thread shape a v2 Core sends, so one conversation view renders both (the desktop
/// pane's `legacy.ts`). The run says what the log can't: whether a turn is running now, when it started, the queue.
public enum AgentLegacyAdapter {
    /// A legacy tool name as the closest v2 item type.
    public static func itemType(tool: String) -> String {
        if tool.hasPrefix("mcp__") { return "mcp_tool" }
        switch AgentPresentation.describeTool(tool, nil).icon {
        case .terminal: return "command_execution"
        case .edit: return "file_change"
        case .file: return "file_read"
        case .search: return "file_search"
        case .globe: return tool.lowercased().contains("search") ? "web_search" : "web_fetch"
        case .agent: return "subagent"
        case .list: return "todo_list"
        case .tool: return "dynamic_tool"
        }
    }

    static let busyStates: Set<String> = ["thinking", "running", "waiting"]

    public static func state(items: [AgentItem], run: AgentRun?, isPending: (String) -> Bool,
                             questions: (String) -> [AgentQuestionPrompt], raw: (String) -> JSON?) -> AgentThreadState {
        // A time the log didn't really carry (0, a missing `ts`) is no time at all: a clock from 1970 reads "498744h".
        let ms = { (d: Date?) -> Double? in d.map { $0.timeIntervalSince1970 * 1000 }.flatMap { $0 > 1e11 ? $0 : nil } }
        let epochMs = { (v: Double?) -> Double? in v.map { $0 > 1e12 ? $0 : $0 * 1000 }.flatMap { $0 > 1e11 ? $0 : nil } }
        var turns: [AgentTurn] = []
        var out: [AgentThreadItem] = []
        var ord = 0
        var turnIndex: Int?

        // Tool results by call id, so a call carries its output and status.
        var results: [String: (text: String, isError: Bool)] = [:]
        for it in items { if case .toolResult(let id, let text, let isError) = it.kind { results[id] = (text, isError) } }

        func openTurn(_ text: String, at: Double?) {
            turns.append(AgentTurn(turnId: "L\(turns.count)", ordinal: turns.count + 1, status: "completed", requestedAt: at, startedAt: at, text: text))
            turnIndex = turns.count - 1
            ord = 0
        }
        func push(_ id: String, _ type: String, _ payload: [String: JSON], status: String = "completed", streaming: Bool = false,
                  at: Double? = nil, nativeId: String? = nil) {
            if turnIndex == nil { openTurn("", at: at) }
            let t = turns[turnIndex!]
            out.append(AgentThreadItem(itemId: "\(t.turnId):\(id)", turnId: t.turnId, ordinal: ord, type: type, status: status, nativeId: nativeId,
                                       streaming: streaming, startedAt: at, payload: AgentItemPayload(.object(payload))))
            ord += 1
        }
        /// Replace the turn's previous item of this type (cumulative diffs, plan updates).
        func replaceLast(_ type: String) {
            guard let t = turnIndex.map({ turns[$0].turnId }) else { return }
            out.removeAll { $0.turnId == t && $0.type == type }
        }

        for (index, item) in items.enumerated() {
            let at = ms(item.at)
            switch item.kind {
            case .message(let role, let text):
                switch role {
                case "user":
                    openTurn(text, at: at)
                    push(item.id, "user_message", ["text": .string(text)], at: at)
                case "system":
                    if !text.isEmpty { push(item.id, "system_notice", ["text": .string(text)], at: at) }
                default:
                    let streaming = index == items.count - 1 && busyStates.contains(run?.state ?? "")
                    push(item.id, "assistant_message", ["text": .string(text)], status: streaming ? "running" : "completed", streaming: streaming, at: at)
                }
            case .thinking(let text):
                guard !text.isEmpty else { continue }
                let streaming = index == items.count - 1 && busyStates.contains(run?.state ?? "")
                push(item.id, "reasoning", ["text": .string(text)], status: streaming ? "running" : "completed", streaming: streaming, at: at)
            case .toolCall(let callId, let name, let summary):
                let type = itemType(tool: name)
                let args = raw(item.id).flatMap { $0["args"] ?? $0["input"] }
                let d = AgentPresentation.describeTool(name, args)
                var p: [String: JSON] = ["tool": .string(name)]
                if let args { p["input"] = args }
                if type == "command_execution" { p["command"] = .string(args.flatMap { AgentPresentation.field($0, "command", "cmd") } ?? summary) }
                if let path = AgentPresentation.field(args, "file_path", "path") { p["path"] = .string(path) }
                if type == "file_change", let path = AgentPresentation.field(args, "file_path", "path") {
                    p["changes"] = [["path": .string(path), "kind": d.verb == "Created" ? "create" : "modify",
                                     "add": .number(Double(d.add ?? 0)), "del": .number(Double(d.del ?? 0))]]
                }
                if type == "subagent" { p["description"] = .string(d.target) }
                if type == "file_search" || type == "web_search" { p["query"] = .string(d.target) }
                if type == "web_fetch" { p["url"] = .string(d.target) }
                if type == "todo_list" { continue }   // the plan arrives as its own event
                let r = results[callId]
                if let r { p["output"] = .string(String(r.text.prefix(64_000))); p["isError"] = .bool(r.isError) }
                let status = r == nil ? (busyStates.contains(run?.state ?? "") ? "running" : "interrupted") : (r!.isError ? "failed" : "completed")
                push(item.id, type, p, status: status, at: at, nativeId: callId)
            case .toolResult:
                continue
            case .permission(let rid, let tool, let summary):
                var p: [String: JSON] = ["requestId": .string(rid), "tool": .string(tool.isEmpty ? L("A tool") : tool)]
                let ev = raw(item.id)
                p["input"] = ev?["args"] ?? .string(summary)
                if let reason = ev?["reason"]?.string { p["text"] = .string(reason) }
                push(item.id, "approval_request", p, status: isPending(rid) ? "pending" : "completed", at: at)
            case .question(let rid, let text):
                var qs = questions(rid)
                if qs.isEmpty { qs = [AgentQuestionPrompt(id: rid, question: text, allowOther: true)] }
                let qj: [JSON] = qs.map { q in
                    var o: [String: JSON] = ["id": .string(q.id), "question": .string(q.question), "multiSelect": .bool(q.multiSelect),
                                             "allowOther": .bool(q.allowOther || q.options.isEmpty), "secret": .bool(q.secret),
                                             "options": .array(q.options.map { o in
                                                 var x: [String: JSON] = ["label": .string(o.label)]
                                                 if let d = o.description { x["description"] = .string(d) }
                                                 return .object(x)
                                             })]
                    if let h = q.header { o["header"] = .string(h) }
                    return .object(o)
                }
                push(item.id, "user_input_request", ["requestId": .string(rid), "questions": .array(qj)], status: isPending(rid) ? "pending" : "completed", at: at)
            case .diff(_, let patch):
                guard !patch.isEmpty else { continue }
                replaceLast("checkpoint")
                push(item.id, "checkpoint", ["diff": .string(patch)], at: at)
            case .status(let text):
                // Plain run states drive the Working row; a plan arrives as checklist lines.
                let ev = raw(item.id)
                let steps: [JSON] = (ev?["steps"]?.array).map { $0.map { s in ["text": s["text"] ?? "", "status": s["status"] ?? "pending"] } }
                    ?? planSteps(text).map { ["text": .string($0.text), "status": .string($0.status)] }
                guard !steps.isEmpty else { continue }
                replaceLast("todo_list")
                var p: [String: JSON] = ["steps": .array(steps)]
                if let e = ev?["explanation"]?.string { p["explanation"] = .string(e) }
                push(item.id, "todo_list", p, at: at)
            }
        }

        var live: AgentLive?
        var info = threadInfo(run)
        if let run, busyStates.contains(run.state) {
            let started = epochMs(run.turnStartedAt) ?? turns.last?.startedAt ?? epochMs(run.startedAt)
            if turns.isEmpty { openTurn("", at: started) }
            let i = turns.count - 1
            turns[i].status = run.state == "waiting" ? "waiting" : "running"
            turns[i].startedAt = started ?? turns[i].startedAt
            turns[i].completedAt = nil
            info?.activeTurnId = turns[i].turnId
            live = AgentLive(phase: run.state == "waiting" ? "waiting_on_you" : run.state == "thinking" ? "thinking" : "tool",
                             since: turns[i].startedAt ?? 0)
        } else if run?.state == "error", !turns.isEmpty {
            turns[turns.count - 1].status = "failed"
        }
        // Settled turns end when the next one starts (the log has no end marker the phone keeps).
        for i in turns.indices where turns[i].completedAt == nil && turns[i].status == "completed" {
            turns[i].completedAt = i + 1 < turns.count ? turns[i + 1].startedAt : epochMs(run?.endedAt)
        }
        for (i, q) in (run?.queued ?? []).enumerated() {
            turns.append(AgentTurn(turnId: "Q\(q.id)", ordinal: 10_000 + i, status: "queued", queuePos: Double(i), requestedAt: q.at, text: q.text))
        }
        return AgentThreadState(thread: info, turns: turns, items: out, live: live)
    }

    static func threadInfo(_ run: AgentRun?) -> AgentThreadInfo? {
        guard let run else { return nil }
        let busy = busyStates.contains(run.state)
        return AgentThreadInfo(threadId: run.id, spaceId: run.spaceId, provider: run.adapter, title: run.title ?? "", cwd: run.cwd,
                               model: run.model, effort: run.effort, permissionMode: run.permissionMode,
                               availability: AgentAvailability(availability: busy ? "melon" : "idle",
                                                               sub: run.state == "waiting" ? "waiting_on_you" : busy ? "turn_running" : "ready"),
                               turnStartedAt: run.turnStartedAt)
    }

    /// `AgentItemMapper` renders `plan` events as `[x] / [~] / [ ]` lines in a status item.
    static func planSteps(_ text: String) -> [AgentTodoStep] {
        text.split(separator: "\n").compactMap { line in
            for (mark, status) in [("[x] ", "completed"), ("[~] ", "in_progress"), ("[ ] ", "pending")] where line.hasPrefix(mark) {
                return AgentTodoStep(text: String(line.dropFirst(mark.count)), status: status)
            }
            return nil
        }
    }
}
