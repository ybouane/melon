import Foundation
import Testing
@testable import MelonKit

/// Timing against a real exported thread (MELON_BIG_THREAD=<path to {thread,turns,items}>); skipped without it.
@Test func bigThreadTiming() throws {
    guard let path = ProcessInfo.processInfo.environment["MELON_BIG_THREAD"] else { return }
    let clock = ContinuousClock()
    var t0 = clock.now
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let root = try JSONDecoder().decode(JSON.self, from: data)
    print("decode JSON \(clock.now - t0)")
    t0 = clock.now
    let turns = (root["turns"]?.array ?? []).compactMap { AgentTurn(json: $0) }
    let items = (root["items"]?.array ?? []).compactMap { AgentThreadItem(json: $0) }
    let thread = AgentThreadInfo(json: root["thread"])
    print("models \(turns.count) turns \(items.count) items \(clock.now - t0)")
    t0 = clock.now
    let state = AgentThreadState(thread: thread, turns: turns, items: items)
    print("state \(clock.now - t0)")
    for k in [4, 8, 16, 32, 64, 128, 176] {
        t0 = clock.now
        let rows = AgentPresentation.timeline(state, cwd: thread?.cwd, lastTurns: k)
        print("timeline lastTurns=\(k): \(rows.count) rows \(clock.now - t0)")
    }
    t0 = clock.now
    _ = AgentPresentation.liveSubagents(state)
    print("liveSubagents \(clock.now - t0)")
    t0 = clock.now
    _ = AgentPresentation.nowLine(state)
    print("nowLine \(clock.now - t0)")
    t0 = clock.now
    _ = state.timelineTurns; _ = state.activeTurn; _ = state.queue
    print("timelineTurns+activeTurn+queue \(clock.now - t0)")
}
