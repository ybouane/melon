import Foundation

/// Tab switching with the address-bar swipe, when tabs are listed most recently used first.
///
/// Opening a tab normally moves it to the top of the list right away. A swipe doesn't: the tabs passed on the way are never
/// moved, the order the swipes step through is frozen for the whole run (so the neighbours never shift under the finger),
/// and only the tab the person settles on moves up, `settleDelay` seconds after the last swipe. Swiping back to where the
/// run began moves nothing. Any other switch (tapping a tab, a new tab, closing one) drops the run without moving anything;
/// the app then marks what it opened as it always does.
public struct TabSwipeRun<ID: Hashable> {
    public static var settleDelay: Double { 4 }

    public struct Run {
        /// The order when the run began.
        public let order: [ID]
        /// The tab the run began on.
        public let origin: ID
        /// The tab the run is on now.
        public fileprivate(set) var current: ID
        public fileprivate(set) var lastSwipe: Date
        public var deadline: Date { lastSwipe.addingTimeInterval(TabSwipeRun.settleDelay) }
    }

    public private(set) var run: Run?

    public init() {}

    public var isActive: Bool { run != nil }

    /// The order swipes step through from `current`: the run's frozen order (less tabs closed since) while a run is on
    /// that tab, otherwise the live one.
    public func order(from current: ID, live: [ID]) -> [ID] {
        guard let run, run.current == current else { return live }
        let present = Set(live)
        let frozen = run.order.filter { present.contains($0) }
        return frozen.contains(current) ? frozen : live
    }

    /// The tab a swipe by `offset` (+1 = next in the list) would show.
    public func neighbor(of current: ID, by offset: Int, live: [ID]) -> ID? {
        let order = order(from: current, live: live)
        guard let i = order.firstIndex(of: current), order.indices.contains(i + offset) else { return nil }
        return order[i + offset]
    }

    /// A swipe from `current`: returns the tab to show (nil past either end). Nothing is
    /// marked as used; the settle deadline moves to `settleDelay` after `now`.
    public mutating func swipe(from current: ID, by offset: Int, live: [ID], now: Date) -> ID? {
        guard let target = neighbor(of: current, by: offset, live: live) else {
            // Bumping into the end still counts as swiping: the run keeps waiting.
            if run?.current == current { run?.lastSwipe = now }
            return nil
        }
        if run?.current == current {
            run?.current = target
            run?.lastSwipe = now
        } else {
            run = Run(order: order(from: current, live: live), origin: current, current: target, lastSwipe: now)
        }
        return target
    }

    /// Something other than a swipe changed the tab: nothing from the run moves.
    public mutating func cancel() { run = nil }

    /// Once the deadline has passed, ends the run and returns the tab to move up (nil when it ended where it began, or
    /// before the deadline, when the run goes on).
    public mutating func settle(now: Date) -> ID? {
        guard let run, now >= run.deadline else { return nil }
        return finish()
    }

    /// Ends the run now (the tab list is about to be shown, the app goes to the background): same result as settling.
    public mutating func finish() -> ID? {
        defer { run = nil }
        guard let run, run.current != run.origin else { return nil }
        return run.current
    }
}

extension TabSwipeRun: Sendable where ID: Sendable {}
extension TabSwipeRun.Run: Sendable where ID: Sendable {}

/// Most-recently-used order for a tab list: pinned tabs keep their own order on top, the rest newest first.
public enum TabRecency {
    public static func order<T, ID>(_ tabs: [T], id: (T) -> ID, pinned: (T) -> Bool, manualOrder: (T) -> Double,
                                    lastUsed: (T) -> Date) -> [ID] {
        let pins = tabs.filter(pinned).sorted { manualOrder($0) < manualOrder($1) }
        // Ties (tabs never opened since they were made) fall back to the manual order, newest first, so it is stable.
        let rest = tabs.filter { !pinned($0) }.sorted {
            let a = lastUsed($0), b = lastUsed($1)
            return a != b ? a > b : manualOrder($0) > manualOrder($1)
        }
        return (pins + rest).map(id)
    }
}
