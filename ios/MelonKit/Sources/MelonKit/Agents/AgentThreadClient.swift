import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Observation

/// How the thread client talks to a Core: which errors are worth retrying, which mean "this Core is older".
public enum AgentRPC {
    /// The Core doesn't know the method: an older Melon Server or Mac, so the client stays on the legacy event log.
    public static func isUnknownMethod(_ error: Error) -> Bool {
        guard case MelonKitError.server(let code, let message) = error else { return false }
        let m = message.lowercased()
        return (code == "not_found" || code == "method_not_found" || code == "internal")
            && (m.contains("no handler for method") || m.contains("unknown method"))
    }

    /// A failure that says nothing about the command itself (the link dropped, the call timed out, the server is still
    /// starting): the same command, with the same `commandId`, can be sent again. The Core's receipt makes that safe.
    public static func isTransient(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        if error is URLError { return true }
        guard let e = error as? MelonKitError else { return false }
        switch e {
        case .offline: return true
        case .server(let code, let message):
            switch code {
            case "deadline_exceeded", "rate_limited": return true
            // `unavailable` is also an agent error (the session can't be resumed): only the server's own start-up counts.
            case "unavailable": return message.contains("still starting")
            default: return false
            }
        default: return false
        }
    }

    /// The typed agent error code of a failed call (`busy`, `native_session_busy`, `conflict`, …).
    public static func code(_ error: Error) -> String? {
        if case MelonKitError.server(let code, _) = error { return code }
        return nil
    }

    /// A fresh idempotency key for one command.
    public static func newCommandId() -> String { "ios-" + UUID().uuidString.lowercased() }
}

/// A live agent thread over the thread protocol (docs/AGENT-SESSIONS.md §11, §12), replacing the phone's own folding of
/// `agents.events`: `agents.subscribe` gives a snapshot or a bounded replay, then `agent.thread` events (deduplicated by
/// seq) and `agent.live` frames fold into `state`; a resubscribe with `afterSeq` after a reconnect or a gap, and from
/// scratch on `agent.resync`; items whose streamed text had a hole are refetched with `agents.items`. Every mutating call
/// carries a `commandId` and is retried with the same id when the link failed under it.
///
/// On a Core without `agents.subscribe`, `mode` becomes `.legacy` and everything goes through the legacy RPCs
/// (`agents.events`, `agents.sendMessage`, `agents.permission`, …), with `state` built by `AgentLegacyAdapter`, so the
/// view is the same either way.
///
///     let client = AgentThreadClient(session: session, threadId: runId)
///     await client.start()          // in .task {}
///     ... client.view, client.mode, client.isLoading
///     try await client.dispatch("Now add tests", mode: "auto")
///     client.stop()                 // in onDisappear
@Observable @MainActor
public final class AgentThreadClient {
    public enum Mode: Sendable, Equatable { case pending, v2, legacy }

    public let threadId: String
    public private(set) var mode: Mode = .pending
    /// The thread as the v2 stream folds it.
    public private(set) var state = AgentThreadState()
    public private(set) var isLoading = true
    /// Showing the conversation as this phone last saw it while the Core catches it up (an "Updating" indicator).
    public private(set) var showingCached = false
    /// Keep the conversation in Caches so it opens at once next time (the app turns it on; tests leave it off).
    @ObservationIgnored public var cacheEnabled = false
    /// The first snapshot a phone asks for: the turns it shows; older ones page in as you scroll up.
    @ObservationIgnored public var firstSnapshot: JSON? = ["turns": 4, "items": 80, "bytes": 98_304]
    @ObservationIgnored private var cache: AgentThreadCache?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    public private(set) var error: String?
    /// Following an external session live (§8).
    public private(set) var following = false
    /// After a release: how to carry the session on in its CLI.
    public private(set) var resumeCommand: AgentResumeCommand?
    /// The legacy conversation (used when the Core is older).
    public let legacy: AgentConversation
    /// The composer's draft: kept on the phone, shared through the Core when it can.
    public let draft: AgentDraftSync
    /// An older page of history is on its way.
    public private(set) var loadingEarlier = false

