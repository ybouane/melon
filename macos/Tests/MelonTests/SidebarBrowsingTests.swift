import AppKit
import UniformTypeIdentifiers
import XCTest
@testable import Melon

/// Little Melon's ⎋, the sidebar's close/unload button, the Favorites grid's drop math and making Melon the default
/// browser (dry run: the Mac's real default never changes).
final class SidebarBrowsingTests: XCTestCase {
    // MARK: ⎋ in Little Melon

    func testPlainEscapeClosesThePeek() {
        XCTAssertTrue(PeekEscape.shouldClose(keyCode: 53, modifiers: [], isRepeat: false, pageFullscreen: false))
        // Caps Lock / the function key don't count as modifiers.
        XCTAssertTrue(PeekEscape.shouldClose(keyCode: 53, modifiers: [.capsLock, .function], isRepeat: false, pageFullscreen: false))
    }

    func testEscapeKeepsThePeekWhenItMeansSomethingElse() {
        XCTAssertFalse(PeekEscape.shouldClose(keyCode: 53, modifiers: [], isRepeat: false, pageFullscreen: true),
                       "⎋ in a full-screen video leaves full screen, not the peek")
        XCTAssertFalse(PeekEscape.shouldClose(keyCode: 53, modifiers: [.command], isRepeat: false, pageFullscreen: false))
        XCTAssertFalse(PeekEscape.shouldClose(keyCode: 53, modifiers: [.option], isRepeat: false, pageFullscreen: false))
        XCTAssertFalse(PeekEscape.shouldClose(keyCode: 53, modifiers: [], isRepeat: true, pageFullscreen: false),
                       "a held ⎋ (that closed a page's dialog) doesn't go on to close the peek")
        XCTAssertFalse(PeekEscape.shouldClose(keyCode: 36, modifiers: [], isRepeat: false, pageFullscreen: false))
    }

    // MARK: The sidebar row's hover button

