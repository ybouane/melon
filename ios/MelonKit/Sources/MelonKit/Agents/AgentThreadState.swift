import Foundation

/// One thread's view state, folded from `agents.subscribe` (a snapshot or a bounded replay), then `agent.thread` events
/// and `agent.live` frames (docs/AGENT-SESSIONS.md §11). The same fold as the desktop pane's `threadClient.ts`:
///
/// - committed events are deduplicated by `seq` and applied in order as full-entity upserts;
/// - `item.append` frames grow an overlay on the item's text. `from` is where the frame starts; a frame that starts past
///   the text we hold is a gap, so the item is marked `stale` (refetch it with `agents.items`) instead of showing text
///   with a hole in it. A resent frame only adds what's new. A persisted `item.upserted` replaces the overlay.
///
/// Pure and value-typed, so it is tested without a session.
public struct AgentThreadState: Sendable, Equatable {
    /// Highest committed seq applied.
    public internal(set) var seq = 0
    public internal(set) var thread: AgentThreadInfo?
    public internal(set) var turns: [String: AgentTurn] = [:]
    public internal(set) var items: [String: AgentThreadItem] = [:]
    public internal(set) var requests: [String: AgentThreadRequest] = [:]
    public internal(set) var live: AgentLive?
    /// Streamed text past the persisted item text, by item id.
    public internal(set) var appends: [String: String] = [:]
    /// Items whose stream had a gap: refetch them (oldest first).
    public internal(set) var stale: [String] = []
    /// Live elapsed time per running tool item (`tool.progress`).
    public internal(set) var progress: [String: Double] = [:]
    /// Older history exists (§11.2): pass to `agents.historyPage`.
    public internal(set) var historyCursor: String?
    public internal(set) var deleted = false
    /// Bumped by every change (views cache what they derive from the state by it).
    public internal(set) var revision = 0
    /// Item ids per turn (a turn's items without scanning the whole thread).
    var byTurn: [String: Set<String>] = [:]
    /// The thread as the Core last sent it (partial upserts merge into it).
    var threadJSON: JSON = [:]

    public init() {}

    /// A state built directly (the legacy adapter, fixtures).
    public init(thread: AgentThreadInfo?, turns: [AgentTurn], items: [AgentThreadItem], requests: [AgentThreadRequest] = [],
                live: AgentLive? = nil, seq: Int = 0) {
        self.thread = thread
        self.turns = Dictionary(turns.map { ($0.turnId, $0) }, uniquingKeysWith: { $1 })
        self.items = Dictionary(items.map { ($0.itemId, $0) }, uniquingKeysWith: { $1 })
        self.requests = Dictionary(requests.map { ($0.requestId, $0) }, uniquingKeysWith: { $1 })
        self.live = live
        self.seq = seq
        for it in items { byTurn[it.turnId, default: []].insert(it.itemId) }
    }

    // MARK: Folding

    /// A subscribe answer: a snapshot replaces everything; a replay applies what is newer than what we hold.
    public mutating func apply(_ result: AgentSubscribeResult) {
        switch result {
        case let .snapshot(seq, thread, turns, items, requests, live, queue, cursor):
            var next = AgentThreadState(thread: thread, turns: turns + queue, items: items, requests: requests, live: live, seq: seq)
            next.historyCursor = cursor
            next.threadJSON = [:]
            if let thread { next.threadJSON = Self.json(of: thread) }
            next.revision = revision &+ 1
            next.keepOlder(from: self)
            self = next
        case let .replay(events, seq, live):
            for e in events.sorted(by: { $0.seq < $1.seq }) { apply(e.event, seq: e.seq) }
            if let live { self.live = live }
            if self.seq < seq { self.seq = seq }
            revision &+= 1
        }
    }

    /// A snapshot carries only the newest turns. The older ones this state already held (the conversation as the phone
    /// last saw it, or pages scrolled to) stay when they join up with it, as on the Mac (`mergeOlder`): replacing them
    /// took thousands of points of conversation out from under someone already reading it. A copy with a gap before the
    /// snapshot is dropped (its history pages in again).
    mutating func keepOlder(from prev: AgentThreadState) {
        guard prev.seq > 0, let pt = prev.thread?.threadId, pt == thread?.threadId else { return }
        let held = prev.turns.values.filter { $0.status != "queued" }
        guard !held.isEmpty else { return }
        let fresh = turns.values.filter { $0.status != "queued" }
        let freshOldest = fresh.map(\.ordinal).min() ?? Int.max
        let heldNewest = held.map(\.ordinal).max() ?? Int.min
        if !fresh.isEmpty, heldNewest < freshOldest - 1 { return }
        let keep = held.filter { $0.ordinal < freshOldest || ($0.ordinal == freshOldest && turns[$0.turnId] == nil) }
        let oldestFresh = fresh.first { $0.ordinal == freshOldest }?.turnId
        var kept = Set(keep.map(\.turnId))
        if let oldestFresh { kept.insert(oldestFresh) }
        for t in keep where turns[t.turnId] == nil { turns[t.turnId] = t }
        // The older turns' items, and the rest of the snapshot's oldest turn when it came in part.
        for (id, it) in prev.items where kept.contains(it.turnId) && items[id] == nil {
            items[id] = it
            byTurn[it.turnId, default: []].insert(id)
        }
        for (id, r) in prev.requests where requests[id] == nil { requests[id] = r }
        if !keep.isEmpty { historyCursor = prev.historyCursor }
    }