    /// The state the view renders: the v2 fold, or the legacy log in the same shape.
    public var view: AgentThreadState {
        guard mode == .legacy else { return state }
        let rev = legacy.revision
        if let c = legacyCache, c.rev == rev { return c.state }
        let s = AgentLegacyAdapter.state(items: legacy.items, run: legacy.run, isPending: legacy.isPending,
                                         questions: legacy.questions(for:), raw: legacy.rawEvent(for:))
        legacyCache = (rev, s)
        return s
    }
    @ObservationIgnored private var legacyCache: (rev: Int, state: AgentThreadState)?

    /// Handoff (Follow, Fork, Take over, Release) needs the thread protocol.
    public var supportsHandoff: Bool { mode == .v2 }

    @ObservationIgnored let session: RemoteSession
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var subscribing = false
    @ObservationIgnored private var again: Int?? = nil
    @ObservationIgnored private var buffer: [Buffered] = []
    @ObservationIgnored private var fetching = Set<String>()
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var started = false
    @ObservationIgnored var makeCommandId: () -> String = AgentRPC.newCommandId
    /// Waits between retries of a command whose link failed (then it gives up and throws).
    @ObservationIgnored var commandRetryDelays: [Duration] = [.milliseconds(400), .milliseconds(1200), .seconds(3)]

    private enum Buffered { case event(Int, AgentThreadEvent), live(AgentLiveFrame) }

    /// Live events are applied at most this often (a burst of `item.append` frames lands as one change, so the view
    /// re-renders once per batch instead of once per frame). The first event after a quiet spell applies at once.
    @ObservationIgnored public var coalesceInterval: Duration = .milliseconds(33)
    /// Received while subscribed, waiting for the next batch.
    @ObservationIgnored private var pending: [Buffered] = []
    @ObservationIgnored private var flushTask: Task<Void, Never>?
    @ObservationIgnored private var lastFlush: ContinuousClock.Instant?
    /// How many batches were applied (tests, measurements).
    @ObservationIgnored public private(set) var batches = 0

    public init(session: RemoteSession, threadId: String, drafts: AgentDraftStore = AgentDraftStore()) {
        self.session = session
        self.threadId = threadId
        legacy = AgentConversation(session: session, runId: threadId)
        draft = AgentDraftSync(threadId: threadId, session: session, store: drafts)
    }

    // MARK: Lifecycle

    /// Subscribe and follow live events. Safe to call again (it catches up from the last seq).
    public func start() async {
        started = true
        if listener == nil {
            let events = session.events()
            listener = Task { [weak self] in
                for await e in events {
                    guard let self else { return }
                    self.receive(e)
                }
            }
        }
        if mode == .legacy {
            await legacy.start()
            isLoading = false
            return
        }
        if cacheEnabled, state.seq == 0, cache == nil { await restoreCache() }
        await subscribe(after: state.seq > 0 ? state.seq : nil)
    }

    // MARK: Cache

    /// Show what was cached right away; the subscribe that follows asks only for what changed since.
    private func restoreCache() async {
        guard let c = await AgentThreadCache.load(environmentId: session.environmentId, threadId: threadId),
              c.events.count <= AgentThreadCache.maxEvents,
              let snap = c.restorable, state.seq == 0 else { return }
        // Let the "Loading conversation…" spinner draw before the replay takes the main thread.
        await Task.yield()
        state.apply(snap)
        for e in c.events {
            if let seq = e["seq"]?.int { _ = state.apply(AgentThreadEvent(json: e), seq: seq) }
        }
        cache = c
        if !state.timelineTurns.isEmpty || state.thread != nil { showingCached = true }
    }

    private func cacheSnapshot(_ r: JSON) {
        guard cacheEnabled else { return }
        cache = AgentThreadCache(snapshot: r, events: [])
        scheduleSave()
    }

