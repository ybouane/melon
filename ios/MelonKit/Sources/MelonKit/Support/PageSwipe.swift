import Foundation

/// Back and forward by swiping anywhere on a web page (swipe right = back, left = forward), decided without UI so it can
/// be tested. The swipe only takes the touch when the page clearly isn't using it: the move is clearly horizontal and
/// started quickly (not a long press or a text selection), the step exists, the page isn't zoomed or scrollable sideways
/// toward the finger, no sideways scroller sits under the finger, and the page's own report on the touch (an injected
/// script: `touch-action`, overflow scrollers, range inputs, non-passive `touchmove` listeners, `preventDefault`, a nearby
/// selection) doesn't claim it. Touches starting at the screen edge are left to WebKit's own edge swipe.
public enum PageSwipe {
    public enum Step: Equatable, Sendable {
        case back, forward
    }

    /// Points from either side where WebKit's built-in edge swipe owns the touch.
    public static let edgeZone: Double = 22
    /// Movement before the direction is judged.
    public static let decisionDistance: Double = 8
    /// Horizontal travel must beat vertical travel by this much.
    public static let horizontalRatio: Double = 1.8
    /// A touch that rested longer than this before moving is a long press, a drag or a selection, never a swipe.
    public static let maxRestBeforeMove: Double = 0.3
    /// How long a started swipe waits for the page's report on the touch before going ahead without it.
    public static let reportTimeout: Double = 0.15
    /// Fraction of the width that commits on release.
    public static let commitFraction: Double = 0.35
    /// A flick commits with less travel: at least this fast (points per second) in the swipe's direction…
    public static let flickVelocity: Double = 550
    /// …and at least this far.
    public static let flickMinimumDistance: Double = 40
    /// How far the page gives when pulled the wrong way.
    public static let backwardLimit: Double = 18
    /// Where the page behind starts, as a fraction of the width (the parallax of Safari's swipe).
    public static let parallax: Double = 0.3

    /// What the page's script said about the current touch.
    public struct Report: Equatable, Sendable {
        /// The touchstart report arrived.
        public var started = false
        /// The touched element (or an ancestor) uses sideways moves: scroller, `touch-action`, slider, listener, selection.
        public var claimed = false
        /// The first touchmove report arrived.
        public var moved = false
        /// The page called `preventDefault` on the touch.
        public var consumed = false

        public init(started: Bool = false, claimed: Bool = false, moved: Bool = false, consumed: Bool = false) {
            self.started = started
            self.claimed = claimed
            self.moved = moved
            self.consumed = consumed
        }

        public enum Verdict: Equatable, Sendable { case allow, refuse, wait }

        /// Whether the page lets the swipe have the touch, `waited` seconds after it began.
        public func verdict(waited: Double) -> Verdict {
            if claimed || consumed { return .refuse }
            if started && moved { return .allow }
            // A page whose script never answers (a PDF, a frozen page, a frame without the script) doesn't hold it up.
            return waited >= PageSwipe.reportTimeout ? .allow : .wait
        }
    }

    /// The native facts about the touch, sampled while it moves.
    public struct Touch: Equatable, Sendable {
        public var startX: Double
        public var width: Double
        public var dx: Double
        public var dy: Double
        /// Seconds from touch down until it first moved `decisionDistance`.
        public var restedFor: Double
        public var touchCount: Int
        public var canGoBack: Bool
        public var canGoForward: Bool
        /// Whether the web view's own scroll view can still scroll toward the leading / trailing side (zoomed in, wide page).
        public var pageScrollsLeft: Bool
        public var pageScrollsRight: Bool
        public var isZoomed: Bool
        /// A sideways scroller (an overflow area WebKit backs with its own scroll view) is under the finger.
        public var scrollerUnderFinger: Bool
        /// WebKit's edge swipe is on (the edge zone is left to it).
        public var edgeSwipeEnabled: Bool

        public init(startX: Double, width: Double, dx: Double, dy: Double, restedFor: Double, touchCount: Int = 1,
                    canGoBack: Bool, canGoForward: Bool, pageScrollsLeft: Bool = false, pageScrollsRight: Bool = false,
                    isZoomed: Bool = false, scrollerUnderFinger: Bool = false, edgeSwipeEnabled: Bool = true) {
            self.startX = startX
            self.width = width
            self.dx = dx
            self.dy = dy
            self.restedFor = restedFor
            self.touchCount = touchCount
            self.canGoBack = canGoBack
            self.canGoForward = canGoForward
            self.pageScrollsLeft = pageScrollsLeft
            self.pageScrollsRight = pageScrollsRight
            self.isZoomed = isZoomed
            self.scrollerUnderFinger = scrollerUnderFinger
            self.edgeSwipeEnabled = edgeSwipeEnabled
        }
    }

