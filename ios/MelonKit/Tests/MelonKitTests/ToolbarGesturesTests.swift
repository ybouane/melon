import Testing
@testable import MelonKit

@Suite("Toolbar gestures")
struct ToolbarGesturesTests {
    typealias S = ToolbarGestures.Scroll
    typealias W = ToolbarGestures.Swipe

    @Test func rubberBandIsMonotonicSymmetricAndBounded() {
        #expect(ToolbarGestures.rubberBand(0, limit: 44) == 0)
        #expect(ToolbarGestures.rubberBand(10, limit: 0) == 0)
        var last = 0.0
        for x in stride(from: 1.0, through: 2000, by: 7) {
            let v = ToolbarGestures.rubberBand(x, limit: 44)
            #expect(v > last && v < 44)
            #expect(ToolbarGestures.rubberBand(-x, limit: 44) == -v)
            last = v
        }
        #expect(ToolbarGestures.rubberBand(10, limit: 44) > 4)
        #expect(ToolbarGestures.rubberBand(10, limit: 44) < 10)
    }

    private func sample(y: Double, dy: Double, maxY: Double = 5000, scrollable: Bool = true) -> ToolbarGestures.ScrollSample {
        .init(y: y, dy: dy, maxY: maxY, isScrollable: scrollable)
    }

    @Test func collapsesOnScrollDownAndExpandsOnScrollUp() {
        #expect(S.next(.full, sample(y: 300, dy: 8)) == .collapsed)
        #expect(S.next(.full, sample(y: 300, dy: 8, scrollable: false)) == .full)
        #expect(S.next(.full, sample(y: 300, dy: 3)) == .full)
        #expect(S.next(.collapsed, sample(y: 300, dy: -12)) == .full)
        #expect(S.next(.collapsed, sample(y: 300, dy: -5)) == .collapsed)
        #expect(S.next(.collapsed, sample(y: 2, dy: 0)) == .full)
        // The bounce at the bottom of the page moves up but isn't the person scrolling up.
        #expect(S.next(.collapsed, sample(y: 5030, dy: -20, maxY: 5000)) == .collapsed)
    }

    @Test func aSwipeOnAPageThatCantScrollMovesTheBar() {
        // Finger up (reading on): the bar goes to the top, scrolling or not.
        #expect(W.next(.full, dx: 0, dy: -40, scrolled: false) == .collapsed)
        #expect(W.next(.full, dx: 0, dy: -40, scrolled: true) == .collapsed)
        #expect(W.next(.collapsed, dx: 0, dy: -60, scrolled: false) == nil)
        // Finger down: back to the full bar, unless the page scrolled up with it (the scroll rule decides then).
        #expect(W.next(.collapsed, dx: 0, dy: 40, scrolled: false) == .full)
        #expect(W.next(.collapsed, dx: 0, dy: 40, scrolled: true) == nil)
        #expect(W.next(.full, dx: 0, dy: 80, scrolled: false) == nil)
        // Short or sideways (back/forward) swipes don't count.
        #expect(W.next(.full, dx: 0, dy: -20, scrolled: false) == nil)
        #expect(W.next(.full, dx: 50, dy: -40, scrolled: false) == nil)
    }
}
