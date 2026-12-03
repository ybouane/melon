import Foundation

/// The browser bar's gesture decisions, kept free of UI so they can be tested: when the bar shrinks to the mini address bar at
/// the top of the page and when it comes back, from scrolling or from a swipe on a page that can't scroll (a full-screen
/// dialog). (Back and forward are a swipe on the page itself: `PageSwipe`; tab switching runs are `TabSwipeRun`.)
public enum ToolbarGestures {
    /// Resistance that never quite reaches `limit`: small drags move almost 1:1, long drags flatten out.
    public static func rubberBand(_ x: Double, limit: Double) -> Double {
        guard limit > 0, x != 0 else { return 0 }
        let d = abs(x)
        let banded = limit * (1 - 1 / (d * 0.55 / limit + 1))
        return x < 0 ? -banded : banded
    }

    // MARK: Bar state

    public enum ChromeState: Equatable, Sendable {
        /// `[•••] [ address ] [▣ n]` at the bottom.
        case full
        /// The mini address bar at the top of the page; the bottom of the page is free. It always stays: a tap brings the
        /// full bar back.
        case collapsed
    }

    public struct ScrollSample: Equatable, Sendable {
        /// Content offset measured from the top inset (0 = top of the page).
        public var y: Double
        /// Change since the last sample (positive = reading down the page).
        public var dy: Double
        /// The largest in-range offset; beyond it the scroll view is bouncing at the bottom.
        public var maxY: Double
        /// Whether the page is tall enough to bother collapsing for.
        public var isScrollable: Bool

        public init(y: Double, dy: Double, maxY: Double, isScrollable: Bool) {
            self.y = y
            self.dy = dy
            self.maxY = maxY
            self.isScrollable = isScrollable
        }
    }

    public enum Scroll {
        public static let topSlop: Double = 4
        public static let collapseDelta: Double = 6
        public static let revealDelta: Double = 10

        /// The bar state after a user-driven scroll sample (tracking or decelerating).
        public static func next(_ state: ChromeState, _ s: ScrollSample) -> ChromeState {
            if s.y <= topSlop { return .full }
            switch state {
            case .full:
                return s.dy > collapseDelta && s.isScrollable ? .collapsed : .full
            case .collapsed:
                // Scrolling back up brings the bar back; the bounce at the bottom of the page also moves up, so it doesn't count.
                return s.dy < -revealDelta && s.y <= s.maxY ? .full : .collapsed
            }
        }
    }

    /// A vertical swipe on the page, whether or not the page scrolled with it: a page that can't scroll (a full-screen
    /// dialog, a page that blocks scrolling) still lets the bar get out of the way of the buttons at its bottom.
    public enum Swipe {
        /// Finger travel before a swipe counts.
        public static let distance: Double = 36
        /// Vertical travel must clearly beat horizontal travel (a horizontal swipe is back/forward).
        public static let verticalBias: Double = 1.4

        /// The bar state for a swipe so far (`dy` < 0: the finger moved up, reading on down the page), or nil to leave it.
        /// `scrolled`: the page scrolled with this swipe (the scroll rule already decides then, except to collapse).
        public static func next(_ state: ChromeState, dx: Double, dy: Double, scrolled: Bool) -> ChromeState? {
            guard abs(dy) >= distance, abs(dy) > abs(dx) * verticalBias else { return nil }
            if dy < 0 { return state == .full ? .collapsed : nil }
            return state == .collapsed && !scrolled ? .full : nil
        }
    }
}
