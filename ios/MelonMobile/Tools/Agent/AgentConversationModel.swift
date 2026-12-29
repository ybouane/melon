import Foundation
import Observation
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
    /// The conversation's images, read once each (AgentImages.swift).
    @ObservationIgnored lazy var images = AgentImageLoader(ctx: ctx, runId: runId)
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

    /// The models and the new-thread defaults (what a thread that doesn't say its model or effort uses).
    let catalog: AgentCatalog?

    init(ctx: ToolContext, runId: String, client: AgentThreadClient? = nil, catalog: AgentCatalog? = nil) {
        self.ctx = ctx
        self.runId = runId
        self.catalog = catalog
        self.client = client ?? AgentThreadClient(session: ctx.session, threadId: runId)
        // Opened again later, the conversation shows at once from the phone's copy while it catches up.
        if client == nil { self.client.cacheEnabled = true }
        followUp = UserDefaults.standard.string(forKey: "agent.followUp") ?? "steer"
        observe()
    }

    // MARK: State

    /// The folded thread, for actions and on-demand reads (an open sheet, a subagent's steps). View bodies read `rows`
    /// and `status` instead, so a streamed frame doesn't invalidate everything that looks at the thread.
    var view: AgentThreadState { client.view }

    /// The timeline's rows (the Working and Waiting rows left out: their clocks are in the status line): the newest `visibleTurns` turns
    /// only (a long thread renders its end first and grows upward as it's scrolled). Replaced only when they change.
    private(set) var rows: [AgentTimelineRow] = []
    /// Everything else the conversation shows around the rows; changes far less often than the rows while text streams.
    private(set) var status = Status()

    struct Status: Equatable {
        var thread: AgentThreadInfo?
        var banners: [AgentBanner] = []
        var subagents: [AgentThreadItem] = []
        var queue: [AgentTurn] = []
        var activeTurn: AgentTurn?
        /// No turn runs but background work the agent started still does (the status line says so).
        var background: AgentBackground?
        var nowLine: NowLine?
        var phaseHint: String?
        var lastTurn: AgentTurn?
        var hasEarlier = false
        var loadingEarlier = false
        var loaded = false
        /// Showing the phone's copy while the Core catches it up.
        var refreshing = false
        var error: String?
        var mode: AgentThreadClient.Mode = .pending
    }

    struct NowLine: Equatable {
        var tone: AgentPresentation.NowTone
        var text: String
    }

    /// Recompute `rows` and `status` whenever what they're made of changes (once per batch of live frames), and
    /// publish only what differs.
    private func observe() {
        withObservationTracking { refresh() } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.scheduleRefresh() }
        }
    }

    /// At most ~20 rebuilds a second: a long running turn streams many frames, and each rebuild walks its items.
    @ObservationIgnored private var refreshPending = false
    @ObservationIgnored private var lastRefresh: ContinuousClock.Instant?
    private func scheduleRefresh() {
        guard !refreshPending else { return }
        let gap = Duration.milliseconds(50)
        if let last = lastRefresh, ContinuousClock.now - last < gap {
            refreshPending = true
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: gap)
                self?.refreshPending = false
                self?.observe()
            }
        } else {
            observe()
        }
    }

    /// The follow state last asked for (so a refresh before the call lands doesn't ask again).
    private var followWanted: Bool?

    private func refresh() {
        let v = view
        lastRefresh = .now
        let all = AgentPresentation.timeline(v, cwd: v.thread?.cwd, lastTurns: turnCap.map { min(visibleTurns, max(1, $0)) } ?? visibleTurns)
            .filter { switch $0.kind { case .working, .waiting: false; default: true } }
        // A turn can run for hours with thousands of steps: only the newest rows are rendered, more as the top nears.
        hiddenRows = max(0, all.count - visibleRows)
        let r = hiddenRows > 0 ? Array(all.suffix(visibleRows)) : all
        if r.count != rows.count { PerfProbe.scroll("model rows \(r.count) of \(all.count) turns \(v.timelineTurns.count) visibleTurns \(visibleTurns) cap \(turnCap.map(String.init) ?? "-") cursor \(v.historyCursor ?? "nil") cached \(client.showingCached)") }
        if r != rows { rows = r }
        let queue = v.queue
        var s = Status()
        s.thread = v.thread
        s.queue = queue
        s.activeTurn = v.activeTurn
        s.background = v.activeTurn == nil && v.thread?.background?.tasks.isEmpty == false ? v.thread?.background : nil
        s.subagents = AgentPresentation.liveSubagents(v)
        s.nowLine = AgentPresentation.nowLine(v).map { NowLine(tone: $0.tone, text: $0.text) }
        s.phaseHint = AgentPresentation.phaseHint(v.live)
        s.lastTurn = v.timelineTurns.last
        s.hasEarlier = hiddenRows > 0 || max(0, v.timelineTurns.count - visibleTurns) > 0 || v.historyCursor != nil
        s.loadingEarlier = client.loadingEarlier
        s.loaded = client.showingCached || (started && !client.isLoading)
        s.refreshing = client.showingCached
        s.error = client.mode == .legacy ? client.legacy.error : client.error
        s.mode = client.mode
        s.banners = [
            AgentPresentation.ownershipBanner(v.thread?.availability, resumeCommand: client.resumeCommand, handoff: client.supportsHandoff),
            AgentPresentation.retryBanner(v.live),
            AgentPresentation.pausedBanner(v.thread, queued: queue.count),
        ].compactMap { $0 }
        // A provider that can't fork isn't offered it.
        if let p = v.thread?.provider, p != "claude", p != "codex" {
            for i in s.banners.indices { s.banners[i].buttons.removeAll { $0.action == .forkNow } }
        }
        if s != status { status = s }
        // Open in another app: tail its file so what happens there shows here; sending still works (T3).
        let external = v.thread?.availability?.isExternal ?? false
        if client.supportsHandoff, external != (followWanted ?? client.following) {
            followWanted = external
            Task { await client.follow(external) }
        }
    }

    var thread: AgentThreadInfo? { status.thread }

    /// While an older page comes in: how many turns were here before it (the window doesn't take the page in until the
    /// list is at rest).
    @ObservationIgnored private var turnCap: Int?
    /// How many of the newest turns are rendered.
    private(set) var visibleTurns = AgentConversationModel.turnsPerStep
    static let turnsPerStep = 4
    /// How many of the newest rows of those turns are rendered (a long turn's older steps wait above).
    private(set) var visibleRows = AgentConversationModel.rowsPerStep * 2
    static let rowsPerStep = 30
    /// Rows of the rendered turns not shown yet (above the top).
    @ObservationIgnored private var hiddenRows = 0
    /// Turns loaded but not rendered yet (above the top).
    var hiddenTurns: Int { max(0, view.timelineTurns.count - visibleTurns) }
    var loadingEarlier: Bool { status.loadingEarlier }
    var queue: [AgentTurn] { status.queue }
    var activeTurn: AgentTurn? { status.activeTurn }
    var background: AgentBackground? { status.background }
    var isBusy: Bool { activeTurn != nil }
    var loaded: Bool { status.loaded }
    var error: String? { status.error }
    var subagents: [AgentThreadItem] { status.subagents }
    var nowLine: NowLine? { status.nowLine }
    var hasEarlier: Bool { status.hasEarlier }
    var banners: [AgentBanner] { status.banners }

    /// The placeholder says what Send will do.
    var placeholder: String {
        if isBusy { return followUp == "steer" ? L("Steer the running turn") : L("Queue a follow-up") }
        return L("Reply to the agent")
    }

    /// The line over the composer: needs you, working with its clock, held elsewhere, or cut short (with Continue).
    enum StatusLine: Equatable {
        case needs(String)
        case working(since: Double?, hint: String?)
        case background(AgentBackground)
        case now(external: Bool, String)
        case ended(String, failed: Bool, canContinue: Bool)
        case none
    }

    var statusLine: StatusLine {
        if let line = nowLine, line.tone == .needs { return .needs(line.text) }
        if let turn = activeTurn { return .working(since: turn.startedAt ?? turn.requestedAt, hint: status.phaseHint) }
        if let background { return .background(background) }
        if let line = nowLine { return .now(external: line.tone == .external, line.text) }
        if let last = status.lastTurn, last.status == "interrupted" || last.status == "failed" {
            let failed = last.status == "failed"
            return .ended(last.failure ?? (failed ? L("Stopped with an error") : L("Stopped")), failed: failed, canContinue: status.mode == .v2)
        }
        return .none
    }

    /// Hand the session to its CLI (offered while Melon holds it or nobody does).
    var canContinueInTerminal: Bool {
        client.supportsHandoff && (thread?.availability?.availability == "melon" || thread?.availability?.availability == "idle")
    }

    func isPending(_ requestId: String) -> Bool { view.requests[requestId].map { $0.status == "pending" } ?? true }

    /// Whether a row's request still waits for an answer (from the row itself, so a row's body doesn't read the thread).
    static func pending(_ request: AgentThreadRequest?) -> Bool { request.map { $0.status == "pending" } ?? true }

    // MARK: Lifecycle

    func start() async {
        await client.start()
        started = true
    }

    func stop() { client.stop() }

    /// Scrolled near the top: render more of the turns already here, else fetch the page before them. Returns whether
    /// rows were added above.
    /// `settled` runs right before rows are added: the list waits there until it is at rest (rows added above while a finger
    /// drags or the list coasts aren't anchored, so the conversation jumped thousands of points up under the reader).
    @discardableResult
    func revealEarlier(whenSettled settled: () async -> Void = {}) async -> Bool {
        if hiddenRows > 0 {
            await settled()
            visibleRows += Self.rowsPerStep
            refresh()
            return true
        }
        if hiddenTurns > 0 {
            await settled()
            visibleTurns += min(hiddenTurns, Self.turnsPerStep)
            visibleRows += Self.rowsPerStep
            return true
        }
        guard view.historyCursor != nil, !client.loadingEarlier else { return false }
        let before = view.timelineTurns.count
        // The window counts turns: while the page comes in, it covers only the turns already here, so the page stays out
        // of it until `settled` (a larger window took it in the moment it arrived, mid-drag).
        turnCap = before
        defer { turnCap = nil }
        // The page lands in the state only; it shows once `visibleTurns` grows (after `settled`).
        await client.loadEarlier()
        let added = view.timelineTurns.count - before
        guard added > 0 else { return false }
        await settled()
        turnCap = nil
        visibleTurns = min(visibleTurns, before) + min(added, Self.turnsPerStep)
        visibleRows += Self.rowsPerStep
        return true
    }

    // MARK: Sending

    /// Send what's in the composer. `alternate` (the Send menu, ⌘Return) does the other of queue / steer while a turn runs.
    func send(_ text: String, attachments: [AgentAttachment] = [], alternate: Bool = false) async -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !attachments.isEmpty else { return false }
        sending = true
        defer { sending = false }
        let mode: String
        if isBusy { mode = alternate ? (followUp == "queue" ? "steer" : "queue") : followUp }
        else { mode = "auto" }
        do {
            let message = try await AgentAttachment.message(t, with: attachments, session: ctx.session, spaceId: ctx.spaceId)
            try await client.dispatch(message, mode: mode, followUp: followUp, targetTurnId: mode == "steer" ? activeTurn?.turnId : nil)
            note = nil
            return true
        } catch {
            note = L("Couldn't send: {localizedDescription}", ["localizedDescription": error.localizedDescription])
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

    /// Summarise the conversation to free up its context (Claude's /compact, Codex's compaction).
    func compact() async {
        await run { _ = try await self.ctx.session.call("agents.compact", ["runId": .string(self.runId)]) }
    }
    var canCompact: Bool { (provider == "claude" || provider == "codex") && !isBusy }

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
        case .forkNow: await fork()
        case .takeOver: await run { try await self.client.takeOver(arm: true) }
        case .cancelTakeOver: await run { try await self.client.takeOver(arm: false) }
        case .takeBack: await run { try await self.client.takeOver(arm: true) }
        case .copyCommand(let c): Clipboard.copy(c)
        case .resumeQueue: await resumeQueue()
        }
    }

    /// Only Claude and Codex fork natively.
    var canFork: Bool { client.supportsHandoff && (provider == "claude" || provider == "codex") }

    /// A new session with the conversation up to one reply (the last finished one without `atItemId`), opened here.
    func fork(atItemId: String? = nil) async {
        do {
            if let id = try await client.fork(atItemId: atItemId) { openThread(id) }
        } catch { note = L("Couldn't fork: {localizedDescription}", ["localizedDescription": error.localizedDescription]) }
    }

    func release() async { await run { try await self.client.release() } }

    // MARK: Model and effort

    /// The thread's model and effort as set or last used (on any device); what it doesn't say comes from the defaults
    /// of its provider, never from a fixed level.
    private var configured: AgentModelChoice {
        AgentModelDefaults.forThread(model: thread?.model, effort: thread?.effort, provider: provider,
                                     server: catalog?.defaults ?? [:], phone: catalog?.phone.all ?? [:])
    }
    var modelId: String? { pickedModel ?? configured.model }
    private var pickedModel: String?
    var effort: String? { pickedEffort ?? configured.effort }
    private var pickedEffort: String?
    var provider: String? { thread?.provider }

    func setModel(_ id: String) async {
        let before = pickedModel
        pickedModel = id
        if let provider { catalog?.phone.note(provider: provider, model: id) }
        do { try await client.configure(model: id) } catch {
            pickedModel = before
            note = L("Couldn't change the model: {localizedDescription}", ["localizedDescription": error.localizedDescription])
        }
    }

    func setEffort(_ e: String) async {
        let before = pickedEffort
        pickedEffort = e
        if let provider { catalog?.phone.note(provider: provider, effort: e) }
        do { try await client.configure(effort: e) } catch {
            pickedEffort = before
            note = L("Couldn't change the effort: {localizedDescription}", ["localizedDescription": error.localizedDescription])
        }
    }

    func output(of item: AgentThreadItem) -> AgentCommandOutput { client.output(of: item) }

    private func run(_ work: @escaping () async throws -> Void) async {
        do { try await work(); note = nil } catch { note = error.localizedDescription }
    }
}
