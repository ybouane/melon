import AppKit
import XCTest
@testable import Melon

/// Arc's modifier and shortcut table, as Melon applies it.
@MainActor
final class ArcShortcutTests: XCTestCase {
    func testCommandBarReturnModifiers() {
        typealias W = MainWindowController
        XCTAssertEqual(W.commandBarRoute([]), .plain)
        XCTAssertEqual(W.commandBarRoute([.command]), .newTab)
        XCTAssertEqual(W.commandBarRoute([.option]), .split)
        XCTAssertEqual(W.commandBarRoute([.command, .option]), .little)
        XCTAssertEqual(W.commandBarRoute([.shift]), .little)
    }

    func testDefaultKeys() {
        let s = Shortcuts.shared
        func id(_ key: String, _ mods: NSEvent.ModifierFlags) -> String? { s.command(for: KeyCombo(key, mods))?.id }
        XCTAssertEqual(id("n", [.command, .shift]), "newPrivateWindow")
        XCTAssertEqual(id("n", [.command, .control]), "blankWindow")
        XCTAssertEqual(id("n", [.control, .shift]), "newSpace")
        XCTAssertEqual(id("v", [.command, .option]), "openClipboard")
        XCTAssertEqual(id("=", [.control, .shift]), "addSplit")
        XCTAssertEqual(id("←", [.command]), "backAlt")
        XCTAssertEqual(id("→", [.command]), "forwardAlt")
        XCTAssertEqual(id("[", [.command]), "back")
    }
}
