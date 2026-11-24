import Foundation
import Observation
import UIKit
import MelonKit

/// The agent thread as the conversation shows it. MelonKit's `AgentThreadClient` subscribes to the thread (snapshot,
/// replay, live frames; the legacy event log on an older Core) and `AgentPresentation` shapes it into rows, the same
/// rows and wording as the desktop pane (docs/AGENT-SESSIONS.md §16). This layer adds the composer's choices (queue or
/// steer while a turn runs, queue for when it's free while another app holds the session), the banners, the queue and
/// the handoff actions, and local failure notes.
@Observable @MainActor
final class AgentConversationModel {
    /// One question of a question request, as the question card shows it.
    struct Question: Hashable, Identifiable {
        struct Option: Hashable { var label: String; var description: String? }
        var id: String
        var header: String?
        var text: String
        var options: [Option]
        var multiSelect: Bool
        var allowOther: Bool
    }

    let ctx: ToolContext
    let runId: String
    let client: AgentThreadClient
    private(set) var started = false
    /// Local failures (a send that didn't go through), shown above the composer.
    private(set) var note: String?
    var sending = false
    /// Opens another thread in this tab (after Fork now).
    @ObservationIgnored var openThread: (String) -> Void = { _ in }

    /// What Send does while a turn runs: "queue" (default) or "steer"; the Send button's menu offers the other.
    var followUp: String {
        didSet { UserDefaults.standard.set(followUp, forKey: "agent.followUp") }
    }

    init(ctx: ToolContext, runId: String, client: AgentThreadClient? = nil) {
        self.ctx = ctx
        self.runId = runId
        self.client = client ?? AgentThreadClient(session: ctx.session, threadId: runId)
        followUp = UserDefaults.standard.string(forKey: "agent.followUp") ?? "queue"
    }

    // MARK: State

    var view: AgentThreadState { client.view }
    var thread: AgentThreadInfo? { view.thread }
    var rows: [AgentTimelineRow] { AgentPresentation.timeline(view, cwd: thread?.cwd) }
    var queue: [AgentTurn] { view.queue }
    var activeTurn: AgentTurn? { view.activeTurn }
    var isBusy: Bool { activeTurn != nil }
    /// Another app holds the session: messages queue for when it's free (D3).
    var isExternal: Bool { thread?.availability?.isExternal ?? false }
    var loaded: Bool { started && !client.isLoading }
    var error: String? { client.mode == .legacy ? client.legacy.error : client.error }
    var subagents: [AgentThreadItem] { AgentPresentation.liveSubagents(view) }
    var nowLine: (tone: AgentPresentation.NowTone, text: String)? { AgentPresentation.nowLine(view) }
    var hasEarlier: Bool { view.historyCursor != nil }

    var banners: [AgentBanner] {
        [
            AgentPresentation.ownershipBanner(thread?.availability, following: client.following,
                                              queuedForFree: queue.contains { $0.gate == "external_free" },
                                              takeOverArmed: thread?.takeOverArmed ?? false, resumeCommand: client.resumeCommand,
                                              handoff: client.supportsHandoff),
            AgentPresentation.retryBanner(view.live),
            AgentPresentation.pausedBanner(thread, queued: queue.count),
        ].compactMap { $0 }
    }

    /// The placeholder says what Send will do.
    var placeholder: String {
        if isExternal { return "Queue for when it's free" }
        if isBusy { return followUp == "steer" ? "Steer the running turn" : "Queue a follow-up" }
        return "Reply to the agent"
    }

    func isPending(_ requestId: String) -> Bool { view.requests[requestId].map { $0.status == "pending" } ?? true }

    // MARK: Lifecycle

    func start() async {
        await client.start()
        started = true
    }

    func stop() { client.stop() }

    func loadEarlier() async { await client.loadEarlier() }

    // MARK: Sending