    func testCloseActionPerSection() {
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: false, asleep: false, active: false), .close)
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: false, asleep: true, active: false), .close)
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: true, asleep: false, active: false), .unload)
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: true, asleep: false, active: true), .unload)
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: true, asleep: true, active: false), .remove)
        XCTAssertEqual(SidebarCloseAction.of(inPinnedSection: true, asleep: true, active: true), .unload,
                       "the tab on screen is never deleted by its button")
    }

    func testUnloadAndRemoveLookDifferent() {
        XCTAssertNotEqual(SidebarCloseAction.unload.symbol, SidebarCloseAction.remove.symbol)
        XCTAssertNotEqual(SidebarCloseAction.unload.help, SidebarCloseAction.remove.help)
        XCTAssertEqual(SidebarCloseAction.close.symbol, "xmark")
    }

    // MARK: Favorites grid

    private let a = UUID(), b = UUID(), c = UUID(), d = UUID(), x = UUID()

    func testTileHalves() {
        XCTAssertFalse(FavoritesDrop.after(x: 10, width: 60))
        XCTAssertTrue(FavoritesDrop.after(x: 30, width: 60))
        XCTAssertFalse(FavoritesDrop.after(x: 30, width: 0), "an unmeasured cell drops before")
    }

    func testDropFromTheListLandsOnThePointersSide() {
        let order = [a, b, c]
        XCTAssertEqual(FavoritesDrop.before(b, after: false, in: order, moving: [x]), b)
        XCTAssertEqual(FavoritesDrop.before(b, after: true, in: order, moving: [x]), c)
        XCTAssertNil(FavoritesDrop.before(c, after: true, in: order, moving: [x]), "after the last one: the end")
        XCTAssertEqual(FavoritesDrop.before(a, after: false, in: order, moving: [x]), a)
    }

    func testDropSkipsTheTabsBeingMoved() {
        let order = [a, b, c, d]
        XCTAssertEqual(FavoritesDrop.before(a, after: true, in: order, moving: [b, c]), d)
        XCTAssertNil(FavoritesDrop.before(c, after: true, in: order, moving: [d]))
    }

    func testLiveReorder() {
        let order = [a, b, c, d]
        // Forward: lands after the target.
        XCTAssertEqual(FavoritesDrop.liveMove(a, over: c, in: order), .some(d))
        XCTAssertEqual(FavoritesDrop.liveMove(a, over: d, in: order), .some(nil), "past the last one: the end")
        // Back: lands before it.
        XCTAssertEqual(FavoritesDrop.liveMove(d, over: b, in: order), .some(b))
        XCTAssertNil(FavoritesDrop.liveMove(a, over: a, in: order))
        XCTAssertNil(FavoritesDrop.liveMove(x, over: a, in: order))
    }

    func testLiveReorderSettlesUnderThePointer() {
        // After each move the dragged tile is where the target was, so hovering on doesn't move it back.
        for (from, to) in [(0, 2), (3, 0), (1, 2), (2, 1), (0, 3)] {
            var order = [a, b, c, d]
            let dragged = order[from], target = order[to]
            guard case .some(let before) = FavoritesDrop.liveMove(dragged, over: target, in: order) else { return XCTFail() }
            order.removeAll { $0 == dragged }
            order.insert(dragged, at: before.flatMap { order.firstIndex(of: $0) } ?? order.endIndex)
            XCTAssertEqual(order.firstIndex(of: dragged), to, "\(from)→\(to)")
            XCTAssertNil(FavoritesDrop.liveMove(dragged, over: order[to], in: order))
        }
    }

    // MARK: Default browser

    private func fakeApp(_ id: String) throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("melon-default-\(UUID().uuidString)")
        let app = root.appendingPathComponent("\(id).app")
        let contents = app.appendingPathComponent("Contents")
        try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
        let plist: [String: Any] = ["CFBundleIdentifier": id, "CFBundlePackageType": "APPL", "CFBundleName": id]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            .write(to: contents.appendingPathComponent("Info.plist"))
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        return app
    }

    @MainActor
    private func make(_ rec: RecordingDefaultAppSetting, app: URL, id: String) -> Bool {
        let saved = DefaultBrowser.setting
        DefaultBrowser.setting = rec
        defer { DefaultBrowser.setting = saved }
        let done = expectation(description: "done")
        var result = false
        DefaultBrowser.makeMelon(app: app, bundleId: id) { ok in result = ok; done.fulfill() }
        wait(for: [done], timeout: 2)
        return result
    }

    @MainActor
    func testMakeDefaultSetsWebLinksThenHTMLFiles() throws {
        let melon = try fakeApp("test.melon.browser"), safari = try fakeApp("test.other.browser")
        let rec = RecordingDefaultAppSetting()
        rec.schemes = ["http": safari, "https": safari]
        rec.types = [UTType.html.identifier: safari]
        XCTAssertTrue(make(rec, app: melon, id: "test.melon.browser"))
        // http first (macOS confirms it, and that sets https too), so https isn't asked for again.
        XCTAssertEqual(rec.calls.first, "http")
        XCTAssertFalse(rec.calls.contains("https"))
        XCTAssertTrue(rec.calls.contains(UTType.html.identifier))
    }

    @MainActor
    func testMakeDefaultStopsWhenDeclined() throws {
        let melon = try fakeApp("test.melon.browser"), safari = try fakeApp("test.other.browser")
        let rec = RecordingDefaultAppSetting()
        rec.schemes = ["http": safari, "https": safari]
        rec.failing = ["http"]
        XCTAssertFalse(make(rec, app: melon, id: "test.melon.browser"))
        XCTAssertEqual(rec.calls, ["http"], "a declined prompt isn't followed by another one")
    }

    @MainActor
    func testMakeDefaultSkipsWhatIsAlreadyMelons() throws {
        let melon = try fakeApp("test.melon.browser")
        let rec = RecordingDefaultAppSetting()
        rec.schemes = ["http": melon, "https": melon]
        rec.types = [UTType.html.identifier: melon, "public.xhtml": melon]
        XCTAssertTrue(make(rec, app: melon, id: "test.melon.browser"))
        XCTAssertEqual(rec.calls, [])
    }

    @MainActor
    func testRefusedHTMLStillCountsAsDefault() throws {
        let melon = try fakeApp("test.melon.browser"), safari = try fakeApp("test.other.browser")
        let rec = RecordingDefaultAppSetting()
        rec.schemes = ["http": safari, "https": safari]
        rec.failing = [UTType.html.identifier]
        XCTAssertTrue(make(rec, app: melon, id: "test.melon.browser"), "links open in Melon even if .html files don't")
    }
}