    private func cacheEvents(_ events: [JSON]) {
        guard cacheEnabled, var c = cache, !events.isEmpty else { return }
        c.events += events
        if c.events.count > AgentThreadCache.maxEvents {
            // Too much to replay quickly: start again from the next snapshot.
            cache = nil
            AgentThreadCache.remove(environmentId: session.environmentId, threadId: threadId)
            return
        }
        cache = c
        scheduleSave()
    }

    /// Written a moment after the last change (and when the conversation closes).
    private func scheduleSave() {
        guard saveTask == nil else { return }
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard let self, !Task.isCancelled else { return }
            self.saveTask = nil
            self.saveCache()
        }
    }

    private func saveCache() {
        guard cacheEnabled else { return }
        if state.deleted { AgentThreadCache.remove(environmentId: session.environmentId, threadId: threadId); return }
        if let cache { AgentThreadCache.save(cache, environmentId: session.environmentId, threadId: threadId) }
    }

    // MARK: Presence

    /// Working in this session: the screen shows it and a finger touched it in the last five minutes. The Core counts it
    /// as read on every device and keeps the others quiet (no notification) while the heartbeat is fresh.
    nonisolated public static let idleLimit: TimeInterval = 5 * 60
    private var inForeground = false
    private var lastTouch: Date?
    private var presenceSent = false
    private var presenceTask: Task<Void, Never>?

    /// Whether someone is working here at `now` (the rule the heartbeat follows).
    nonisolated public static func isWorking(foreground: Bool, lastTouch: Date?, now: Date) -> Bool {
        guard foreground, let lastTouch else { return false }
        return now.timeIntervalSince(lastTouch) < idleLimit
    }

    /// The conversation is on screen (the app active, this tab in front), or isn't.
    public func setForeground(_ on: Bool) {
        inForeground = on
        if on, lastTouch == nil { lastTouch = Date() }   // it was just opened
        if on { startPresence() } else { stopPresence() }
    }

    /// A touch or scroll in the conversation.
    public func touched() {
        let first = lastTouch == nil || !presenceSent
        lastTouch = Date()
        if first, inForeground { Task { await beat() } }
    }

    private func startPresence() {
        guard presenceTask == nil else { return }
        presenceTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.beat()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    private func stopPresence() {
        presenceTask?.cancel()
        presenceTask = nil
        if presenceSent { presenceSent = false; say(false) }
    }

    private func beat() async {
        guard mode == .v2 else { return }
        let working = Self.isWorking(foreground: inForeground, lastTouch: lastTouch, now: Date())
        if working { presenceSent = true; say(true) }
        else if presenceSent { presenceSent = false; say(false) }
    }

    private func say(_ on: Bool) {
        let s = session, id = threadId
        Task { _ = try? await s.call("agents.present", ["threadId": .string(id), "active": .bool(on)]) }
    }

    public func stop() {
        stopPresence()
        started = false
        flushPending()
        saveTask?.cancel()
        saveTask = nil
        saveCache()
        listener?.cancel()
        listener = nil
        retryTask?.cancel()
        retryTask = nil
        if mode == .v2 {
            let s = session, id = threadId, method = following ? "agents.unfollow" : "agents.unsubscribe"
            Task { _ = try? await s.call(method, ["threadId": .string(id)]) }
        }
        legacy.stop()
    }

    /// `agents.subscribe` (or `agents.follow`): a snapshot, or a replay after `after`. Live frames that arrive meanwhile
    /// are held, then applied with the seq dedupe (so a replay older than a live event isn't skipped).
    func subscribe(after: Int?, method: String = "agents.subscribe") async {
        if subscribing { again = .some(after); return }
        subscribing = true
        flushPending()
        ready = false
        defer { subscribing = false }
        var p: [String: JSON] = ["threadId": .string(threadId)]
        if let after, after > 0 { p["afterSeq"] = .number(Double(after)) }
        if let firstSnapshot { p["snapshot"] = firstSnapshot }
        do {
            let r = try await session.call(method, .object(p))
            guard let result = AgentSubscribeResult(json: r) else { throw MelonKitError.protocolError(L("The agent stream answered in a shape this app doesn't know.")) }
            mode = .v2
            state.apply(result)
            ready = true
            switch result {
            case .snapshot:
                cacheSnapshot(r)
                Task { await completePartialTurn() }
            case .replay:
                cacheEvents(r["events"]?.array ?? [])
                Task { await completePartialTurn() }
            }
            showingCached = false
            // The shared draft: in the snapshot (a Core with drafts), else asked for (a replay doesn't carry it).
            if case .object(let o) = r, o["kind"]?.string == "snapshot", let d = o["draft"] { draft.receive(json: d) }
            else { Task { await draft.fetch() } }
            for b in buffer {
                switch b {
                case .event(let seq, let e): state.apply(e, seq: seq)
                case .live(let f): state.apply(f)
                }
            }
            buffer = []
            isLoading = false
            error = nil
            refetchStale()
        } catch {
            if AgentRPC.isUnknownMethod(error) {
                mode = .legacy
                draft.localOnly()
                buffer = []
                await legacy.start()
                isLoading = false
                return
            }
            isLoading = false
            self.error = (error as? LocalizedError)?.errorDescription ?? "\(error)"
            scheduleRetry()
        }
        if let next = again {
            again = nil
            await subscribe(after: next ?? (state.seq > 0 ? state.seq : nil))
        }
    }

    /// Try the subscription again a little later (the link is down, the server is starting).
    private func scheduleRetry() {
        guard started, retryTask == nil else { return }
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, !Task.isCancelled else { return }
            self.retryTask = nil
            guard self.started, !self.ready, self.mode != .legacy else { return }
            await self.subscribe(after: self.state.seq > 0 ? self.state.seq : nil)
        }
    }

    func receive(_ e: RemoteEvent) {
        switch e.name {
        case "agent.thread":
            guard e.payload["threadId"]?.string == threadId, let ev = e.payload["event"] else { return }
            let seq = e.payload["seq"]?.int ?? ev["seq"]?.int ?? 0
            let event = AgentThreadEvent(json: ev)
            if cache != nil, case .object(var o) = ev {
                o["seq"] = .number(Double(seq))
                cacheEvents([.object(o)])
            }
            if !ready { buffer.append(.event(seq, event)); trimBuffer(); return }
            enqueue(.event(seq, event))
        case "agent.live":
            guard e.payload["threadId"]?.string == threadId, let f = e.payload["frame"] else { return }
            let frame = AgentLiveFrame(json: f)
            if !ready { buffer.append(.live(frame)); trimBuffer(); return }
            enqueue(.live(frame))
        case "agent.draft":
            guard e.payload["threadId"]?.string == threadId, mode == .v2 else { return }
            draft.receive(text: e.payload["text"]?.string ?? "", rev: e.payload["rev"]?.int ?? 0)
        case "agent.resync":
            // The Core dropped this subscription (it fell too far behind): start over from a snapshot.
            guard e.payload["threadId"]?.string == threadId, mode == .v2 else { return }
            Task { await self.subscribe(after: nil) }
        case "melon.resync", "melon.reconnected":
            // A new link (its subscriptions are gone) or a gap in the event stream: replay what was missed.
            guard mode == .v2 || (mode == .pending && error != nil) else { return }
            Task { await self.subscribe(after: self.state.seq > 0 ? self.state.seq : nil, method: self.following ? "agents.follow" : "agents.subscribe") }
        default:
            break
        }
    }

    /// Hold a live event for the next batch (or apply it now when nothing was applied for a while).
    private func enqueue(_ b: Buffered) {
        pending.append(b)
        guard flushTask == nil else { return }
        let clock = ContinuousClock()
        let wait = lastFlush.map { coalesceInterval - (clock.now - $0) } ?? .zero
        if wait <= .zero { flushPending(); return }
        flushTask = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled else { return }
            self?.flushTask = nil
            self?.flushPending()
        }
    }

    /// Apply what's waiting, in arrival order, as one change.
    func flushPending() {
        flushTask?.cancel()
        flushTask = nil
        guard !pending.isEmpty else { return }
        let batch = pending
        pending = []
        lastFlush = ContinuousClock().now
        batches += 1
        for b in batch {
            switch b {
            case .event(let seq, let e): state.apply(e, seq: seq)
            case .live(let f): state.apply(f)
            }
        }
        if !state.stale.isEmpty { refetchStale() }
    }

    /// The Core bounds what it buffers for a slow client; so does the phone while a subscribe is on its way.
    private func trimBuffer() {
        if buffer.count > 4000 { buffer.removeFirst(buffer.count - 4000) }
    }

    /// Streamed text with a hole in it: fetch those items whole.
    func refetchStale() {
        let want = state.stale.filter { !fetching.contains($0) }
        guard mode == .v2, !want.isEmpty else { return }
        var byTurn: [String: [String]] = [:]
        for id in want {
            guard let turn = state.items[id]?.turnId ?? state.thread?.activeTurnId ?? state.activeTurn?.turnId else { continue }
            byTurn[turn, default: []].append(id)
        }
        for (turnId, ids) in byTurn {
            ids.forEach { fetching.insert($0) }
            Task {
                defer { ids.forEach { self.fetching.remove($0) } }
                let p: JSON = ["threadId": .string(threadId), "turnId": .string(turnId), "itemIds": .array(ids.map(JSON.string))]
                guard let r = try? await session.call("agents.items", p) else { return }
                let items = (r.array ?? []).compactMap(AgentThreadItem.init(json:))
                state.apply(items: items)
            }
        }
    }

    /// Older turns (§11.2). One page at a time; a failed page is asked for again on the next call.
    /// A turn only partly here (the snapshot carries the newest part of a turn too big for it): page in the rest now, so
    /// the turn on screen is whole (its steers, its work summary), as on the Mac.
    func completePartialTurn() async {
        for _ in 0..<6 {
            guard let c = state.historyCursor, c.range(of: #"~\d+$"#, options: .regularExpression) != nil else { return }
            await loadEarlier(maxTurns: 1)
            guard state.historyCursor != c else { return }
        }
    }

    public func loadEarlier(maxTurns: Int = 6) async {
        guard mode == .v2, !loadingEarlier, let cursor = state.historyCursor else { return }
        loadingEarlier = true
        defer { loadingEarlier = false }
        guard let r = try? await session.call("agents.historyPage", ["threadId": .string(threadId), "before": .string(cursor),
                                                                    "maxTurns": .number(Double(maxTurns))]),
              state.historyCursor == cursor else { return }
        state.apply(history: (r["turns"]?.array ?? []).compactMap(AgentTurn.init(json:)),
                    items: (r["items"]?.array ?? []).compactMap(AgentThreadItem.init(json:)),
                    requests: (r["requests"]?.array ?? []).compactMap(AgentThreadRequest.init(json:)),
                    cursor: r["cursor"]?.string)
    }

    // MARK: Commands (§12)

    /// A mutating call with its idempotency key. A failure of the link (not of the command) is retried with the same
    /// `commandId`, so the Core's receipt returns the first result instead of acting twice.
    @discardableResult
    public func command(_ method: String, _ params: [String: JSON]) async throws -> AgentCommandResult {
        let commandId = makeCommandId()
        var p = params
        p["commandId"] = .string(commandId)
        p["threadId"] = p["threadId"] ?? .string(threadId)
        var attempt = 0
        while true {
            do {
                let r = try await session.call(method, .object(p))
                return AgentCommandResult(json: r, commandId: commandId)
            } catch {
                guard AgentRPC.isTransient(error), attempt < commandRetryDelays.count else { throw error }
                try await Task.sleep(for: commandRetryDelays[attempt])
                attempt += 1
            }
        }
    }

    /// Send a message (§12.1). `mode`: auto (start, or the follow-up behaviour while a turn runs) | start | queue | steer |
    /// restart | defer. `followUp`: what `auto` does while a turn runs (queue by default).
    @discardableResult
    public func dispatch(_ text: String, mode dispatchMode: String = "auto", followUp: String? = nil, targetTurnId: String? = nil) async throws -> AgentCommandResult? {
        if mode == .legacy {
            var p: [String: JSON] = ["runId": .string(threadId), "text": .string(text)]
            let busy = legacy.isWorking
            if dispatchMode == "steer" || (dispatchMode == "auto" && busy && followUp == "steer") { p["mode"] = "steer" }
            _ = try await session.call("agents.sendMessage", .object(p))
            return nil
        }
        var p: [String: JSON] = ["text": .string(text), "mode": .string(dispatchMode)]
        if let followUp { p["followUp"] = .string(followUp) }
        if let targetTurnId { p["targetTurnId"] = .string(targetTurnId) }
        return try await command("agents.dispatch", p)
    }

    /// Queued messages (§12.2): edit | cancel | reorder | promote_to_steer | send_now | resume.
    public func queue(_ action: String, turnId: String? = nil, text: String? = nil, beforeTurnId: String?? = nil) async throws {
        if mode == .legacy {
            // The legacy queue lives on the run: remove, or send into the running turn.
            guard let turnId, action == "cancel" || action == "promote_to_steer" else {
                throw MelonKitError.notImplemented(L("Changing the queue on this computer's Melon"))
            }
            let id = turnId.hasPrefix("Q") ? String(turnId.dropFirst()) : turnId
            _ = try await session.call("agents.queued", ["runId": .string(threadId), "id": .string(id), "action": action == "cancel" ? "remove" : "steer"])
            return
        }
        var p: [String: JSON] = ["action": .string(action)]
        if let turnId { p["turnId"] = .string(turnId) }
        if let text { p["text"] = .string(text) }
        if let b = beforeTurnId { p["beforeTurnId"] = b.map(JSON.string) ?? .null }
        try await command("agents.queue", p)
    }

    /// Stop the running turn (a queued one is cancelled; one not yet handed to the provider ends at once).
    public func interrupt(turnId: String? = nil) async throws {
        if mode == .legacy { try await legacy.interrupt(); return }
        var p: [String: JSON] = ["runId": .string(threadId)]
        if let turnId { p["turnId"] = .string(turnId) }
        try await command("agents.interrupt", p)
    }

    /// Answer an approval, a question or a plan review (`PermissionDecision`). The first answer wins.
    public func respond(requestId: String, decision: JSON) async throws {
        if mode == .legacy { try await legacy.respond(requestId: requestId, decision: decision); return }
        do {
            try await command("agents.respond", ["requestId": .string(requestId), "decision": decision])
        } catch let e where AgentRPC.code(e) == "conflict" {
            // Another device answered first: the request's upsert closes the card.
        }
    }

    /// Model / reasoning effort: live when the runtime supports it, else from the next turn.
    public func configure(model: String? = nil, effort: String? = nil) async throws {
        if mode == .legacy {
            if let model { _ = try await session.call("agents.setModel", ["runId": .string(threadId), "model": .string(model)]) }
            if let effort { _ = try await session.call("agents.setEffort", ["runId": .string(threadId), "effort": .string(effort)]) }
            return
        }
        var p: [String: JSON] = [:]
        if let model { p["model"] = .string(model) }
        if let effort { p["effort"] = .string(effort) }
        try await command("agents.configure", p)
    }

    // MARK: Handoff (§8)

    /// Follow an external session live (read-only), or stop following.
    public func follow(_ on: Bool) async {
        guard mode == .v2 else { return }
        following = on
        if on { await subscribe(after: state.seq > 0 ? state.seq : nil, method: "agents.follow") }
        else { _ = try? await session.call("agents.unfollow", ["threadId": .string(threadId)]); await subscribe(after: state.seq) }
    }

    /// A new thread from this one's native session, from where it is now. Returns the new thread's id.
    public func fork(atItemId: String? = nil) async throws -> String? {
        var p: [String: JSON] = [:]
        if let atItemId { p["atItemId"] = .string(atItemId) }
        return try await command("agents.fork", p).threadId
    }

    /// "Take over when it closes" (arm), or disarm it. On an idle or released thread it takes the session now.
    public func takeOver(arm: Bool) async throws { try await command("agents.takeOver", ["arm": .bool(arm)]) }

    /// Hand the session to its CLI: Melon closes its process; `resumeCommand` says how to carry on.
    public func release(interrupt: Bool = false) async throws {
        var p: [String: JSON] = [:]
        if interrupt { p["interrupt"] = true }
        let r = try await command("agents.release", p)
        resumeCommand = r.resumeCommand
    }

    /// Stop a subagent or a background task from its row.
    public func stopTask(itemId: String) async throws { try await command("agents.stopTask", ["itemId": .string(itemId)]) }

    /// Continue a turn that was cut short (D8): sends the continuation prompt.
    public func continueTurn(turnId: String? = nil) async throws {
        var p: [String: JSON] = [:]
        if let turnId { p["turnId"] = .string(turnId) }
        try await command("agents.continue", p)
    }

    /// The live output of a command item.
    public func output(of item: AgentThreadItem) -> AgentCommandOutput {
        AgentCommandOutput(session: session, threadId: threadId, itemId: item.itemId, initial: item.payload.output ?? "",
                           live: mode == .v2 && item.isActive)
    }
}

