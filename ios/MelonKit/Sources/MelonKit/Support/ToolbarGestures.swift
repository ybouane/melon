import Foundation

/// The browser bar's gesture decisions, kept free of UI so they can be tested: the discard fling on the minimized pill, and
/// when the bar collapses, hides and comes back while the page scrolls. (Back and forward are a swipe on the page itself:
/// `PageSwipe`; tab switching runs are `TabSwipeRun`.)
public enum ToolbarGestures {
    /// Resistance that never quite reaches `limit`: small drags move almost 1:1, long drags flatten out.
    public static func rubberBand(_ x: Double, limit: Double) -> Double {
        guard limit > 0, x != 0 else { return 0 }
        let d = abs(x)
        let banded = limit * (1 - 1 / (d * 0.55 / limit + 1))
        return x < 0 ? -banded : banded
    }

    // MARK: Discard (swipe the minimized pill away)

    public enum Discard {
        public static let distance: Double = 64
        public static let flickProjectedDistance: Double = 180
        /// Horizontal travel must clearly beat vertical travel.
        public static let horizontalBias: Double = 1.3

        public static func isHorizontal(dx: Double, dy: Double) -> Bool {
            abs(dx) > abs(dy) * horizontalBias
        }

        public static func shouldDiscard(dx: Double, dy: Double, predictedDx: Double) -> Bool {
            guard isHorizontal(dx: dx, dy: dy), dx != 0 else { return false }
            if abs(dx) >= distance { return true }
            return abs(predictedDx) >= flickProjectedDistance && (predictedDx > 0) == (dx > 0) && abs(dx) >= 16
        }
    }

    // MARK: Bar state while the page scrolls

    public enum ChromeState: Equatable, Sendable {
        /// `[•••] [ address ] [▣ n]`
        case full
        /// The small URL pill.
        case collapsed
        /// Swiped away: nothing on screen until the person scrolls back up, reaches the top, or navigates.
        case hidden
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
                return s.dy < -revealDelta ? .full : .collapsed
            case .hidden:
                // Scrolling back up brings the whole bar back; reading on down keeps it out of the way. The bounce at the
                // bottom of the page also moves up, so it doesn't count.
                return s.dy < -revealDelta && s.y <= s.maxY ? .full : .hidden
            }
        }
    }
}
