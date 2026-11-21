import Foundation
import Testing
@testable import MelonKit

@Suite("Page swipe (back / forward on the page)")
struct PageSwipeTests {
    typealias P = PageSwipe
    private let ready = P.Report(started: true, moved: true)

    private func touch(dx: Double, dy: Double = 0, x: Double = 200, rested: Double = 0.05, back: Bool = true, forward: Bool = true,
                       scrollsLeft: Bool = false, scrollsRight: Bool = false, zoomed: Bool = false, scroller: Bool = false,
                       touches: Int = 1) -> P.Touch {
        .init(startX: x, width: 400, dx: dx, dy: dy, restedFor: rested, touchCount: touches, canGoBack: back, canGoForward: forward,
              pageScrollsLeft: scrollsLeft, pageScrollsRight: scrollsRight, isZoomed: zoomed, scrollerUnderFinger: scroller)
    }

    @Test func rightIsBackLeftIsForward() {
        #expect(P.judge(touch(dx: 20), report: ready) == .take(.back))
        #expect(P.judge(touch(dx: -20), report: ready) == .take(.forward))
        #expect(P.step(0) == nil)
    }

    @Test func waitsForEnoughMovement() {
        #expect(P.judge(touch(dx: 4, dy: 1), report: ready) == .undecided)
    }

    @Test func verticalAndDiagonalMovesStayScrolls() {
        #expect(P.judge(touch(dx: 2, dy: 30), report: ready) == .refuse(.notHorizontal))
        #expect(P.judge(touch(dx: 20, dy: 15), report: ready) == .refuse(.notHorizontal))
        #expect(P.judge(touch(dx: 20, dy: 8), report: ready) == .take(.back))
    }

    @Test func edgesBelongToWebKitsOwnSwipe() {
        #expect(P.judge(touch(dx: 30, x: 10), report: ready) == .refuse(.edge))
        #expect(P.judge(touch(dx: -30, x: 395), report: ready) == .refuse(.edge))
        var t = touch(dx: 30, x: 10)
        t.edgeSwipeEnabled = false
        #expect(P.judge(t, report: ready) == .take(.back))
    }

    @Test func longPressSelectionAndPinchAreLeftAlone() {
        #expect(P.judge(touch(dx: 30, rested: 0.5), report: ready) == .refuse(.rested))
        #expect(P.judge(touch(dx: 30, touches: 2), report: ready) == .refuse(.multiTouch))
        #expect(P.judge(touch(dx: 30, zoomed: true), report: ready) == .refuse(.zoomed))
    }

    @Test func onlyWhenTheStepExists() {
        #expect(P.judge(touch(dx: 30, back: false), report: ready) == .refuse(.unavailable))
        #expect(P.judge(touch(dx: -30, forward: false), report: ready) == .refuse(.unavailable))
        #expect(P.judge(touch(dx: -30, back: false), report: ready) == .take(.forward))
        #expect(P.refusalAtTouchDown(startX: 200, width: 400, touchCount: 1, canGoBack: false, canGoForward: false,
                                     isZoomed: false, edgeSwipeEnabled: true) == .unavailable)
    }

    @Test func sidewaysScrollingContentKeepsTheTouch() {
        // The page itself can scroll toward the finger.
        #expect(P.judge(touch(dx: 30, scrollsLeft: true), report: ready) == .refuse(.pageScrolls))
        #expect(P.judge(touch(dx: -30, scrollsLeft: true), report: ready) == .take(.forward))
        #expect(P.judge(touch(dx: -30, scrollsRight: true), report: ready) == .refuse(.pageScrolls))
        // An overflow scroller under the finger, or the page's script claiming the touch.
        #expect(P.judge(touch(dx: 30, scroller: true), report: ready) == .refuse(.scroller))
        #expect(P.judge(touch(dx: 30), report: .init(started: true, claimed: true, moved: true)) == .refuse(.pageClaims))
        #expect(P.judge(touch(dx: 30), report: .init(started: true, moved: true, consumed: true)) == .refuse(.pageClaims))
    }

    @Test func waitsBrieflyForThePagesReport() {
        let none = P.Report()
        #expect(P.judge(touch(dx: 30), report: none, waited: 0) == .wait(.back))
        #expect(P.judge(touch(dx: 30), report: .init(started: true), waited: 0.05) == .wait(.back))
        #expect(P.judge(touch(dx: 30), report: none, waited: P.reportTimeout) == .take(.back))
        // A late claim still wins over the timeout.
        #expect(P.Report(started: true, claimed: true).verdict(waited: 5) == .refuse)
    }

    @Test func pageFollowsTheFingerAndGivesALittleTheWrongWay() {
        #expect(P.offset(dx: 120, step: .back) == 120)
        #expect(P.offset(dx: -120, step: .forward) == -120)
        let wrong = P.offset(dx: -200, step: .back)
        #expect(wrong < 0 && -wrong < P.backwardLimit)
        let wrongFwd = P.offset(dx: 200, step: .forward)
        #expect(wrongFwd > 0 && wrongFwd < P.backwardLimit)
        #expect(P.progress(dx: 200, width: 400, step: .back) == 0.5)
        #expect(P.progress(dx: -100, width: 400, step: .back) == 0)
        #expect(P.progress(dx: -600, width: 400, step: .forward) == 1)
    }

    @Test func commitsPastAThirdOrOnAFlick() {
        #expect(P.shouldCommit(dx: 150, velocity: 0, width: 400, step: .back))
        #expect(!P.shouldCommit(dx: 100, velocity: 100, width: 400, step: .back))
        #expect(P.shouldCommit(dx: 60, velocity: 900, width: 400, step: .back))
        #expect(!P.shouldCommit(dx: 20, velocity: 900, width: 400, step: .back))      // too short even for a flick
        #expect(!P.shouldCommit(dx: 200, velocity: -800, width: 400, step: .back))    // flung back
        #expect(P.shouldCommit(dx: -150, velocity: 0, width: 400, step: .forward))
        #expect(P.shouldCommit(dx: -60, velocity: -900, width: 400, step: .forward))
        #expect(!P.shouldCommit(dx: -60, velocity: 900, width: 400, step: .forward))
        #expect(P.isArmed(dx: 140, width: 400, step: .back))
        #expect(!P.isArmed(dx: 139, width: 400, step: .back))
    }
}
