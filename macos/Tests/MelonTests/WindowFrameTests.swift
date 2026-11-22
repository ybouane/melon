import XCTest
@testable import Melon

/// The main window reopens at its last size, fitted to today's screens (owner report, 2026-11-22: it reopened tiny).
final class WindowFrameTests: XCTestCase {
    let minSize = NSSize(width: 740, height: 500)
    let laptop = NSRect(x: 0, y: 0, width: 1512, height: 944)

    func testKeepsASavedFrameThatFits() {
        let saved = NSRect(x: 100, y: 40, width: 1300, height: 860)
        XCTAssertEqual(MainWindowController.fittedFrame(saved, minSize: minSize, screens: [laptop]), saved)
    }

    func testShrinksAndMovesAFrameFromABiggerScreen() {
        let saved = NSRect(x: 900, y: 300, width: 2400, height: 1350)   // last used on a 27" display, now unplugged
        let f = MainWindowController.fittedFrame(saved, minSize: minSize, screens: [laptop])!
        XCTAssertEqual(f.size, laptop.size)
        XCTAssertTrue(laptop.contains(f))
    }

    func testUsesTheScreenTheWindowWasOn() {
        let external = NSRect(x: 1512, y: 0, width: 2560, height: 1410)
        let saved = NSRect(x: 1700, y: 100, width: 1800, height: 1100)
        XCTAssertEqual(MainWindowController.fittedFrame(saved, minSize: minSize, screens: [laptop, external]), saved)
    }

    func testIgnoresTheMinimumSizeTheOldBugSaved() {
        XCTAssertNil(MainWindowController.fittedFrame(NSRect(x: 402, y: 797, width: 751, height: 500), minSize: minSize, screens: [laptop]))
    }
}