    public enum Refusal: Equatable, Sendable {
        case edge, multiTouch, notHorizontal, rested, unavailable, zoomed, pageScrolls, scroller, pageClaims
    }

    public enum Judgement: Equatable, Sendable {
        /// Not moved far enough to tell.
        case undecided
        case refuse(Refusal)
        /// The swipe may take the touch; `wait` while the page's report is still on its way.
        case take(Step)
        case wait(Step)
    }

    /// Swiping right goes back (the page behind comes in from the left), left goes forward.
    public static func step(_ dx: Double) -> Step? {
        dx > 0 ? .back : dx < 0 ? .forward : nil
    }

    /// Refusals known the moment the finger lands (so vertical scrolling never waits on the swipe for them).
    public static func refusalAtTouchDown(startX: Double, width: Double, touchCount: Int, canGoBack: Bool, canGoForward: Bool,
                                          isZoomed: Bool, edgeSwipeEnabled: Bool) -> Refusal? {
        if touchCount > 1 { return .multiTouch }
        if edgeSwipeEnabled, startX < edgeZone || startX > width - edgeZone { return .edge }
        if !canGoBack && !canGoForward { return .unavailable }
        if isZoomed { return .zoomed }
        return nil
    }

    /// Whether the swipe takes this touch, given what is known so far.
    public static func judge(_ t: Touch, report: Report, waited: Double = 0) -> Judgement {
        if let r = refusalAtTouchDown(startX: t.startX, width: t.width, touchCount: t.touchCount, canGoBack: t.canGoBack,
                                      canGoForward: t.canGoForward, isZoomed: t.isZoomed, edgeSwipeEnabled: t.edgeSwipeEnabled) {
            return .refuse(r)
        }
        guard hypot(t.dx, t.dy) >= decisionDistance else { return .undecided }
        guard abs(t.dx) > abs(t.dy) * horizontalRatio, let step = step(t.dx) else { return .refuse(.notHorizontal) }
        if t.restedFor > maxRestBeforeMove { return .refuse(.rested) }
        if !(step == .back ? t.canGoBack : t.canGoForward) { return .refuse(.unavailable) }
        // Finger moving right reveals the left side of the page: if there is any, the page scrolls instead.
        if step == .back ? t.pageScrollsLeft : t.pageScrollsRight { return .refuse(.pageScrolls) }
        if t.scrollerUnderFinger { return .refuse(.scroller) }
        switch report.verdict(waited: waited) {
        case .refuse: return .refuse(.pageClaims)
        case .wait: return .wait(step)
        case .allow: return .take(step)
        }
    }

    /// How far the page has travelled toward the step, 0…1.
    public static func progress(dx: Double, width: Double, step: Step) -> Double {
        guard width > 0 else { return 0 }
        let along = step == .back ? dx : -dx
        return min(1, max(0, along / width))
    }

    /// Where the current page sits (back: it slides right with the finger; forward: the next page slides over it from the
    /// right). Pulled the other way, it gives a little and stops.
    public static func offset(dx: Double, step: Step) -> Double {
        let along = step == .back ? dx : -dx
        let v = along >= 0 ? along : -ToolbarGestures.rubberBand(-along, limit: backwardLimit)
        return step == .back ? v : -v
    }

    /// Whether letting go now would step (drives the arrow's armed look).
    public static func isArmed(dx: Double, width: Double, step: Step) -> Bool {
        progress(dx: dx, width: width, step: step) >= commitFraction
    }

    /// The decision when the finger lifts.
    public static func shouldCommit(dx: Double, velocity: Double, width: Double, step: Step) -> Bool {
        let along = step == .back ? dx : -dx
        let speed = step == .back ? velocity : -velocity
        if speed < -flickVelocity / 2 { return false }  // flung back the other way
        if progress(dx: dx, width: width, step: step) >= commitFraction { return true }
        return speed >= flickVelocity && along >= flickMinimumDistance
    }
}