    /// One committed event. Returns false when it was already applied (a replay overlapped the live stream).
    @discardableResult
    public mutating func apply(_ event: AgentThreadEvent, seq: Int) -> Bool {
        if seq > 0, seq <= self.seq { return false }
        revision &+= 1
        switch event {
        case .thread(let j):
            // The Core sends the whole thread: it replaces ours, so a dropped field (a resumed queue's `queuePaused`)
            // goes too. Only a partial upsert (no provider) merges.
            threadJSON = j["provider"] != nil ? j : Self.merge(threadJSON, j)
            if let t = AgentThreadInfo(json: threadJSON) { thread = t }
        case .turn(let t):
            turns[t.turnId] = t
        case .item(let it):
            upsert(it)
        case .request(let r):
            requests[r.requestId] = r
        case .ownership(let a):
            thread?.availability = a
            if case .object = threadJSON { threadJSON = Self.merge(threadJSON, ["availability": Self.json(of: a)]) }
        case .deleted:
            deleted = true
        case .other:
            break
        }
        if seq > 0 { self.seq = seq }
        return true
    }

    /// A live-only frame.
    public mutating func apply(_ frame: AgentLiveFrame) {
        revision &+= 1
        switch frame {
        case .live(let l):
            live = l
        case let .toolProgress(itemId, ms):
            progress[itemId] = ms
        case let .append(itemId, from, text, kind):
            // Tool input streams into the item's own upserts; nothing to grow here.
            guard kind != "tool_input" else { return }
            // An append for an item we haven't seen (its upsert is still on the way) may only start at 0.
            if items[itemId] == nil, from != 0 { markStale(itemId); return }
            let haveLen = itemText(itemId).utf16.count
            if from > haveLen { markStale(itemId); return }
            // An overlap (a resent frame) only adds what's new.
            let incoming = Array(text.utf16)
            let skip = haveLen - from
            guard skip < incoming.count else { return }
            let fresh = String(decoding: incoming[skip...], as: UTF16.self)
            appends[itemId, default: ""] += fresh
        case .other:
            break
        }
    }

    /// Items fetched whole (a gap refetch): they replace what we hold, overlay included.
    public mutating func apply(items list: [AgentThreadItem]) {
        revision &+= 1
        for it in list { upsert(it) }
    }

    /// An older page (§11.2): only fills in what we don't have.
    public mutating func apply(history turns: [AgentTurn], items list: [AgentThreadItem], requests reqs: [AgentThreadRequest], cursor: String?) {
        for t in turns where self.turns[t.turnId] == nil { self.turns[t.turnId] = t }
        revision &+= 1
        for it in list where items[it.itemId] == nil {
            items[it.itemId] = it
            byTurn[it.turnId, default: []].insert(it.itemId)
        }
        for r in reqs where requests[r.requestId] == nil { requests[r.requestId] = r }
        historyCursor = cursor
    }

    /// The refetch of these items was asked for (they stay stale until the answer arrives).
    public mutating func clearStale(_ ids: [String]) { revision &+= 1; stale.removeAll { ids.contains($0) } }

    private mutating func markStale(_ id: String) { if !stale.contains(id) { stale.append(id) } }

    private mutating func upsert(_ it: AgentThreadItem) {
        if let old = items[it.itemId], old.turnId != it.turnId { byTurn[old.turnId]?.remove(it.itemId) }
        items[it.itemId] = it
        byTurn[it.turnId, default: []].insert(it.itemId)
        appends[it.itemId] = nil
        stale.removeAll { $0 == it.itemId }
        if it.status != "running" { progress[it.itemId] = nil }
    }

    // MARK: Reading

    /// The full text an item shows now: its persisted text plus whatever streamed past it.
    public func itemText(_ id: String) -> String { (items[id]?.payload.text ?? "") + (appends[id] ?? "") }

    /// Turns in order (queued and cancelled ones left out).
    public var timelineTurns: [AgentTurn] {
        turns.values.filter { $0.status != "queued" && $0.status != "cancelled" }.sorted { $0.ordinal < $1.ordinal }
    }

    /// Queued turns in delivery order (§12.2).
    public var queue: [AgentTurn] {
        turns.values.filter { $0.status == "queued" }
            .sorted { ($0.queuePos ?? Double($0.ordinal), $0.ordinal) < ($1.queuePos ?? Double($1.ordinal), $1.ordinal) }
    }