    /// Send what's in the composer. `alternate` (the Send menu, ⌘Return) does the other of queue / steer while a turn runs.
    func send(_ text: String, attachments: [AgentAttachment] = [], alternate: Bool = false) async -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !attachments.isEmpty else { return false }
        sending = true
        defer { sending = false }
        let mode: String
        if isExternal { mode = "queue" }
        else if isBusy { mode = alternate ? (followUp == "queue" ? "steer" : "queue") : followUp }
        else { mode = "auto" }
        do {
            let message = try await AgentAttachment.message(t, with: attachments, session: ctx.session, spaceId: ctx.spaceId)
            try await client.dispatch(message, mode: mode, followUp: followUp, targetTurnId: mode == "steer" ? activeTurn?.turnId : nil)
            note = nil
            return true
        } catch {
            note = AgentRPC.code(error) == "native_session_busy"
                ? "This session is open in another app. Queue it for when it's free, or fork it."
                : "Couldn't send: \(error.localizedDescription)"
            return false
        }
    }

    func clearNote() { note = nil }

    // MARK: Queue (§12.2)

    func steerNow(_ turnId: String) async { await run { try await self.client.queue("promote_to_steer", turnId: turnId) } }
    func sendNow(_ turnId: String) async { await run { try await self.client.queue("send_now", turnId: turnId) } }
    func cancelQueued(_ turnId: String) async { await run { try await self.client.queue("cancel", turnId: turnId) } }
    func editQueued(_ turnId: String, text: String) async { await run { try await self.client.queue("edit", turnId: turnId, text: text) } }
    func resumeQueue() async { await run { try await self.client.queue("resume") } }
    var canEditQueue: Bool { client.mode == .v2 }

    /// Move a queued message up or down one place.
    func moveQueued(_ turnId: String, by dir: Int) async {
        let q = queue
        guard let i = q.firstIndex(where: { $0.turnId == turnId }) else { return }
        let before: String? = dir < 0 ? (i > 0 ? q[i - 1].turnId : nil) : (i + 2 < q.count ? q[i + 2].turnId : nil)
        guard dir < 0 ? i > 0 : i < q.count - 1 else { return }
        await run { try await self.client.queue("reorder", turnId: turnId, beforeTurnId: .some(before)) }
    }

    // MARK: Controls

    func interrupt() async { await run { try await self.client.interrupt(turnId: self.activeTurn?.turnId) } }

    func stopTask(_ itemId: String) async { await run { try await self.client.stopTask(itemId: itemId) } }

    func decide(_ requestId: String, allow: Bool) async {
        await run { try await self.client.respond(requestId: requestId, decision: allow ? ["decision": "allow"] : ["decision": "deny"]) }
    }

    func answer(_ requestId: String, answers: [String: [String]]) async {
        let a = JSON.object(answers.mapValues { .array($0.map(JSON.string)) })
        await run { try await self.client.respond(requestId: requestId, decision: ["decision": "allow", "answers": a]) }
    }

    /// Plan review: Build (edits accepted), Build, ask first, or Keep planning with feedback.
    func reviewPlan(_ requestId: String, build: Bool, askFirst: Bool = false, feedback: String? = nil) async {
        let decision: JSON = build
            ? ["decision": "allow", "remember": .bool(!askFirst), "answers": ["mode": [.string(askFirst ? "default" : "acceptEdits")]]]
            : (feedback.map { ["decision": "deny", "reason": .string($0)] } ?? ["decision": "deny"])
        await run { try await self.client.respond(requestId: requestId, decision: decision) }
    }

    func continueTurn() async { await run { try await self.client.continueTurn() } }

    /// A banner's button.
    func perform(_ action: AgentBanner.Action) async {
        switch action {
        case .follow: await client.follow(true)
        case .stopFollowing: await client.follow(false)
        case .queueWhenFree: break   // the composer queues while another app holds the session; the view focuses it
        case .forkNow:
            do {
                if let id = try await client.fork() { openThread(id) }
            } catch { note = "Couldn't fork: \(error.localizedDescription)" }
        case .takeOver: await run { try await self.client.takeOver(arm: true) }
        case .cancelTakeOver: await run { try await self.client.takeOver(arm: false) }
        case .takeBack: await run { try await self.client.takeOver(arm: true) }
        case .copyCommand(let c): UIPasteboard.general.string = c
        case .resumeQueue: await resumeQueue()
        }
    }

    func release() async { await run { try await self.client.release() } }

    // MARK: Model and effort

    var modelId: String? { pickedModel ?? thread?.model }
    private var pickedModel: String?
    var effort: String? { pickedEffort ?? thread?.effort }
    private var pickedEffort: String?
    var provider: String? { thread?.provider }

    func setModel(_ id: String) async {
        let before = pickedModel
        pickedModel = id
        do { try await client.configure(model: id) } catch {
            pickedModel = before
            note = "Couldn't change the model: \(error.localizedDescription)"
        }
    }

    func setEffort(_ e: String) async {
        let before = pickedEffort
        pickedEffort = e
        do { try await client.configure(effort: e) } catch {
            pickedEffort = before
            note = "Couldn't change the effort: \(error.localizedDescription)"
        }
    }

    func output(of item: AgentThreadItem) -> AgentCommandOutput { client.output(of: item) }

    private func run(_ work: @escaping () async throws -> Void) async {
        do { try await work(); note = nil } catch { note = error.localizedDescription }
    }
}
