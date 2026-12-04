import Foundation
import Testing
@testable import MelonKit

// The thread protocol on the phone (docs/AGENT-SESSIONS.md §11, §12, §15): the fold (snapshot, replay, live frames),
// seq dedupe, `item.append` gaps and their refetch, `commandId` retries, the legacy fallback, and the presentation
// wording shared with the desktop pane.

// MARK: - Fixtures

private func turnJSON(_ id: String, _ n: Int, status: String = "completed", text: String = "Fix it", extra: [String: JSON] = [:]) -> JSON {
    var o: [String: JSON] = ["turnId": .string(id), "threadId": "th1", "ordinal": .number(Double(n)), "origin": "user", "status": .string(status),
                             "text": .string(text), "mode": "auto", "providerTurnIds": [], "steers": [], "requestedAt": .number(Double(n) * 1000),
                             "startedAt": .number(Double(n) * 1000)]
    for (k, v) in extra { o[k] = v }
    return .object(o)
}

private func itemJSON(_ id: String, turn: String, _ ord: Int, type: String, status: String = "completed", streaming: Bool = false,
                      payload: JSON = [:], parent: String? = nil) -> JSON {
    var o: [String: JSON] = ["itemId": .string(id), "threadId": "th1", "turnId": .string(turn), "ordinal": .number(Double(ord)), "type": .string(type),
                             "status": .string(status), "streaming": .bool(streaming), "updatedAt": 0, "payload": payload]
    if let parent { o["parentItemId"] = .string(parent) }
    return .object(o)
}

private func threadJSON(availability: JSON = ["availability": "melon", "sub": "ready", "checkedAt": 0], extra: [String: JSON] = [:]) -> JSON {
    var o: [String: JSON] = ["threadId": "th1", "spaceId": "s1", "provider": "claude", "title": "Login", "cwd": "/p", "permissionMode": "auto",
                             "origin": "melon", "availability": availability, "lastSeq": 10, "createdAt": 0, "updatedAt": 0,
                             "counts": ["turns": 1, "queued": 0, "pendingRequests": 0]]
    for (k, v) in extra { o[k] = v }
    return .object(o)
}

private func snapshot(seq: Int = 10, turns: [JSON], items: [JSON], queue: [JSON] = [], requests: [JSON] = [], live: JSON = .null,
                      thread: JSON = threadJSON()) -> JSON {
    ["kind": "snapshot", "seq": .number(Double(seq)), "thread": thread, "turns": .array(turns), "items": .array(items),
     "requests": .array(requests), "live": live, "queue": .array(queue), "historyCursor": .null]
}

private func ev(_ seq: Int, _ body: JSON) -> JSON {
    guard case .object(var o) = body else { return body }
    o["seq"] = .number(Double(seq)); o["eventId"] = .string("e\(seq)"); o["threadId"] = "th1"; o["at"] = 0
    return .object(o)
}

private func runningState() -> AgentThreadState {
    var s = AgentThreadState()
    s.apply(AgentSubscribeResult(json: snapshot(turns: [turnJSON("t1", 1, status: "running")],
                                                items: [itemJSON("i1", turn: "t1", 0, type: "user_message", payload: ["text": "Fix it"]),
                                                        itemJSON("a1", turn: "t1", 1, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hel"])]))!)
    return s
}

// MARK: - Fold

@Test func aSnapshotSeparatesTheTimelineFromTheQueue() {
    var s = AgentThreadState()
    let r = AgentSubscribeResult(json: snapshot(
        turns: [turnJSON("t1", 1), turnJSON("t2", 2, status: "running")],
        items: [itemJSON("i1", turn: "t1", 0, type: "user_message", payload: ["text": "Fix it"])],
        queue: [turnJSON("q2", 4, status: "queued", text: "second", extra: ["queuePos": 2]),
                turnJSON("q1", 3, status: "queued", text: "first", extra: ["queuePos": 1, "gate": "external_free"])],
        live: ["phase": "tool", "since": 5]))!
    s.apply(r)
    #expect(s.seq == 10)
    #expect(s.timelineTurns.map(\.turnId) == ["t1", "t2"])
    #expect(s.queue.map(\.turnId) == ["q1", "q2"])
    #expect(s.queue.first?.gate == "external_free")
    #expect(s.live?.phase == "tool")
    #expect(s.activeTurn?.turnId == "t2")
    #expect(s.thread?.availability?.availability == "melon")
}

@Test func committedEventsAreDedupedBySeq() {
    var s = runningState()
    let upsert = AgentThreadEvent(json: ev(11, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "completed")]))
    let first = s.apply(upsert, seq: 11)
    #expect(first)
    #expect(s.turns["t1"]?.status == "completed")
    // The same event again (a replay overlapping the live stream), and an older one: both ignored.
    let again = s.apply(upsert, seq: 11)
    let older = s.apply(AgentThreadEvent(json: ev(9, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "running")])), seq: 9)
    #expect(!again && !older)
    #expect(s.turns["t1"]?.status == "completed")
    #expect(s.seq == 11)
}

@Test func aReplayAppliesInOrderAndCarriesTheLiveOverlay() {
    var s = runningState()
    let replay: JSON = ["kind": "replay", "seq": 13, "live": .null, "events": [
        ev(13, ["type": "item.upserted", "item": itemJSON("a1", turn: "t1", 1, type: "assistant_message", payload: ["text": "Hello world"])]),
        ev(12, ["type": "item.upserted", "item": itemJSON("a1", turn: "t1", 1, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hello"])]),
        ev(10, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "failed")]),   // already applied (seq 10)
    ]]
    s.apply(AgentSubscribeResult(json: replay)!)
    #expect(s.items["a1"]?.payload.text == "Hello world")
    #expect(s.items["a1"]?.status == "completed")
    #expect(s.turns["t1"]?.status == "running")
    #expect(s.live == nil)
    #expect(s.seq == 13)
}

@Test func partialThreadUpsertsMergeAndOwnershipMoves() {
    var s = runningState()
    s.apply(AgentThreadEvent(json: ev(11, ["type": "thread.upserted", "thread": ["threadId": "th1", "title": "Renamed"]])), seq: 11)
    #expect(s.thread?.title == "Renamed")
    #expect(s.thread?.provider == "claude")
    let held: JSON = ["availability": "running_external", "holder": ["label": "Claude Code · Terminal", "since": 1, "busySince": 2, "confidence": "certain"], "checkedAt": 3]
    s.apply(AgentThreadEvent(json: ev(12, ["type": "ownership.changed", "availability": held, "previous": ["availability": "idle", "checkedAt": 0]])), seq: 12)
    #expect(s.thread?.availability?.availability == "running_external")
    #expect(s.thread?.availability?.holder?.label == "Claude Code · Terminal")
    // A later partial upsert keeps the ownership it doesn't mention.
    s.apply(AgentThreadEvent(json: ev(13, ["type": "thread.upserted", "thread": ["threadId": "th1", "title": "Again"]])), seq: 13)
    #expect(s.thread?.availability?.availability == "running_external")
}

// MARK: - item.append

@Test func appendsGrowTheTextAndResentFramesOnlyAddWhatIsNew() {
    var s = runningState()
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 3, text: "lo", kind: "text"))
    #expect(s.itemText("a1") == "Hello")
    // A resent frame overlapping what we have: only the new tail lands.
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 3, text: "lo wo", kind: "text"))
    #expect(s.itemText("a1") == "Hello wo")
    // Entirely old: nothing changes.
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 0, text: "Hel", kind: "text"))
    #expect(s.itemText("a1") == "Hello wo")
    #expect(s.stale.isEmpty)
    #expect(s.turnItems("t1").last?.payload.text == "Hello wo")
    #expect(s.turnItems("t1").last?.streaming == true)
}

