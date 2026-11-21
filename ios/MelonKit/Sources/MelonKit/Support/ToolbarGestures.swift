import Foundation

/// The browser bar's gesture decisions, kept free of UI so they can be tested: the history scrub on the full address pill,
/// the discard fling on the minimized pill, and when the bar collapses, hides and comes back while the page scrolls.
public enum ToolbarGestures {
    /// Resistance that never quite reaches `limit`: small drags move almost 1:1, long drags flatten out.
    public static func rubberBand(_ x: Double, limit: Double) -> Double {
        guard limit > 0, x != 0 else { return 0 }
        let d = abs(x)
        let banded = limit * (1 - 1 / (d * 0.55 / limit + 1))
        return x < 0 ? -banded : banded
    }

    // MARK: History scrub (press and hold the address, then slide)

    public enum HistoryStep: Equatable, Sendable {
        case back, forward
    }

    public enum History {
        /// How long the address must be held before sliding scrubs history instead of switching tabs.
        public static let holdDuration: Double = 0.35
        /// Travel (points) that commits a step on release.
        public static let commitDistance: Double = 56
        /// A quick flick commits with less travel: the release velocity's projected end must pass this…
        public static let flickProjectedDistance: Double = 140
        /// …and the finger must still have moved at least this far.
        public static let flickMinimumDistance: Double = 24
        /// The furthest the pill follows the finger when the step is available, and when it is not.
        public static let followLimit: Double = 44
        public static let blockedLimit: Double = 10

        /// Sliding right goes back (the page behind comes in from the left, as in Safari), left goes forward.
        public static func direction(_ dx: Double) -> HistoryStep? {
            dx > 0 ? .back : dx < 0 ? .forward : nil
        }

        public static func isAvailable(_ step: HistoryStep, canGoBack: Bool, canGoForward: Bool) -> Bool {
            step == .back ? canGoBack : canGoForward
        }

        /// Where the pill sits while the finger is `dx` away from where it started.
        public static func offset(_ dx: Double, canGoBack: Bool, canGoForward: Bool) -> Double {
            guard let step = direction(dx) else { return 0 }
            let limit = isAvailable(step, canGoBack: canGoBack, canGoForward: canGoForward) ? followLimit : blockedLimit
            return rubberBand(dx, limit: limit)
        }

        /// Whether the drag has gone far enough that letting go now would step (drives the arrow and the haptic tick).
        public static func isArmed(_ dx: Double, canGoBack: Bool, canGoForward: Bool) -> Bool {
            guard let step = direction(dx) else { return false }
            return abs(dx) >= commitDistance && isAvailable(step, canGoBack: canGoBack, canGoForward: canGoForward)
        }

        /// The step to take when the finger lifts, if any.
        public static func decide(dx: Double, predictedDx: Double, canGoBack: Bool, canGoForward: Bool) -> HistoryStep? {
            guard let step = direction(dx), isAvailable(step, canGoBack: canGoBack, canGoForward: canGoForward) else { return nil }
            if abs(dx) >= commitDistance { return step }
            // A flick counts only when it keeps going the same way.
            let flick = abs(dx) >= flickMinimumDistance && abs(predictedDx) >= flickProjectedDistance && (predictedDx > 0) == (dx > 0)
            return flick ? step : nil
        }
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
