import AppKit
import XCTest
@testable import Melon

/// Which icon an open tab shows, how pages' declared icons rank, and the Copy Link confirmation.
@MainActor
final class FaviconTests: XCTestCase {
    // MARK: - Tab icon choice

    func testPagesOwnIconBeatsTheStoredSiteIcon() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: true, loading: false), .live)
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: false, loading: true), .live)
    }

    func testIconOnItsWayKeepsTheLastOneRatherThanFlashing() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: false, stored: true, lastShown: true, loading: false), .lastShown)
        // Nothing shown yet: the site's stored icon until the page's arrives.
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: false, stored: true, lastShown: false, loading: false), .stored)
    }

    func testNoPageIconFallsBackToTheStoredOne() {
        // An asleep tab, or a page that never declared an icon.
        XCTAssertEqual(TabIconChoice.pick(liveReported: false, liveReady: false, stored: true, lastShown: true, loading: false), .stored)
        XCTAssertEqual(TabIconChoice.pick(liveReported: false, liveReady: false, stored: false, lastShown: false, loading: false), .none)
    }

    func testANewPageLoadingKeepsTheOldIconOnlyWhileLoading() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: false, liveReady: false, stored: false, lastShown: true, loading: true), .lastShown)
        // Loaded and still no icon: the globe, not the previous page's icon.
        XCTAssertEqual(TabIconChoice.pick(liveReported: false, liveReady: false, stored: false, lastShown: true, loading: false), .none)
    }

    func testTabIconFollowsThePageWhenItChangesItsIconFromScript() {
        let images = PageIconImages.shared
        var tab = TabInfo(id: UUID()); tab.url = "https://mail.example.test/inbox"
        let a = Self.pngDataURL(color: .red), b = Self.pngDataURL(color: .blue)
        tab.faviconURL = a
        let first = images.tabIcon(tab)?.image
        XCTAssertNotNil(first)
        tab.faviconURL = b   // the unread count changed
        let second = images.tabIcon(tab)?.image
        XCTAssertNotNil(second)
        XCTAssertFalse(first === second)
        XCTAssertTrue(images.last(tab: tab.id)?.image === second)
        // The page dropped its icon after the load finished: no stale icon, no stored one for this test host.
        tab.faviconURL = nil
        tab.isLoading = false
        XCTAssertNil(images.tabIcon(tab))
    }

    func testToolTabsNeverGetAPageIcon() {
        var tab = TabInfo(id: UUID()); tab.url = "melon://terminal/"
        tab.kind = .tool
        tab.faviconURL = Self.pngDataURL(color: .green)
        XCTAssertNil(PageIconImages.shared.tabIcon(tab))
    }

    func testDataURLsDecode() {
        XCTAssertNotNil(PageIconImages.decodeDataURL(Self.pngDataURL(color: .red)))
        let svg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Crect width='16' height='16' fill='red'/%3E%3C/svg%3E"
        if #available(macOS 14.0, *) { XCTAssertNotNil(PageIconImages.decodeDataURL(svg)) }
        XCTAssertNil(PageIconImages.decodeDataURL("data:image/png;base64,"))
        XCTAssertNil(PageIconImages.decodeDataURL("https://example.com/favicon.ico"))
    }

    // MARK: - Declared icons (FaviconStore)

    func testDeclaredIconsRankTouchThenLargestAndSVGAboveBitmaps() {
        let html = """
        <link rel="icon" href="/16.png" sizes="16x16">
        <link rel="shortcut icon" href="/favicon.ico">
        <link rel="icon" href="/multi.ico" sizes="16x16 48x48">
        <link rel="icon" type="image/svg+xml" href="/icon.svg">
        <link rel="mask-icon" href="/mask.svg" color="#000">
        <link rel="apple-touch-icon-precomposed" href="/touch.png">
        """
        let base = URL(string: "https://example.com/page")!
        let got = FaviconStore.declaredIcons(html: html, base: base).map { $0.0.path }
        XCTAssertEqual(got, ["/touch.png", "/icon.svg", "/multi.ico", "/16.png", "/favicon.ico"])
    }

    func testIconSize() {
        let u = URL(string: "https://e.com/a.png")!
        XCTAssertEqual(FaviconStore.iconSize(sizes: "16x16 32x32", type: nil, url: u), 32)
        XCTAssertEqual(FaviconStore.iconSize(sizes: "any", type: nil, url: u), 4096)
        XCTAssertEqual(FaviconStore.iconSize(sizes: nil, type: "image/svg+xml", url: u), 4096)
        XCTAssertEqual(FaviconStore.iconSize(sizes: nil, type: nil, url: URL(string: "https://e.com/i.SVG")!), 4096)
        XCTAssertEqual(FaviconStore.iconSize(sizes: nil, type: nil, url: u), 0)
    }

    func testStoreIgnoresARootPageThatRedirectedToAnotherSite() {
        let mail = URL(string: "https://mail.example.com/")!
        XCTAssertTrue(FaviconStore.sameSite(mail, URL(string: "https://mail.example.com/u/0/")!))
        XCTAssertTrue(FaviconStore.sameSite(URL(string: "https://example.com/")!, URL(string: "https://www.example.com/")!))
        XCTAssertFalse(FaviconStore.sameSite(mail, URL(string: "https://accounts.example.com/signin")!))
    }

    // MARK: - Copy Link feedback

    func testCopyLinkConfirmsOnTheTabThenClears() async throws {
        let fb = CopyLinkFeedback()
        fb.duration = 0.05
        let pb = NSPasteboard(name: NSPasteboard.Name("melon-test-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        let tab = UUID()
        XCTAssertTrue(fb.copy("https://example.com/a b", tab: tab, pasteboard: pb))
        XCTAssertEqual(pb.string(forType: .string), "https://example.com/a%20b")
        XCTAssertTrue(fb.isShowing(tab))
        XCTAssertFalse(fb.isShowing(UUID()))
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertFalse(fb.isShowing(tab))
        // Nothing to copy: no confirmation.
        XCTAssertFalse(fb.copy("  \n", tab: tab, pasteboard: pb))
        XCTAssertFalse(fb.isShowing(tab))
    }

    func testCopyingAgainRestartsTheConfirmation() async throws {
        let fb = CopyLinkFeedback()
        fb.duration = 0.25
        let pb = NSPasteboard(name: NSPasteboard.Name("melon-test-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        let tab = UUID()
        fb.copy("https://example.com/", tab: tab, pasteboard: pb)
        try await Task.sleep(nanoseconds: 150_000_000)
        fb.copy("https://example.com/", tab: tab, pasteboard: pb)
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertTrue(fb.isShowing(tab), "the first copy's timer must not end the second one's confirmation")
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertFalse(fb.isShowing(tab))
    }

    // MARK: -

    private static func pngDataURL(color: NSColor) -> String {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 32, pixelsHigh: 32, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        color.setFill(); NSRect(x: 0, y: 0, width: 32, height: 32).fill()
        NSGraphicsContext.restoreGraphicsState()
        return "data:image/png;base64," + rep.representation(using: .png, properties: [:])!.base64EncodedString()
    }
}