@Test func aGapMarksTheItemStaleAndItsUpsertClearsIt() {
    var s = runningState()
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 10, text: "later", kind: "text"))
    #expect(s.itemText("a1") == "Hel")
    #expect(s.stale == ["a1"])
    // An append for an item whose upsert hasn't arrived may only start at 0.
    s.apply(AgentLiveFrame.append(itemId: "r9", from: 4, text: "x", kind: "reasoning"))
    #expect(s.stale == ["a1", "r9"])
    s.apply(AgentLiveFrame.append(itemId: "n1", from: 0, text: "new", kind: "text"))
    #expect(s.itemText("n1") == "new")
    // The refetch replaces the item (and its overlay) and clears the gap.
    s.apply(items: [AgentThreadItem(json: itemJSON("a1", turn: "t1", 1, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hello, later"]))!])
    #expect(s.stale == ["r9"])
    #expect(s.itemText("a1") == "Hello, later")
}

@Test func appendOffsetsCountUTF16LikeJavaScript() {
    var s = AgentThreadState()
    s.apply(AgentSubscribeResult(json: snapshot(turns: [turnJSON("t1", 1, status: "running")],
                                                items: [itemJSON("a1", turn: "t1", 0, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hi 👋"])]))!)
    // "Hi 👋" is 5 UTF-16 units (the emoji is a surrogate pair) but 4 Characters.
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 5, text: " there", kind: "text"))
    #expect(s.itemText("a1") == "Hi 👋 there")
    #expect(s.stale.isEmpty)
    s.apply(AgentLiveFrame.append(itemId: "a1", from: 3, text: "👋 there!", kind: "text"))
    #expect(s.itemText("a1") == "Hi 👋 there!")
}

@Test func historyPagesOnlyFillWhatIsMissing() {
    var s = runningState()
    s.apply(history: [AgentTurn(json: turnJSON("t0", 0, text: "older"))!, AgentTurn(json: turnJSON("t1", 1, status: "completed"))!],
            items: [AgentThreadItem(json: itemJSON("o1", turn: "t0", 0, type: "user_message", payload: ["text": "older"]))!],
            requests: [], cursor: nil)
    #expect(s.timelineTurns.map(\.turnId) == ["t0", "t1"])
    #expect(s.turns["t1"]?.status == "running")
}

// MARK: - The client

/// A scripted Core: answers calls with a handler, records them, and pushes bus events.
private final class FakeCore: RemoteSession, @unchecked Sendable {
    let environmentId = "fake"
    private let lock = NSLock()
    private var conts: [AsyncStream<RemoteEvent>.Continuation] = []
    private(set) var calls: [(method: String, params: JSON)] = []
    var handler: (FakeCore, String, JSON) async throws -> JSON = { _, _, _ in .null }

    func call(_ method: String, _ params: JSON) async throws -> JSON {
        lock.withLock { calls.append((method, params)) }
        return try await handler(self, method, params)
    }
    func events() -> AsyncStream<RemoteEvent> {
        let (s, c) = AsyncStream<RemoteEvent>.makeStream()
        lock.withLock { conts.append(c) }
        return s
    }
    func emit(_ name: String, _ payload: JSON) {
        for c in lock.withLock({ conts }) { c.yield(RemoteEvent(name: name, payload: payload, seq: 0)) }
    }
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        throw MelonKitError.notImplemented("terminal")
    }
    func calls(_ method: String) -> [JSON] { lock.withLock { calls.filter { $0.method == method }.map(\.params) } }
}

@MainActor
private func until(_ what: String = "condition", timeout: Double = 3, _ cond: () -> Bool) async {
    let end = Date().addingTimeInterval(timeout)
    while !cond(), Date() < end { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(cond(), "timed out waiting for \(what)")
}

@MainActor @Test func liveEventsDuringTheSubscribeAreHeldThenDeduped() async {
    let core = FakeCore()
    core.handler = { core, method, _ in
        guard method == "agents.subscribe" else { return .null }
        // The Core notes the subscription before answering, so a live event can beat the snapshot here.
        core.emit("agent.thread", ["threadId": "th1", "seq": 12, "event": ev(12, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "completed")])])
        core.emit("agent.thread", ["threadId": "th1", "seq": 9, "event": ev(9, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "failed")])])
        try await Task.sleep(for: .milliseconds(30))
        return snapshot(seq: 10, turns: [turnJSON("t1", 1, status: "running")], items: [])
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    await client.start()
    #expect(client.mode == .v2)
    await until("the held event") { client.state.seq == 12 }
    #expect(client.state.turns["t1"]?.status == "completed")
    // Events for other threads don't touch this one.
    core.emit("agent.thread", ["threadId": "other", "seq": 13, "event": ev(13, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "failed")])])
    try? await Task.sleep(for: .milliseconds(30))
    #expect(client.state.turns["t1"]?.status == "completed")
    client.stop()
}

@MainActor @Test func aReconnectResubscribesFromTheLastSeq() async {
    let core = FakeCore()
    core.handler = { _, method, params in
        guard method == "agents.subscribe" else { return .null }
        if params["afterSeq"] != nil {
            return ["kind": "replay", "seq": 11, "events": [ev(11, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "completed")])], "live": .null]
        }
        return snapshot(seq: 10, turns: [turnJSON("t1", 1, status: "running")], items: [], live: ["phase": "tool", "since": 1])
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    await client.start()
    #expect(client.state.live != nil)
    core.emit("melon.reconnected", [:])
    await until("the replay") { client.state.seq == 11 }
    #expect(core.calls("agents.subscribe").last?["afterSeq"]?.int == 10)
    #expect(client.state.turns["t1"]?.status == "completed")
    #expect(client.state.live == nil)
    // `agent.resync` starts over from a snapshot.
    core.emit("agent.resync", ["threadId": "th1", "reason": "resync_required"])
    await until("the snapshot") { core.calls("agents.subscribe").count == 3 }
    #expect(core.calls("agents.subscribe").last?["afterSeq"] == nil)
    client.stop()
}

