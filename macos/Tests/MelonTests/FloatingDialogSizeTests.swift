import AppKit
import MelonVault
import SwiftUI
import XCTest
@testable import Melon

/// the recovery-key dialog grew to the screen's height (and rendered black): the hosting view resized its
/// panel to the SwiftUI content's reported size. A dialog keeps the size it asks for, never taller than its window.
@MainActor
final class FloatingDialogSizeTests: XCTestCase {
    func testRecoveryKeyDialogFitsItsWindow() throws {
        _ = NSApplication.shared
        let parent = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 1200, height: 800), styleMask: [.titled], backing: .buffered, defer: false)
        parent.orderFront(nil)
        defer { parent.orderOut(nil) }
        let words = try XCTUnwrap(Vault.recoveryWords(from: Data(repeating: 7, count: 32)))
        let d = FloatingDialog()
        d.present(RecoveryKeyView(words: words, mode: .setup, done: { _ in }, cancel: {}), size: NSSize(width: 520, height: 530), over: parent, outside: .nudge, onClose: {})
        defer { d.close() }
        for _ in 0..<5 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        let f = try XCTUnwrap(d.panel?.frame)
        print("recovery dialog frame:", f)
        XCTAssertEqual(f.width, 520, accuracy: 1)
        XCTAssertLessThanOrEqual(f.height, parent.frame.height)
        XCTAssertGreaterThanOrEqual(f.height, 400)
        if let dir = ProcessInfo.processInfo.environment["MELON_RENDER_DIR"], let v = d.panel?.contentView,
           let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
            v.cacheDisplay(in: v.bounds, to: rep)
            try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("recovery-dialog.png"))
        }
    }
}

final class RecoveryKeyTextTests: XCTestCase {
    func testTextListsEveryWordNumbered() {
        let words = (1...24).map { "w\($0)" }
        let t = RecoveryKeyView.text(words, date: Date(timeIntervalSince1970: 0))
        XCTAssertTrue(t.contains(" 1. w1\n"))
        XCTAssertTrue(t.contains("24. w24\n"))
        XCTAssertEqual(t.components(separatedBy: "\n").filter { $0.range(of: #"^\s?\d+\. "#, options: .regularExpression) != nil }.count, 24)
    }
}
