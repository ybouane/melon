import Foundation
import Observation
import MelonKit

/// The agent run as display entries, adapted from MelonKit's `AgentConversation` (which loads the durable log, follows
/// `agent.event`, folds streaming deltas, deduplicates by `seq` and refetches after a resync). This layer only shapes
/// its items for the conversation UI: a tool call carries its result, a turn shows one cumulative diff, plans render as
/// checklists, and the in-progress message is marked as streaming.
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
    let conversation: AgentConversation
    private(set) var started = false
    /// Local failures (a send that didn't go through), shown inline.
    private(set) var notices: [Entry] = []
    var sending = false

    init(ctx: ToolContext, runId: String) {
        self.ctx = ctx
        self.runId = runId
        conversation = AgentConversation(session: ctx.session, runId: runId)
    }

    var state: String { conversation.state ?? "done" }
    var isBusy: Bool { conversation.isWorking }
    var loaded: Bool { started && !conversation.isLoading }
    var error: String? { conversation.error }

    func isPending(_ requestId: String) -> Bool {
        conversation.pendingRequests.contains { item in
            switch item.kind {
            case .permission(let rid, _, _), .question(let rid, _): rid == requestId
            default: false
            }
        }
    }

    // MARK: Lifecycle

    func start() async {
        await conversation.start()
        started = true
    }

    func stop() { conversation.stop() }

    // MARK: Actions

    func send(_ text: String, attachments: [AgentAttachment] = []) async {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !attachments.isEmpty else { return }
        sending = true
        defer { sending = false }
        // While a turn runs it is queued (the Core's default); the desktop shows the same queue.
        do {
            let message = try await AgentAttachment.message(t, with: attachments, session: ctx.session, spaceId: ctx.spaceId)
            try await conversation.send(message)
        } catch { note("Couldn't send: \(error.localizedDescription)") }
    }

    /// The session's model (a change shows at once, before the Core confirms it).
    var modelId: String? { pickedModel ?? conversation.run?.model }
    private var pickedModel: String?

    func setModel(_ id: String) async {
        let before = pickedModel
        pickedModel = id
        do {
            _ = try await ctx.session.call("agents.setModel", ["runId": .string(runId), "model": .string(id)])
        } catch {
            pickedModel = before
            note("Couldn't change the model: \(error.localizedDescription)")
        }
    }

    /// The session's reasoning effort (shown at once; the agent uses it from its next turn).
    var effort: String? { pickedEffort ?? conversation.run?.effort }
    private var pickedEffort: String?

    func setEffort(_ e: String) async {
        let before = pickedEffort
        pickedEffort = e
        do {
            _ = try await ctx.session.call("agents.setEffort", ["runId": .string(runId), "effort": .string(e)])
        } catch {
            pickedEffort = before
            note("Couldn't change the effort: \(error.localizedDescription)")
        }
    }

    func interrupt() async {
        do { try await conversation.interrupt() } catch { note(error.localizedDescription) }
    }

    func decide(_ requestId: String, allow: Bool) async {
        do {
            if allow { try await conversation.allow(requestId: requestId) } else { try await conversation.deny(requestId: requestId) }
        } catch { note(error.localizedDescription) }
    }

    func answer(_ requestId: String, answers: [String: [String]]) async {
        do { try await conversation.answer(requestId: requestId, answers: answers) } catch { note(error.localizedDescription) }
    }

    private func note(_ text: String) {
        notices.append(Entry(id: "n\(notices.count)", kind: .notice(text)))
    }

    // MARK: Shaping

    var entries: [Entry] {
        let items = conversation.items
        let working = conversation.isWorking
        var out: [Entry] = []
        var lastUser = -1
        for (index, item) in items.enumerated() {
            let isLast = index == items.count - 1
            switch item.kind {
            case .message(let role, let text):
                switch role {
                case "user":
                    out.append(Entry(id: item.id, kind: .user(text)))
                    lastUser = out.count - 1
                case "system":
                    if !text.isEmpty { out.append(Entry(id: item.id, kind: .notice(text))) }
                default:
                    out.append(Entry(id: item.id, kind: .assistant(text, streaming: isLast && working)))
                }
            case .thinking(let text):
                guard !text.isEmpty else { continue }
                out.append(Entry(id: item.id, kind: .thinking(text, streaming: isLast && working)))
            case .toolCall(let id, let name, let summary):
                out.append(Entry(id: item.id, kind: .tool(callId: id, name: name, summary: summary, result: nil, isError: false)))
            case .toolResult(let id, let text, let isError):
                if let i = out.lastIndex(where: { if case .tool(id, _, _, _, _) = $0.kind { true } else { false } }),
                   case .tool(_, let name, let summary, _, _) = out[i].kind {
                    out[i].kind = .tool(callId: id, name: name, summary: summary, result: String(text.prefix(8000)), isError: isError)
                }
            case .permission(let rid, let tool, let summary):
                out.append(Entry(id: item.id, kind: .permission(requestId: rid, tool: tool.isEmpty ? "A tool" : tool, summary: summary, reason: nil)))
            case .question(let rid, let text):
                var qs = conversation.questions(for: rid).map { q in
                    Question(id: q.id, header: q.header, text: q.question, options: q.options.map { .init(label: $0.label, description: $0.description) },
                             multiSelect: q.multiSelect, allowOther: q.allowOther || q.options.isEmpty)
                }
                if qs.isEmpty { qs = [Question(id: rid, header: nil, text: text, options: [], multiSelect: false, allowOther: true)] }
                out.append(Entry(id: item.id, kind: .question(requestId: rid, questions: qs)))
            case .diff(_, let patch):
                guard !patch.isEmpty else { continue }
                // The diff is cumulative for the turn: keep only the newest one per turn.
                if let i = out.lastIndex(where: { if case .diff = $0.kind { true } else { false } }), i > lastUser {
                    out[i] = Entry(id: item.id, kind: .diff(patch))
                } else {
                    out.append(Entry(id: item.id, kind: .diff(patch)))
                }
            case .status(let text):
                // Plain run states drive the status line; a plan arrives as checklist lines.
                guard let steps = Self.planSteps(text) else { continue }
                if let i = out.lastIndex(where: { if case .plan = $0.kind { true } else { false } }) {
                    out[i] = Entry(id: item.id, kind: .plan(steps))
                } else {
                    out.append(Entry(id: item.id, kind: .plan(steps)))
                }
            }
        }
        return out + notices
    }

    /// MelonKit renders `plan` events as `[x] / [~] / [ ]` lines in a status item.
    static func planSteps(_ text: String) -> [PlanStep]? {
        let lines = text.split(separator: "\n").map(String.init)
        let steps: [PlanStep] = lines.compactMap { line in
            for (mark, status) in [("[x] ", "completed"), ("[~] ", "in_progress"), ("[ ] ", "pending")] where line.hasPrefix(mark) {
                return PlanStep(text: String(line.dropFirst(mark.count)), status: status)
            }
            return nil
        }
        return steps.isEmpty ? nil : steps
    }
}