@MainActor @Test func aStreamGapRefetchesTheItem() async {
    let core = FakeCore()
    core.handler = { _, method, params in
        switch method {
        case "agents.subscribe":
            return snapshot(turns: [turnJSON("t1", 1, status: "running")],
                            items: [itemJSON("a1", turn: "t1", 0, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hel"])])
        case "agents.items":
            #expect(params["turnId"]?.string == "t1")
            #expect(params["itemIds"]?.array?.compactMap(\.string) == ["a1"])
            return [itemJSON("a1", turn: "t1", 0, type: "assistant_message", status: "running", streaming: true, payload: ["text": "Hello the"])]
        default:
            return .null
        }
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    await client.start()
    core.emit("agent.live", ["threadId": "th1", "frame": ["type": "item.append", "itemId": "a1", "from": 9, "text": "re", "kind": "text"]])
    await until("the refetch") { client.state.itemText("a1") == "Hello the" }
    #expect(client.state.stale.isEmpty)
    // After the refetch the stream carries on from the new length.
    core.emit("agent.live", ["threadId": "th1", "frame": ["type": "item.append", "itemId": "a1", "from": 9, "text": "re", "kind": "text"]])
    await until("the append") { client.state.itemText("a1") == "Hello there" }
    client.stop()
}

@MainActor @Test func aCommandIsRetriedWithTheSameCommandIdWhenTheLinkFails() async throws {
    let core = FakeCore()
    var failures = 2
    core.handler = { _, method, _ in
        switch method {
        case "agents.subscribe": return snapshot(turns: [], items: [])
        case "agents.dispatch":
            if failures > 0 { failures -= 1; throw MelonKitError.offline("Not connected.") }
            return ["commandId": "x", "seq": 12, "turnId": "t9", "outcome": "started"]
        default: return .null
        }
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    client.commandRetryDelays = [.milliseconds(1), .milliseconds(1), .milliseconds(1)]
    await client.start()
    let r = try await client.dispatch("hi", mode: "auto", followUp: "queue")
    #expect(r?.outcome == "started")
    let ids = core.calls("agents.dispatch").map { $0["commandId"]?.string }
    #expect(ids.count == 3)
    #expect(Set(ids).count == 1)
    #expect(ids.first??.hasPrefix("ios-") == true)
    #expect(core.calls("agents.dispatch").first?["followUp"]?.string == "queue")
    // A second command gets a new id.
    _ = try await client.dispatch("again")
    #expect(Set(core.calls("agents.dispatch").map { $0["commandId"]?.string }).count == 2)
}

@MainActor @Test func aRefusedCommandIsNotRetried() async {
    let core = FakeCore()
    core.handler = { _, method, _ in
        switch method {
        case "agents.subscribe": return snapshot(turns: [], items: [])
        case "agents.dispatch": throw MelonKitError.server(code: "native_session_busy", message: "Open in Claude Code")
        default: return .null
        }
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    client.commandRetryDelays = [.milliseconds(1)]
    await client.start()
    await #expect(throws: MelonKitError.self) { try await client.dispatch("hi") }
    #expect(core.calls("agents.dispatch").count == 1)
    #expect(!AgentRPC.isTransient(MelonKitError.server(code: "unavailable", message: "The native file is missing.")))
    #expect(AgentRPC.isTransient(MelonKitError.server(code: "unavailable", message: "environment is still starting")))
    #expect(AgentRPC.isTransient(MelonKitError.server(code: "deadline_exceeded", message: "agents.dispatch took too long.")))
}

@MainActor @Test func anOlderCoreFallsBackToTheLegacyLog() async throws {
    let core = FakeCore()
    core.handler = { _, method, _ in
        switch method {
        case "agents.subscribe": throw MelonKitError.server(code: "not_found", message: "no handler for method: agents.subscribe")
        case "agents.events":
            return ["headSeq": 5, "events": [
                ["seq": 1, "ts": 1000, "event": ["t": "message", "role": "user", "text": "Fix the tab strip"]],
                ["seq": 2, "ts": 2000, "event": ["t": "tool_call", "id": "c1", "tool": "Bash", "args": ["command": "npm test"]]],
                ["seq": 3, "ts": 3000, "event": ["t": "tool_result", "id": "c1", "result": "2 passed"]],
                ["seq": 4, "ts": 4000, "event": ["t": "message", "role": "assistant", "text": "Done."]],
                ["seq": 5, "ts": 5000, "event": ["t": "permission_request", "id": "p1", "tool": "Edit", "args": ["file_path": "/p/a.ts"]]],
            ]]
        case "agents.list":
            return [["id": "th1", "spaceId": "s1", "adapter": "claude", "cwd": "/p", "state": "waiting", "title": "Tabs",
                     "queued": [["id": "q7", "text": "and the tests", "at": 1]]]]
        default: return .null
        }
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    await client.start()
    #expect(client.mode == .legacy)
    #expect(!client.supportsHandoff)
    let view = client.view
    let turn = try #require(view.timelineTurns.first)
    #expect(turn.status == "waiting")
    let items = view.turnItems(turn.turnId)
    #expect(items.map(\.type) == ["user_message", "command_execution", "assistant_message", "approval_request"])
    #expect(items[1].payload.output == "2 passed")
    #expect(items[1].payload.command == "npm test")
    #expect(items[3].status == "pending")
    #expect(view.queue.map(\.text) == ["and the tests"])
    // Legacy commands use the legacy RPCs.
    try await client.dispatch("steer this", mode: "steer")
    #expect(core.calls("agents.sendMessage").last?["mode"]?.string == "steer")
    try await client.queue("cancel", turnId: "Qq7")
    #expect(core.calls("agents.queued").last?["id"]?.string == "q7")
    try await client.respond(requestId: "p1", decision: ["decision": "allow"])
    #expect(core.calls("agents.permission").count == 1)
    #expect(client.view.turnItems(turn.turnId).last?.status == "completed")
    client.stop()
}

@MainActor @Test func commandOutputDedupesChunksAndCatchesUp() async {
    let core = FakeCore()
    core.handler = { _, method, params in
        guard method == "agents.commandOutput" else { return .null }
        if let from = params["fromSeq"]?.int {
            #expect(from == 2)
            return ["chunks": [["itemId": "c1", "seq": 2, "chunk": "three\n"]], "done": false]
        }
        return ["chunks": [["itemId": "c1", "seq": 0, "chunk": "one\n"], ["itemId": "c1", "seq": 1, "chunk": "two\n"]], "done": false]
    }
    let out = AgentCommandOutput(session: core, threadId: "th1", itemId: "c1", initial: "preview", live: true)
    await out.start()
    #expect(out.text == "one\ntwo\n")
    core.emit("agent.commandOutput", ["threadId": "th1", "chunk": ["itemId": "c1", "seq": 1, "chunk": "two\n"]])   // resent
    core.emit("agent.commandOutput", ["threadId": "th1", "chunk": ["itemId": "other", "seq": 5, "chunk": "nope"]])
    core.emit("melon.reconnected", [:])
    await until("the catch-up") { out.text == "one\ntwo\nthree\n" }
    core.emit("agent.thread", ["threadId": "th1", "seq": 20, "event": ev(20, ["type": "item.upserted", "item": itemJSON("c1", turn: "t1", 3, type: "command_execution", payload: ["output": "final"])])])
    await until("done") { out.done }
    #expect(out.text == "one\ntwo\nthree\n")
    out.stop()
}

// MARK: - Presentation

private func item(_ id: String, _ type: String, status: String = "completed", turn: String = "t1", _ payload: JSON = [:]) -> AgentThreadItem {
    AgentThreadItem(itemId: id, turnId: turn, ordinal: Int(id.dropFirst()) ?? 0, type: type, status: status, payload: AgentItemPayload(payload))
}

@Test func workGroupsSummarizeChangesFirst() {
    #expect(AgentPresentation.summarizeWork([item("i1", "reasoning")]) == "Thought")
    #expect(AgentPresentation.summarizeWork([item("i1", "file_read", ["path": "/p/a"]), item("i2", "command_execution", ["command": "ls"]),
                                             item("i3", "command_execution", ["command": "make"]),
                                             item("i4", "file_change", ["changes": [["path": "/p/a"], ["path": "/p/b"]]]),
                                             item("i5", "file_change", ["changes": [["path": "/p/a"]]])]) == "Read 1 file, ran 2 commands, edited 2 files")
    #expect(AgentPresentation.summarizeWork([item("i1", "web_search"), item("i2", "web_fetch"), item("i3", "subagent"), item("i4", "file_search"), item("i5", "hook")])
            == "Searched the web, fetched 1 page, delegated to 1 subagent, 2 other steps")
    #expect(AgentPresentation.summarizeWork([item("i1", "command_execution", ["groupLabel": "Ran the test suite"])]) == "Ran the test suite")
}

@Test func itemsReadInPresentTenseWhileTheyRun() {
    #expect(AgentPresentation.presentTense(item("i1", "command_execution", status: "running", ["command": "npm test\nmore"])) == "Running npm test")
    #expect(AgentPresentation.presentTense(item("i1", "file_change", ["tool": "Edit", "path": "/p/src/app.ts"]), cwd: "/p") == "Editing src/app.ts")
    #expect(AgentPresentation.presentTense(item("i1", "mcp_tool", ["tool": "mcp__github__search_issues"])) == "Using github · search_issues")
    let d = AgentPresentation.describeItem(item("i1", "file_change", ["tool": "Edit", "input": ["file_path": "/p/a.ts", "old_string": "a\nb", "new_string": "c"]]))
    #expect(d.add == 1 && d.del == 2)
}

@Test func elapsedPhaseAndTodoWording() {
    #expect(AgentPresentation.formatElapsed(48_000) == "48s")
    #expect(AgentPresentation.formatElapsed(65_000) == "1m 05s")
    #expect(AgentPresentation.formatElapsed(7_380_000) == "2h 03m")
    #expect(AgentPresentation.phaseHint(AgentLive(phase: "retrying", retry: AgentRetry(attempt: 2, max: 10, delayMs: 8000))) == "Retrying 2/10 in 8s")
    #expect(AgentPresentation.phaseHint(AgentLive(phase: "thinking", thinkingTokens: 1200)) == "Thinking · ~1.2k tokens")
    #expect(AgentPresentation.phaseHint(AgentLive(phase: "compacting")) == "Compacting context")
    let t = AgentPresentation.todoSummary([.init(text: "a", status: "completed"), .init(text: "b", status: "in_progress"), .init(text: "c", status: "pending")])
    #expect(t.done == 1 && t.total == 3 && t.current == "b")
    #expect(AgentPresentation.thoughtTail("**Planning**\n- one\n\n`two`\nthree\nfour\nfive", 4) == ["two", "three", "four", "five"])
}

@Test func aRunningTurnShowsLiveWorkAndAWorkingRow() {
    let state = AgentThreadState(
        thread: AgentThreadInfo(threadId: "th1", cwd: "/p"),
        turns: [AgentTurn(turnId: "t0", ordinal: 1, status: "completed", startedAt: 0, completedAt: 65_000, text: "First"),
                AgentTurn(turnId: "t1", ordinal: 2, status: "running", startedAt: 100_000, text: "Rate limit it")],
        items: [item("i0", "command_execution", turn: "t0", ["command": "ls"]), item("i1", "assistant_message", turn: "t0", ["text": "Done"]),
                item("i2", "checkpoint", turn: "t0", ["diff": "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n"]),
                item("i3", "todo_list", turn: "t1", ["steps": [["text": "Find", "status": "completed"], ["text": "Fix", "status": "in_progress"]]]),
                item("i4", "file_read", turn: "t1", ["path": "/p/a.ts"]),
                item("i5", "command_execution", status: "running", turn: "t1", ["command": "npm test"])],
        live: AgentLive(phase: "tool", since: 100_000))
    let rows = AgentPresentation.timeline(state, cwd: "/p")
    let kinds = rows.map { row -> String in
        switch row.kind {
        case .user: "user"; case .assistant: "assistant"; case .work(_, _, _, _, _, _, let folded): folded ? "folded" : "work"
        case .files: "files"; case .todo: "todo"; case .live: "live"; case .working: "working"; default: "other"
        }
    }
    #expect(kinds == ["user", "folded", "assistant", "files", "user", "todo", "work", "live", "working"])
    if case .work(_, let items, let summary, _, _, let took, true) = rows[1].kind {
        #expect(items.count == 1 && summary == "Ran 1 command" && took == 65_000)
    } else { Issue.record("no folded work") }
    if case .files(_, let files, _) = rows[3].kind { #expect(files == [AgentFileChange(path: "x.ts", kind: "modify", add: 2, del: 1)]) }
    if case .work(_, _, _, let live, _, _, false) = rows[6].kind { #expect(live) }
    if case .live(let action, _) = rows[7].kind { #expect(action?.label == "Running npm test") } else { Issue.record("no live row") }
    if case .working(let since, let phase, _) = rows[8].kind { #expect(since == 100_000 && phase == "tool") }
}

@Test func pendingRequestsAndExternalHoldersShowInTheNowLine() {
    var state = AgentThreadState(thread: AgentThreadInfo(threadId: "th1"), turns: [AgentTurn(turnId: "t1", ordinal: 1, status: "waiting")], items: [],
                                 requests: [AgentThreadRequest(requestId: "r1", turnId: "t1", kind: "approval", payload: ["tool": "Bash", "args": ["command": "npm install"]])])
    #expect(AgentPresentation.nowLine(state)?.text == "Needs you: run npm install")
    // A request no item stands for still gets its card at the end of the turn.
    #expect(AgentPresentation.timeline(state).contains { if case .approval = $0.kind { true } else { false } })
    state = AgentThreadState(thread: AgentThreadInfo(threadId: "th1", availability: AgentAvailability(availability: "running_external",
                             holder: AgentHolder(label: "Claude Code · Terminal", busySince: 0))), turns: [], items: [])
    #expect(AgentPresentation.nowLine(state, now: 40_000) == nil)   // another app holding it shows nothing (T3)
}

@Test func theOwnershipBannerStaysOutOfTheWayOfAnotherApp() throws {
    // Another app having the session open shows nothing: sending still works (T3).
    let av = AgentAvailability(availability: "open_external", holder: AgentHolder(label: "Codex app"))
    #expect(AgentPresentation.ownershipBanner(av, resumeCommand: nil) == nil)
    #expect(AgentPresentation.ownershipBanner(AgentAvailability(availability: "running_external", holder: AgentHolder(label: "Claude Code")), resumeCommand: nil) == nil)
    let released = try #require(AgentPresentation.ownershipBanner(AgentAvailability(availability: "released"),
                                                                  resumeCommand: AgentResumeCommand(command: "claude --resume abc", cwd: "/p")))
    #expect(released.buttons.map(\.action) == [.copyCommand("claude --resume abc"), .takeBack])
    #expect(AgentPresentation.ownershipBanner(AgentAvailability(availability: "melon", sub: "ready"), resumeCommand: nil) == nil)
}

@Test func importProgressEarlierAttemptsAndExternalDividers() {
    var s = AgentThreadState()
    s.apply(AgentSubscribeResult(json: snapshot(
        turns: [turnJSON("t1", 1, extra: ["origin": "external", "externalLabel": "Codex app"])],
        items: [itemJSON("d1", turn: "t1", 0, type: "divider", payload: ["divider": "external", "text": "2 messages added in Codex app · 10:42"]),
                itemJSON("i1", turn: "t1", 1, type: "user_message", payload: ["text": "Fix it"]),
                itemJSON("old", turn: "t1", 2, type: "assistant_message", payload: ["text": "First try", "superseded": true]),
                itemJSON("old2", turn: "t1", 3, type: "command_execution", status: "superseded", payload: ["command": "ls"]),
                itemJSON("a1", turn: "t1", 4, type: "assistant_message", payload: ["text": "Second try"])],
        thread: threadJSON(extra: ["importProgress": ["phase": "history", "bytesDone": 42, "bytesTotal": 100, "startedAt": 1]])))!)
    let rows = AgentPresentation.timeline(s)
    guard case .importing(let p) = rows.first?.kind else { Issue.record("no import row"); return }
    #expect(AgentPresentation.importLabel(p) == "Importing history… 42%")
    #expect(AgentPresentation.importLabel(AgentImportProgress(phase: "history", bytesDone: 1, bytesTotal: 2, error: "file vanished")) == "Couldn't import all of the history: file vanished")
    // One external marker (the Core's divider), the earlier branch collapsed, then the current answer.
    #expect(!rows.contains { if case .external = $0.kind { true } else { false } })
    #expect(rows.contains { if case .divider(_, let t) = $0.kind { t.hasPrefix("2 messages added in Codex app") } else { false } })
    let earlier = rows.compactMap { r -> [String]? in if case .earlier(_, let items) = r.kind { items.map(\.itemId) } else { nil } }
    #expect(earlier == [["old", "old2"]])
    let texts = rows.compactMap { r -> String? in if case .assistant(_, let t, _) = r.kind { t } else { nil } }
    #expect(texts == ["Second try"])
}

// MARK: - Streaming in batches

@MainActor @Test func aBurstOfStreamedFramesLandsAsOneBatchInOrder() async {
    let core = FakeCore()
    core.handler = { _, method, _ in
        guard method == "agents.subscribe" else { return .null }
        return snapshot(turns: [turnJSON("t1", 1, status: "running")],
                        items: [itemJSON("a1", turn: "t1", 0, type: "assistant_message", status: "running", streaming: true, payload: ["text": ""])])
    }
    let client = AgentThreadClient(session: core, threadId: "th1")
    client.coalesceInterval = .milliseconds(200)
    await client.start()
    // The first frame after a quiet spell applies at once.
    core.emit("agent.live", ["threadId": "th1", "frame": ["type": "item.append", "itemId": "a1", "from": 0, "text": "a", "kind": "text"]])
    await until("the first frame") { client.state.itemText("a1") == "a" }
    let batchesAfterFirst = client.batches
    let revision = client.state.revision
    // The rest of the burst waits for the next batch, then applies together, in order.
    var text = "a"
    for i in 1..<40 {
        let piece = String(UnicodeScalar(UInt8(97 + i % 26)))
        core.emit("agent.live", ["threadId": "th1", "frame": ["type": "item.append", "itemId": "a1", "from": .number(Double(text.utf16.count)), "text": .string(piece), "kind": "text"]])
        text += piece
    }
    // A committed event in the middle of the burst keeps its place.
    core.emit("agent.thread", ["threadId": "th1", "seq": 11, "event": ev(11, ["type": "turn.upserted", "turn": turnJSON("t1", 1, status: "running", text: "Fix it now")])])
    try? await Task.sleep(for: .milliseconds(60))
    #expect(client.state.revision == revision, "nothing applied before the batch is due")
    await until("the batch") { client.state.itemText("a1") == text && client.state.seq == 11 }
    #expect(client.batches == batchesAfterFirst + 1)
    #expect(client.state.turns["t1"]?.text == "Fix it now")
    client.stop()
}

// MARK: - Following the newest content

@Test func followingScrollsBackToTheEndWhenContentGrows() {
    var f = AgentScrollFollow()
    #expect(f.geometry(offset: 0, distance: 0) == .none)
    // A streamed line, a new turn taller than the screen, the keyboard: all scroll back while following.
    #expect(f.geometry(offset: 0, distance: 40) == .scrollToEnd)
    #expect(f.geometry(offset: 0, distance: 900) == .scrollToEnd)
    #expect(f.following)
    #expect(f.geometry(offset: 900, distance: 0) == .none)
}

@Test func scrollingUpLetsGoAndContentDoesNotTakeHoldAgain() {
    var f = AgentScrollFollow()
    _ = f.geometry(offset: 1000, distance: 0)
    f.userBegan()
    _ = f.geometry(offset: 990, distance: 10)
    _ = f.geometry(offset: 900, distance: 100)
    #expect(!f.following)
    #expect(f.userEnded(distance: 100) == .none)
    // Output keeps arriving below while reading: no scrolling.
    #expect(f.geometry(offset: 900, distance: 300) == .none)
    #expect(f.geometry(offset: 900, distance: 600) == .none)
    #expect(!f.following)
}

@Test func contentGrowingUnderAStillFingerKeepsFollowingAndCatchesUpOnRelease() {
    var f = AgentScrollFollow()
    _ = f.geometry(offset: 1000, distance: 0)
    f.userBegan()
    // The finger holds still while a big batch lands: not a scroll up.
    #expect(f.geometry(offset: 1000, distance: 400) == .none)
    #expect(f.following)
    #expect(f.userEnded(distance: 400) == .scrollToEnd)
}

@Test func aSmallScrollUpFromTheEndStaysWhereTheReaderLeftIt() {
    var f = AgentScrollFollow()
    _ = f.geometry(offset: 1000, distance: 0)
    f.userBegan()
    _ = f.geometry(offset: 985, distance: 15)
    #expect(!f.following, "any scroll up lets go, even within reach of the end")
    #expect(f.userEnded(distance: 15) == .none, "not pulled back down on release")
    #expect(f.geometry(offset: 985, distance: 200) == .none, "a new message below doesn't move the view")
}

@Test func scrollingBackToTheEndTakesHoldAgain() {
    var f = AgentScrollFollow()
    _ = f.geometry(offset: 1000, distance: 0)
    f.userBegan()
    _ = f.geometry(offset: 500, distance: 500)
    #expect(!f.following)
    _ = f.geometry(offset: 990, distance: 10)
    #expect(f.following)
    #expect(f.userEnded(distance: 10) == .scrollToEnd)
    // Rubber-banding past the end counts as the end.
    f.userBegan()
    _ = f.geometry(offset: 1020, distance: -20)
    #expect(f.userEnded(distance: -20) == .none)
    #expect(f.following)
}

@Test func theButtonAndSendingTakeHold() {
    var f = AgentScrollFollow()
    f.release()
    #expect(!f.following)
    #expect(f.jumpToEnd() == .scrollToEnd)
    #expect(f.following)
    // Not following, a short thread whose end is in view follows again.
    f.release()
    #expect(f.geometry(offset: 0, distance: -200) == .none)
    #expect(f.following)
}

@Test func aSteerShowsWhereItLandedNotUnderThePrompt() {
    let state = AgentThreadState(
        thread: AgentThreadInfo(threadId: "th1", cwd: "/p"),
        turns: [AgentTurn(turnId: "t1", ordinal: 1, status: "running", startedAt: 100_000, text: "Fix the bug",
                          steers: [AgentSteer(uuid: "s1", text: "also add a test", status: "delivered", requeuedAs: nil)])],
        items: [item("u0", "user_message", turn: "t1", ["text": "Fix the bug"]),
                item("i1", "command_execution", turn: "t1", ["command": "npm test"]),
                item("u1", "user_message", turn: "t1", ["text": "also add a test", "steer": ["uuid": "s1", "status": "delivered"]]),
                item("i2", "assistant_message", turn: "t1", ["text": "Adding one"])])
    let rows = AgentPresentation.timeline(state, cwd: "/p")
    let kinds = rows.map { row -> String in
        switch row.kind {
        case .user(let turn, _, _): "user(\(turn.steers.count))"
        case .steer(_, let text, _, let first): "steer:\(text):\(first)"
        case .work: "work"; case .assistant: "assistant"; default: "other"
        }
    }
    // The prompt keeps no chip for it; the steer sits after the work it followed and before the answer to it.
    #expect(Array(kinds.prefix(4)) == ["user(0)", "work", "steer:also add a test:true", "assistant"])
}

@MainActor @Test func aCachedConversationShowsAtOnceThenCatchesUpFromItsSeq() async {
    let tid = "cache-\(UUID().uuidString)"
    let core = FakeCore()
    core.handler = { core, method, params in
        guard method == "agents.subscribe" else { return .null }
        if params["afterSeq"]?.int == 12 {
            return ["kind": "replay", "seq": 13, "events": [ev(13, ["type": "turn.upserted", "turn": turnJSON("t3", 3, status: "completed")])]]
        }
        return snapshot(seq: 10, turns: [turnJSON("t1", 1, status: "completed")], items: [])
    }
    // First open: a snapshot, then a live event; both are kept.
    let a = AgentThreadClient(session: core, threadId: tid)
    a.cacheEnabled = true
    await a.start()
    #expect(core.calls("agents.subscribe").first?["snapshot"]?["turns"]?.int == 4, "a phone asks for a small first snapshot")
    core.emit("agent.thread", ["threadId": .string(tid), "seq": 12, "event": ev(12, ["type": "turn.upserted", "turn": turnJSON("t2", 2, status: "completed")])])
    await until("live event") { a.view.timelineTurns.count == 2 }
    a.stop()
    try? await Task.sleep(for: .milliseconds(300))

    // Opened again: the copy shows before the Core answers, and only what changed is asked for.
    let gate = AsyncStream<Void>.makeStream()
    let core2 = FakeCore()
    core2.handler = { _, method, params in
        guard method == "agents.subscribe" else { return .null }
        for await _ in gate.stream { break }
        return try await core.handler(core, method, params)
    }
    let b = AgentThreadClient(session: core2, threadId: tid)
    b.cacheEnabled = true
    let opening = Task { await b.start() }
    await until("cached turns") { b.view.timelineTurns.count == 2 && b.showingCached }
    gate.continuation.yield(())
    await opening.value
    #expect(core2.calls("agents.subscribe").first?["afterSeq"]?.int == 12)
    #expect(b.view.timelineTurns.count == 3 && !b.showingCached)
    b.stop()
    AgentThreadCache.remove(environmentId: "fake", threadId: tid)
}

@Test func fileLinksResolveAgainstTheConversationsDirectory() {
    #expect(AgentFileLink.target("https://x.dev/a") == nil)
    #expect(AgentFileLink.target("#top") == nil)
    #expect(AgentFileLink.target("src/a.ts:12") == .init(path: "src/a.ts", line: 12))
    #expect(AgentFileLink.target("file:///p/a%20b.ts#L3-L9") == .init(path: "/p/a b.ts", line: 3))
    #expect(AgentFileLink.resolve("src/a.ts", cwd: "/repo/app") == "/repo/app/src/a.ts")
    #expect(AgentFileLink.resolve("../lib/./b.ts", cwd: "/repo/app/") == "/repo/lib/b.ts")
    #expect(AgentFileLink.resolve("/abs/c.ts", cwd: "/repo") == "/abs/c.ts")
    #expect(AgentFileLink.resolve("src/a.ts", cwd: nil) == "src/a.ts")
}

/// A file path written as inline code becomes a link that names it, as on the desktop; other code doesn't.
@Test func filePathsInCodeBecomeLinks() {
    func path(_ code: String) -> AgentFileLink.Target? {
        AgentFileLink.codeLink(code).flatMap { AgentFileLink.target($0.absoluteString) }
    }
    #expect(path("src/server/limit.ts:12") == .init(path: "src/server/limit.ts", line: 12))
    #expect(path("limit.ts:12:3") == .init(path: "limit.ts", line: 12))
    #expect(path("Package.swift") == .init(path: "Package.swift", line: nil))
    #expect(path("app/[id]/page.tsx") == .init(path: "app/[id]/page.tsx", line: nil))
    #expect(path("/abs/a.ts#L3-L9") == .init(path: "/abs/a.ts", line: 3))
    #expect(path("~/x/notes.md") == .init(path: "~/x/notes.md", line: nil))
    for no in ["1.2", "v0.9.49", "example.com", "npm run build", "foo", "a.b()", "x.y.z"] {
        #expect(AgentFileLink.codeLink(no) == nil, "\(no)")
    }
}

/// A layout that never settles (each scroll to the end moves the end again) pauses following for a moment instead of
/// scrolling on every pass forever (the iPhone froze until the watchdog killed it); it resumes on its own.
@Test func followingPausesWhenTheEndKeepsMoving() {
    var f = AgentScrollFollow()
    var jumps = 0
    for i in 0..<40 { if f.geometry(offset: 0, distance: 50, now: 100 + Double(i) * 0.01) == .scrollToEnd { jumps += 1 } }
    #expect(jumps == 12, "at most a dozen in that second")
    #expect(f.geometry(offset: 0, distance: 50, now: 100.9) == .none, "paused")
    #expect(f.geometry(offset: 0, distance: 50, now: 102) == .scrollToEnd, "following again afterwards")
    #expect(f.following)
    // Ordinary streaming (a few batches a second) never trips it.
    var g = AgentScrollFollow()
    for i in 0..<100 { #expect(g.geometry(offset: 0, distance: 30, now: 200 + Double(i) * 0.25) == .scrollToEnd) }
}

/// A fresh snapshot (newest turns only) keeps the older turns the phone already held when they join up, so what someone
/// is reading doesn't vanish from above them; a copy with a gap before the snapshot is dropped.
@Test func aSnapshotKeepsTheOlderTurnsThatJoinUp() {
    let old = (1...10).map { AgentTurn(turnId: "t\($0)", ordinal: $0, status: "completed") }
    let oldItems = (1...10).map { item("i\($0)", "assistant_message", turn: "t\($0)", ["text": .string("answer \($0)")]) }
    var held = AgentThreadState(thread: AgentThreadInfo(threadId: "th1"), turns: old, items: oldItems, seq: 50)
    held.historyCursor = "c-old"
    var s = held
    s.keepOlder(from: AgentThreadState())  // nothing to keep from an empty state
    let fresh = (9...12).map { AgentTurn(turnId: "t\($0)", ordinal: $0, status: "completed") }
    var next = AgentThreadState(thread: AgentThreadInfo(threadId: "th1"), turns: fresh, items: [item("i12", "assistant_message", turn: "t12")], seq: 60)
    next.historyCursor = "c-new"
    next.keepOlder(from: held)
    #expect(next.timelineTurns.map(\.ordinal) == Array(1...12))
    #expect(next.items["i3"] != nil, "an older turn's items stay")
    #expect(next.historyCursor == "c-old", "paging goes on from the oldest held turn")

    var gap = AgentThreadState(thread: AgentThreadInfo(threadId: "th1"), turns: (40...43).map { AgentTurn(turnId: "t\($0)", ordinal: $0, status: "completed") }, items: [], seq: 90)
    gap.historyCursor = "c-gap"
    gap.keepOlder(from: held)
    #expect(gap.timelineTurns.map(\.ordinal) == Array(40...43), "a copy from long ago isn't glued on")
    #expect(gap.historyCursor == "c-gap")
}
