import Testing
@testable import MelonKit

@Test func spaceScrubIsLinearWhereverItStarts() {
    // Same travel, same number of Spaces moved, from any start.
    for start in 0..<3 {
        let s = SpaceScrub(start: start, count: 6)
        #expect(s.index(forTravel: 0) == start)
        #expect(s.index(forTravel: 43) == start)                 // under one step: still there
        #expect(s.index(forTravel: 44) == start + 1)
        #expect(s.index(forTravel: 44 * 2 + 10) == start + 2)
        #expect(s.index(forTravel: -44) == max(0, start - 1))
    }
    // The ends hold, and coming back retraces the same Spaces.
    let s = SpaceScrub(start: 4, count: 6)
    #expect(s.index(forTravel: 500) == 5)
    #expect(s.index(forTravel: -500) == 0)
    #expect(s.index(forTravel: -44 * 2) == 2 && s.index(forTravel: 0) == 4)
    #expect(SpaceScrub(start: 9, count: 3).start == 2)
    #expect(SpaceScrub(start: 0, count: 0).index(forTravel: 100) == 0)
}

@Test func spaceScrubStartsOnlyOnASidewaysDrag() {
    #expect(!SpaceScrub.begins(dx: 4, dy: 0))         // a tap's jitter
    #expect(SpaceScrub.begins(dx: 12, dy: 3))
    #expect(SpaceScrub.begins(dx: -12, dy: 3))
    #expect(!SpaceScrub.begins(dx: 10, dy: 12))       // mostly vertical: left to the scroll / panel
}
