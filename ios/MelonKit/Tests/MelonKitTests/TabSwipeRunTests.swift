import Foundation
import Testing
@testable import MelonKit

@Suite("Tab swipe run (most-recently-used order)")
struct TabSwipeRunTests {
    typealias Run = TabSwipeRun<String>
    private let t0 = Date(timeIntervalSince1970: 1_000_000)
    private func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }

    /// The app's side: an MRU list that moves a tab to the top when it is marked used.
    private struct List {
        var order: [String]
        mutating func touch(_ id: String) { order.removeAll { $0 == id }; order.insert(id, at: 0) }
    }

    @Test func swipingThereAndBackMovesNothing() {
        var list = List(order: ["A", "B", "C", "D"])
        var run = Run()
        var cur = "A"
        for (i, step) in [1, 1, -1, -1].enumerated() {
            cur = run.swipe(from: cur, by: step, live: list.order, now: at(Double(i)))!
        }
        #expect(cur == "A")
        #expect(run.settle(now: at(3 + 3.9)) == nil)
        #expect(run.isActive)
        if let id = run.settle(now: at(3 + Run.settleDelay)) { list.touch(id) }
        #expect(!run.isActive)
        #expect(list.order == ["A", "B", "C", "D"])
    }

    @Test func onlyTheTabSettledOnMovesUpAfterTheDelay() {
        var list = List(order: ["A", "B", "C", "D"])
        var run = Run()
        var cur = "A"
        cur = run.swipe(from: cur, by: 1, live: list.order, now: at(0))!   // B
        cur = run.swipe(from: cur, by: 1, live: list.order, now: at(1))!   // C
        cur = run.swipe(from: cur, by: 1, live: list.order, now: at(2))!   // D
        cur = run.swipe(from: cur, by: -1, live: list.order, now: at(3))!  // C
        #expect(cur == "C")
        // Each swipe restarts the wait: 4 s after the first ones is too early.
        #expect(run.settle(now: at(4.5)) == nil)
        #expect(run.settle(now: at(6.99)) == nil)
        let settled = run.settle(now: at(7))
        #expect(settled == "C")
        if let settled { list.touch(settled) }
        #expect(list.order == ["C", "A", "B", "D"])
    }

    @Test func neighboursDontShiftDuringARunEvenIfTheListChanges() {
        var run = Run()
        let start = ["A", "B", "C"]
        var cur = run.swipe(from: "A", by: 1, live: start, now: at(0))!
        #expect(cur == "B")
        // Something reorders the live list mid-run (B marked used elsewhere): the run keeps its own order.
        let reordered = ["B", "A", "C"]
        #expect(run.neighbor(of: cur, by: 1, live: reordered) == "C")
        #expect(run.neighbor(of: cur, by: -1, live: reordered) == "A")
        cur = run.swipe(from: cur, by: 1, live: reordered, now: at(1))!
        #expect(cur == "C")
        // A tab closed mid-run drops out of the frozen order.
        #expect(run.neighbor(of: "C", by: -1, live: ["A", "C"]) == "A")
    }

    @Test func anotherSwitchCancelsThePendingMove() {
        var run = Run()
        _ = run.swipe(from: "A", by: 1, live: ["A", "B", "C"], now: at(0))
        run.cancel()
        #expect(run.settle(now: at(10)) == nil)
        // With no run, the live order is used again.
        #expect(run.neighbor(of: "B", by: 1, live: ["B", "A", "C"]) == "A")
    }

    @Test func aRunOnAnotherTabStartsFresh() {
        var run = Run()
        _ = run.swipe(from: "A", by: 1, live: ["A", "B", "C"], now: at(0))   // on B
        // The app ended up on C some other way without telling the run: a swipe from C starts a new run there.
        let next = run.swipe(from: "C", by: 1, live: ["C", "A", "B"], now: at(1))
        #expect(next == "A")
        #expect(run.run?.origin == "C")
        #expect(run.finish() == "A")
    }

    @Test func bumpingIntoTheEndKeepsWaiting() {
        var run = Run()
        _ = run.swipe(from: "A", by: 1, live: ["A", "B"], now: at(0))
        #expect(run.swipe(from: "B", by: 1, live: ["A", "B"], now: at(3)) == nil)
        #expect(run.settle(now: at(5)) == nil)
        #expect(run.settle(now: at(7)) == "B")
        // No run, first tab, swiping back: nothing happens, no run starts.
        var idle = Run()
        #expect(idle.swipe(from: "A", by: -1, live: ["A", "B"], now: at(0)) == nil)
        #expect(!idle.isActive)
    }

    @Test func finishingEarlyAppliesTheSameRule() {
        var run = Run()
        _ = run.swipe(from: "A", by: 1, live: ["A", "B"], now: at(0))
        #expect(run.finish() == "B")
        #expect(run.finish() == nil)
        _ = run.swipe(from: "A", by: 1, live: ["A", "B"], now: at(0))
        _ = run.swipe(from: "B", by: -1, live: ["A", "B"], now: at(1))
        #expect(run.finish() == nil)
    }

    private struct T { var id: String; var pinned = false; var order: Double; var used: Double }

    @Test func recencyKeepsPinsOnTopThenNewestFirst() {
        let tabs = [T(id: "p2", pinned: true, order: 5, used: 50), T(id: "a", order: 1, used: 10), T(id: "p1", pinned: true, order: 2, used: 0),
                    T(id: "b", order: 2, used: 30), T(id: "c", order: 3, used: 10)]
        let ids = TabRecency.order(tabs, id: \.id, pinned: \.pinned, manualOrder: \.order,
                                   lastUsed: { Date(timeIntervalSince1970: $0.used) })
        // Ties fall back to the newest-made first (c was made after a).
        #expect(ids == ["p1", "p2", "b", "c", "a"])
    }
}
