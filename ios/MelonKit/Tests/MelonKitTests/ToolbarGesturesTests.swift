import Testing
@testable import MelonKit

@Suite("Toolbar gestures")
struct ToolbarGesturesTests {
    typealias D = ToolbarGestures.Discard
    typealias S = ToolbarGestures.Scroll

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
        // Small drags follow closely-ish, never past the finger.
        #expect(ToolbarGestures.rubberBand(10, limit: 44) > 4)
        #expect(ToolbarGestures.rubberBand(10, limit: 44) < 10)
    }

    @Test func discardNeedsAClearlyHorizontalSwipe() {
        #expect(D.shouldDiscard(dx: 80, dy: 10, predictedDx: 80))
        #expect(D.shouldDiscard(dx: -80, dy: 10, predictedDx: -80))
        #expect(!D.shouldDiscard(dx: 80, dy: 70, predictedDx: 80))   // diagonal
        #expect(!D.shouldDiscard(dx: 40, dy: 0, predictedDx: 60))    // short and slow: springs back
        #expect(D.shouldDiscard(dx: 30, dy: 2, predictedDx: 220))    // flick
        #expect(!D.shouldDiscard(dx: 30, dy: 2, predictedDx: -220))  // flick reversed
        #expect(!D.shouldDiscard(dx: 0, dy: 0, predictedDx: 0))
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
    }

    @Test func hiddenStaysAwayWhileReadingAndReturnsOnScrollUpOrTop() {
        #expect(S.next(.hidden, sample(y: 600, dy: 30)) == .hidden)
        #expect(S.next(.hidden, sample(y: 600, dy: -4)) == .hidden)   // jitter
        #expect(S.next(.hidden, sample(y: 600, dy: -14)) == .full)
        #expect(S.next(.hidden, sample(y: 1, dy: 0)) == .full)
        // The bounce at the bottom of the page moves up but isn't the person scrolling up.
        #expect(S.next(.hidden, sample(y: 5030, dy: -20, maxY: 5000)) == .hidden)
    }
}