    /// A turn's top-level items in order, with the streamed overlay folded into their text. Superseded items (an earlier
    /// branch) are left out.
    public func turnItems(_ turnId: String) -> [AgentThreadItem] {
        ofTurn(turnId).filter { $0.parentItemId == nil && !$0.superseded }
            .map { it in
                guard let extra = appends[it.itemId] else { return it }
                var copy = it
                copy.streaming = true
                copy.payload.text = (it.payload.text ?? "") + extra
                return copy
            }
            .sorted { ($0.ordinal, $0.itemId) < ($1.ordinal, $1.itemId) }
    }

    /// A turn's superseded items (an earlier branch), in order.
    public func supersededItems(_ turnId: String) -> [AgentThreadItem] {
        ofTurn(turnId).filter { $0.parentItemId == nil && $0.superseded }.sorted { ($0.ordinal, $0.itemId) < ($1.ordinal, $1.itemId) }
    }

    private func ofTurn(_ turnId: String) -> [AgentThreadItem] { (byTurn[turnId] ?? []).compactMap { items[$0] } }

    /// A subagent's children.
    public func childItems(_ parentId: String) -> [AgentThreadItem] {
        items.values.filter { $0.parentItemId == parentId }.sorted { ($0.ordinal, $0.itemId) < ($1.ordinal, $1.itemId) }
    }

    /// The active turn: the newest one that is still going.
    /// Only the newest turn can be running (one runs at a time): an older one still marked running missed its end, and
    /// mustn't keep the conversation on "Working".
    public var activeTurn: AgentTurn? { timelineTurns.last.flatMap { $0.isActive ? $0 : nil } }

    // MARK: Helpers

    static func merge(_ a: JSON, _ b: JSON) -> JSON {
        guard case .object(var o) = a, case .object(let p) = b else { return b }
        for (k, v) in p { o[k] = v }
        return .object(o)
    }

    /// The fields the reducer merges into (a partial upsert after a snapshot keeps the rest).
    static func json(of t: AgentThreadInfo) -> JSON {
        var o: [String: JSON] = ["threadId": .string(t.threadId), "spaceId": .string(t.spaceId), "provider": .string(t.provider),
                                 "title": .string(t.title), "cwd": .string(t.cwd), "lastSeq": .number(Double(t.lastSeq)),
                                 "takeOverArmed": .bool(t.takeOverArmed), "releaseAtSettle": .bool(t.releaseAtSettle)]
        if let v = t.model { o["model"] = .string(v) }
        if let v = t.effort { o["effort"] = .string(v) }
        if let v = t.permissionMode { o["permissionMode"] = .string(v) }
        if let v = t.activeTurnId { o["activeTurnId"] = .string(v) }
        if let v = t.lastTurnStatus { o["lastTurnStatus"] = .string(v) }
        if let v = t.turnStartedAt { o["turnStartedAt"] = .number(v) }
        if let p = t.queuePaused {
            var q: [String: JSON] = ["reason": .string(p.reason), "since": .number(p.since)]
            if let r = p.resumesAt { q["resumesAt"] = .number(r) }
            o["queuePaused"] = .object(q)
        }
        if let a = t.availability { o["availability"] = json(of: a) }
        if let p = t.importProgress {
            var q: [String: JSON] = ["phase": .string(p.phase), "bytesDone": .number(p.bytesDone), "bytesTotal": .number(p.bytesTotal), "startedAt": .number(p.startedAt)]
            if let e = p.error { q["error"] = .string(e) }
            o["importProgress"] = .object(q)
        }
        if let n = t.contextTokens {
            var c: [String: JSON] = ["tokens": .number(Double(n))]
            if let w = t.contextWindow { c["window"] = .number(Double(w)) }
            o["context"] = .object(c)
        }
        return .object(o)
    }

    static func json(of a: AgentAvailability) -> JSON {
        func holder(_ h: AgentHolder) -> JSON {
            var o: [String: JSON] = ["label": .string(h.label), "since": .number(h.since), "confidence": .string(h.confidence)]
            if let p = h.pid { o["pid"] = .number(Double(p)) }
            if let c = h.cwd { o["cwd"] = .string(c) }
            if let b = h.busySince { o["busySince"] = .number(b) }
            return .object(o)
        }
        var o: [String: JSON] = ["availability": .string(a.availability), "checkedAt": .number(a.checkedAt)]
        if let v = a.sub { o["sub"] = .string(v) }
        if let v = a.reason { o["reason"] = .string(v) }
        if let v = a.reasonText { o["reasonText"] = .string(v) }
        if let h = a.holder { o["holder"] = holder(h) }
        if let h = a.conflict { o["conflict"] = holder(h) }
        return .object(o)
    }
}
