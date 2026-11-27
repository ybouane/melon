import Foundation
import Testing
@testable import MelonKit

// Background work an agent started that outlives its turn: the thread's `background`, the shell summary's count, the
// badge, and the "Waiting on N background tasks" row.

private func threadJSON(_ extra: [String: JSON] = [:]) -> JSON {
    var o: [String: JSON] = ["threadId": "th1", "spaceId": "s1", "provider": "claude", "title": "Login", "cwd": "/p",
                             "availability": ["availability": "melon", "sub": "ready", "checkedAt": 0], "lastSeq": 10]
    for (k, v) in extra { o[k] = v }
    return .object(o)
}

private let twoTasks: JSON = ["tasks": [["id": "bg9", "kind": "command", "label": "Run the browser suites"], ["id": "a1", "kind": "agent"]],
                              "since": 1_000_000]

private func state(thread: JSON, turns: [JSON] = []) -> AgentThreadState {
    var s = AgentThreadState()
    s.apply(AgentSubscribeResult(json: ["kind": "snapshot", "seq": 10, "thread": thread, "turns": .array(turns), "items": [],
                                        "requests": [], "live": .null, "queue": [], "historyCursor": .null])!)
    return s
}

@Test func theThreadDecodesItsBackgroundWorkLeniently() throws {
    let t = try #require(AgentThreadInfo(json: threadJSON(["background": twoTasks])))
    #expect(t.background == AgentBackground(tasks: [.init(id: "bg9", kind: "command", label: "Run the browser suites"), .init(id: "a1", kind: "agent")],
                                            since: 1_000_000))
    #expect(AgentThreadInfo(json: threadJSON())?.background == nil)
    // Empty, malformed or label-less pieces don't break the thread.
    #expect(AgentThreadInfo(json: threadJSON(["background": ["tasks": [], "since": 1]]))?.background == nil)
    #expect(AgentThreadInfo(json: threadJSON(["background": "soon"]))?.background == nil)
    let odd = try #require(AgentThreadInfo(json: threadJSON(["background": ["tasks": [["kind": "command"], ["id": "m1", "label": "  "]]]])))
    #expect(odd.background == AgentBackground(tasks: [.init(id: "m1", kind: "task", label: nil)], since: 0))
}

@Test func anUpsertWithoutBackgroundClearsIt() {
    var s = state(thread: threadJSON(["background": twoTasks]))
    #expect(s.thread?.background?.tasks.count == 2)
    s.apply(AgentThreadEvent(json: ["type": "thread.upserted", "seq": 11, "eventId": "e11", "threadId": "th1", "at": 0, "thread": threadJSON()]), seq: 11)
    #expect(s.thread?.background == nil)
}

@Test func theShellSummaryCountsBackgroundWorkAsRunning() throws {
    let json = #"{"threadId":"x","spaceId":"s","provider":"claude","title":"T","needsYou":false,"unseen":true,"lastTurnStatus":"completed","updatedAt":5,"background":2}"#
    let s = try JSONDecoder().decode(AgentThreadSummary.self, from: Data(json.utf8))
    #expect(s.background == 2)
    #expect(s.status == .running)
    #expect(s.badge == AgentBadge(attention: .done, running: true))
    // Absent: as before (a finished turn nobody has seen).
    let plain = try JSONDecoder().decode(AgentThreadSummary.self, from: Data(#"{"threadId":"y","spaceId":"s","unseen":true,"updatedAt":1}"#.utf8))
    #expect(plain.background == nil && plain.status == .doneUnseen && plain.badge == AgentBadge(attention: .done, running: false))
    // Needs you still wins.
    let asking = AgentThreadSummary(threadId: "z", spaceId: "s", needsYou: true, background: 1)
    #expect(asking.status == .needsYou && asking.badge == AgentBadge(attention: .needsYou, running: true))
    #expect(AgentThreadSummary(threadId: "w", spaceId: "s", background: 0).status == .idle)
    #expect(AgentAmbient.rollup([plain, s]) == .running)
}

@Test func aSettledThreadWithBackgroundWorkEndsWithAWaitingRow() {
    let turn: JSON = ["turnId": "t1", "threadId": "th1", "ordinal": 1, "origin": "user", "status": "completed", "text": "Run it",
                      "mode": "auto", "providerTurnIds": [], "steers": [], "requestedAt": 1, "startedAt": 1, "completedAt": 2]
    let rows = AgentPresentation.timeline(state(thread: threadJSON(["background": twoTasks]), turns: [turn]))
    guard case let .waiting(since, tasks)? = rows.last?.kind else { Issue.record("no waiting row"); return }
    #expect(since == 1_000_000 && tasks.map(\.id) == ["bg9", "a1"])
    // A running turn shows Working instead.
    let running = AgentPresentation.timeline(state(thread: threadJSON(["background": twoTasks, "activeTurnId": "t1"]),
                                                   turns: [turn.merging(["status": "running", "completedAt": .null])]))
    #expect(running.contains { if case .working = $0.kind { true } else { false } })
    #expect(!running.contains { if case .waiting = $0.kind { true } else { false } })
    #expect(!AgentPresentation.timeline(state(thread: threadJSON(), turns: [turn])).contains { if case .waiting = $0.kind { true } else { false } })
}

@Test func backgroundTasksReadByName() {
    #expect(AgentPresentation.waitingTitle(1) == "Waiting on 1 background task")
    #expect(AgentPresentation.waitingTitle(3) == "Waiting on 3 background tasks")
    let tasks: [AgentBackground.Task] = [.init(id: "bg9", kind: "command"), .init(id: "a1", kind: "agent"), .init(id: "m2", kind: "monitor"),
                                         .init(id: "x", kind: "task", label: "Watch the deploy"), .init(id: "y"), .init(id: "z")]
    #expect(AgentPresentation.backgroundChips(tasks) == ["command bg9", "subagent a1", "monitor m2", "Watch the deploy", "+2 more"])
    #expect(AgentPresentation.backgroundChips(Array(tasks.prefix(4))).count == 4)
    let long = AgentPresentation.backgroundChips([.init(id: "q", label: String(repeating: "a", count: 50))])
    #expect(long[0].count == 32 && long[0].hasSuffix("…"))
}

private extension JSON {
    func merging(_ extra: [String: JSON]) -> JSON {
        guard case .object(var o) = self else { return self }
        for (k, v) in extra { o[k] = v }
        return .object(o)
    }
}
