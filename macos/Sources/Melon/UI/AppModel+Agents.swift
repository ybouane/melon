import Foundation

/// Agent console actions (PLAN.md §7): drive the Core's `agents.*` RPCs and fold the live `agent.event`
/// stream into per-run conversation logs. Kept in an extension so AppModel.swift stays focused on chrome
/// state; the stored `@Published` properties live there.
@MainActor
extension AppModel {

    /// Fetch the selectable models (Claude / Codex / Cursor / OpenCode / Mock) and their availability.
    func loadAgentModels() {
        Task {
            guard let data = try? await client.callRaw("agents.models"),
                  let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return }
            agentModels = arr.map {
                AgentModelOption(id: ($0["id"] as? String) ?? "",
                                 label: ($0["label"] as? String) ?? ($0["id"] as? String) ?? "Model",
                                 harness: ($0["harness"] as? String) ?? "",
                                 available: ($0["available"] as? Bool) ?? false)
            }.filter { !$0.id.isEmpty }
        }
    }

    /// Start an agent for the active Space with `model` + `prompt`. Returns the new run id (and selects it
    /// in the console). The Core sets the working dir to the Space's folder.
    @discardableResult
    func startAgent(model: String, prompt: String) async -> String? {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let spaceId = activeSpaceId else { return nil }
        let params: [String: Any] = [
            "spaceId": spaceId,
            "model": model,
            // cwd is overridden by the Core to the Space folder; "." is a safe placeholder.
            "request": ["cwd": ".", "prompt": trimmed],
        ]
        do {
            let data = try await client.callRaw("agents.start", params: params)
            guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = obj["id"] as? String else { return nil }
            // Seed the log + select the run so the console shows it immediately.
            if agentLog[id] == nil { agentLog[id] = [] }
            agentLog[id]?.append(AgentLogEntry(kind: .message, text: trimmed, role: "user"))
            activeRunId = id
            return id
        } catch {
            NSLog("[Melon] agents.start failed: \(error.localizedDescription)")
            return nil
        }
    }

    /// Approve or deny a tool-permission request emitted by a running agent.
    func respondPermission(runId: String, requestId: String, allow: Bool) {
        let decision: [String: Any] = allow ? ["decision": "allow"] : ["decision": "deny"]
        Task {
            _ = try? await client.callRaw("agents.permission",
                                          params: ["runId": runId, "requestId": requestId, "decision": decision])
        }
        // Mark the matching permission entry resolved so its buttons disappear.
        if var log = agentLog[runId] {
            for i in log.indices where log[i].kind == .permission && log[i].requestId == requestId {
                log[i].resolved = true
            }
            agentLog[runId] = log
        }
    }

    /// Interrupt (terminate) a running agent.
    func interruptAgent(runId: String) {
        Task { _ = try? await client.callRaw("agents.interrupt", params: ["runId": runId]) }
    }

    /// Fold one normalized AgentEvent dict into the run's console log.
    func appendAgentEvent(runId: String, _ event: [String: Any]) {
        guard let t = event["t"] as? String else { return }
        var log = agentLog[runId] ?? []
        switch t {
        case "message":
            let role = (event["role"] as? String) ?? "assistant"
            let text = (event["text"] as? String) ?? ""
            if !text.isEmpty { log.append(AgentLogEntry(kind: .message, text: text, role: role)) }
        case "tool_call":
            let tool = (event["tool"] as? String) ?? "tool"
            log.append(AgentLogEntry(kind: .toolCall, text: Self.describeArgs(event["args"]), tool: tool))
        case "tool_result":
            let isErr = (event["isError"] as? Bool) ?? false
            log.append(AgentLogEntry(kind: .toolResult, text: Self.describeResult(event["result"]), isError: isErr))
        case "permission_request":
            let tool = (event["tool"] as? String) ?? "tool"
            let rid = (event["id"] as? String) ?? ""
            log.append(AgentLogEntry(kind: .permission, text: Self.describeArgs(event["args"]),
                                     tool: tool, requestId: rid))
        case "usage":
            let inp = (event["inputTokens"] as? Int) ?? 0
            let out = (event["outputTokens"] as? Int) ?? 0
            var s = "\(inp) in · \(out) out"
            if let cost = event["costUsd"] as? Double { s += String(format: " · $%.4f", cost) }
            log.append(AgentLogEntry(kind: .usage, text: s))
        case "file_changed":
            let path = (event["path"] as? String) ?? ""
            let kind = (event["kind"] as? String) ?? "modify"
            log.append(AgentLogEntry(kind: .file, text: "\(kind): \(path)"))
        case "status":
            log.append(AgentLogEntry(kind: .status, text: (event["state"] as? String) ?? "", state: event["state"] as? String))
        case "session":
            break   // not surfaced in the console
        default:
            break
        }
        agentLog[runId] = log
    }

    private static func describeArgs(_ args: Any?) -> String {
        guard let args else { return "" }
        if let s = args as? String { return s }
        if let data = try? JSONSerialization.data(withJSONObject: args, options: [.sortedKeys]),
           let s = String(data: data, encoding: .utf8) { return s.count > 400 ? String(s.prefix(400)) + "…" : s }
        return String(describing: args)
    }
    private static func describeResult(_ result: Any?) -> String {
        let s = describeArgs(result)
        return s.count > 300 ? String(s.prefix(300)) + "…" : s
    }
}
