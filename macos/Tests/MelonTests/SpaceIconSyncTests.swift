import AppKit
import XCTest
@testable import Melon

final class SpaceIconSyncTests: XCTestCase {
    func testAnUploadedIconTravelsSmallAndArrivesOnAnotherDevice() throws {
        guard ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"] != nil else { throw XCTSkip("needs MELON_APP_SUPPORT (never the real data folder)") }
        let big = NSImage(size: NSSize(width: 1024, height: 1024))
        big.lockFocus(); NSColor.systemOrange.setFill(); NSRect(x: 0, y: 0, width: 1024, height: 1024).fill()
        NSColor.white.setFill(); NSBezierPath(ovalIn: NSRect(x: 200, y: 200, width: 600, height: 600)).fill(); big.unlockFocus()
        let icon = try XCTUnwrap(SpaceIcons.store(big))
        let data = try XCTUnwrap(SpaceIcons.syncData(for: icon))
        let png = try XCTUnwrap(Data(base64Encoded: data))
        XCTAssertLessThan(png.count, 24 * 1024)
        XCTAssertEqual(NSBitmapImageRep(data: png)?.pixelsWide, 96)
        // Another device: the same id, no file yet.
        let other = "img:" + UUID().uuidString
        XCTAssertTrue(SpaceIcons.adopt(icon: other, data: data))
        XCTAssertNotNil(SpaceIcons.image(for: other))
        XCTAssertFalse(SpaceIcons.adopt(icon: other, data: data))          // already there
        XCTAssertFalse(SpaceIcons.adopt(icon: "img:../evil", data: data))  // never outside the icons folder
        XCTAssertNil(SpaceIcons.syncData(for: "🚀"))
    }
}