/// A command's output (§11.3): the ring buffer first, then `agent.commandOutput` chunks until it completes, deduplicated
/// by chunk seq and caught up after a reconnect. Only what the item persisted is shown when the Core can't stream it.
@Observable @MainActor
public final class AgentCommandOutput {
    public let itemId: String
    public private(set) var text: String
    public private(set) var done: Bool
    /// The newest chunk seq applied.
    public private(set) var lastSeq = -1

    @ObservationIgnored private let session: RemoteSession
    @ObservationIgnored private let threadId: String
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var streamed = false
    /// The most the sheet keeps (the Core's ring buffer is 256 KB too).
    static let maxBytes = 256 * 1024

    public init(session: RemoteSession, threadId: String, itemId: String, initial: String, live: Bool) {
        self.session = session
        self.threadId = threadId
        self.itemId = itemId
        text = initial
        done = !live
    }

    public func start() async {
        guard !done, listener == nil else { return }
        let events = session.events()
        listener = Task { [weak self] in
            for await e in events {
                guard let self else { return }
                self.receive(e)
            }
        }
        await fetch()
    }

    public func stop() {
        listener?.cancel()
        listener = nil
    }

    func fetch() async {
        var p: [String: JSON] = ["threadId": .string(threadId), "itemId": .string(itemId)]
        if lastSeq >= 0 { p["fromSeq"] = .number(Double(lastSeq + 1)) }
        do {
            let r = try await session.call("agents.commandOutput", .object(p))
            for c in r["chunks"]?.array ?? [] { take(seq: c["seq"]?.int ?? 0, chunk: c["chunk"]?.string ?? "") }
            if r["done"]?.bool == true { finish() }
        } catch let e where AgentRPC.isUnknownMethod(e) {
            finish()
        } catch {}
    }

    func receive(_ e: RemoteEvent) {
        switch e.name {
        case "agent.commandOutput":
            guard e.payload["threadId"]?.string == threadId, let c = e.payload["chunk"], c["itemId"]?.string == itemId else { return }
            take(seq: c["seq"]?.int ?? 0, chunk: c["chunk"]?.string ?? "")
        case "agent.thread":
            // The item completed: its output is final.
            guard e.payload["threadId"]?.string == threadId, let ev = e.payload["event"], case .item(let it) = AgentThreadEvent(json: ev),
                  it.itemId == itemId, !it.isActive else { return }
            if !streamed, let o = it.payload.output { text = o }
            finish()
        case "melon.reconnected", "melon.resync":
            Task { await self.fetch() }
        default:
            break
        }
    }

    func take(seq: Int, chunk: String) {
        guard seq > lastSeq else { return }
        lastSeq = seq
        // The first live chunk replaces the persisted preview (the ring buffer starts at the command's beginning).
        if !streamed { text = ""; streamed = true }
        text += chunk
        if text.utf8.count > Self.maxBytes { text = String(text.suffix(Self.maxBytes / 2)) }
    }

    private func finish() {
        done = true
        listener?.cancel()
        listener = nil
    }
}
