import Foundation
import Testing
@testable import MelonKit

// Agent badges and "Jump back in": a session's state, a Space's roll-up, and which sessions come first.

@Test func aSpaceRollsUpNeedsYouThenWorkingThenUpdates() {
    let done = AgentThreadSummary(threadId: "a", spaceId: "s", unseen: true, lastTurnStatus: "completed")
    let working = AgentThreadSummary(threadId: "b", spaceId: "s", activeTurnId: "t")
    let asking = AgentThreadSummary(threadId: "c", spaceId: "s", needsYou: true)
    #expect(done.status == .doneUnseen)
    #expect(AgentAmbient.rollup([done, working]) == .running)
    #expect(AgentAmbient.rollup([done, working, asking]) == .needsYou)
    #expect(AgentAmbient.rollup([AgentThreadSummary(threadId: "d", spaceId: "s")]) == .idle)
    // An error nobody has seen asks for attention.
    #expect(AgentThreadSummary(threadId: "e", spaceId: "s", unseen: true, lastTurnStatus: "failed").status == .needsYou)
}

@Test func jumpBackInPutsNewsFirstThenRecent() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    let ms = now.timeIntervalSince1970 * 1000
    let list = [
        AgentThreadSummary(threadId: "old-idle", spaceId: "s", updatedAt: ms - 10 * 24 * 3600_000),
        AgentThreadSummary(threadId: "recent-idle", spaceId: "s", updatedAt: ms - 60_000),
        AgentThreadSummary(threadId: "old-asking", spaceId: "s", needsYou: true, updatedAt: ms - 10 * 24 * 3600_000),
        AgentThreadSummary(threadId: "working", spaceId: "s", activeTurnId: "t", updatedAt: ms - 120_000),
    ]
    #expect(AgentActivity.pick(list, limit: 3, within: 3 * 24 * 3600, now: now).map(\.threadId) == ["old-asking", "working", "recent-idle"])
}

@MainActor @Test func shellUpdatesReplaceASessionAndOpeningClearsItsNews() {
    let a = AgentActivity()
    a.upsert(AgentThreadSummary(threadId: "x", spaceId: "s", activeTurnId: "t"))
    #expect(a.status(for: "s") == .running)
    a.upsert(AgentThreadSummary(threadId: "x", spaceId: "s", unseen: true, lastTurnStatus: "completed"))
    #expect(a.status(for: "s") == .doneUnseen)
    a.markSeen(threadId: "x")
    #expect(a.status(for: "s") == .idle)
}

@Test func badgesCombineLikeTheMac() {
    let working = AgentThreadSummary(threadId: "w", spaceId: "s", activeTurnId: "t")
    let done = AgentThreadSummary(threadId: "d", spaceId: "s", unseen: true)
    let failed = AgentThreadSummary(threadId: "f", spaceId: "s", unseen: true, lastTurnStatus: "failed")
    let asking = AgentThreadSummary(threadId: "a", spaceId: "s", needsYou: true)
    #expect(AgentBadge.of([working]) == AgentBadge(attention: .none, running: true))
    #expect(AgentBadge.of([working, done]) == AgentBadge(attention: .done, running: true))
    #expect(AgentBadge.of([done, failed]) == AgentBadge(attention: .failed, running: false))
    #expect(AgentBadge.of([working, asking, failed]).attention == .needsYou)
    #expect(AgentBadge.of([AgentThreadSummary(threadId: "i", spaceId: "s")]).isEmpty)
    #expect(AgentBadge.of([working, done]).label == "Working, Finished")
}

@MainActor @Test func aSessionMovedToAnotherSpaceLeavesTheOldSpacesListAndBadge() {
    let a = AgentActivity()
    a.upsert(AgentThreadSummary(threadId: "x", spaceId: "A", activeTurnId: "t"))
    #expect(a.badge(for: "A").running)
    a.upsert(AgentThreadSummary(threadId: "x", spaceId: "B", activeTurnId: "t"))
    #expect(!a.badge(for: "A").running && a.badge(for: "B").running)
    #expect(a.bySpace["A"]?.isEmpty == true)
    a.remove("x", from: "B")
    #expect(a.bySpace["B"]?.isEmpty == true)
}
