import AppKit
import XCTest
@testable import Melon

/// A loaded tab's icon comes from the page's own declared icons at full size, not only Chromium's 16-point decode
/// (owner report, 2026-11-23: loaded tabs looked blurrier than asleep ones on chatgpt.com, notion.so).
@MainActor
final class FaviconCandidateTests: XCTestCase {
    private func icon(_ url: String, _ sizes: [Int] = [], default d: Bool = false) -> FaviconCandidate {
        FaviconCandidate(url: url, kind: .icon, sizes: sizes, isDefault: d)
    }
    private func touch(_ url: String, _ sizes: [Int] = []) -> FaviconCandidate {
        FaviconCandidate(url: url, kind: .touch, sizes: sizes)
    }

    // MARK: - Parsing what the engine reports

    func testCandidateParsesTheEngineDictionary() {
        let c = FaviconCandidate(["url": "https://e.com/a.png", "type": "touch", "sizes": [180, 0], "isDefault": false])
        XCTAssertEqual(c, FaviconCandidate(url: "https://e.com/a.png", kind: .touch, sizes: [180, 0]))
        XCTAssertEqual(FaviconCandidate(["url": "https://e.com/favicon.ico", "type": "icon", "isDefault": true])?.isDefault, true)
        XCTAssertNil(FaviconCandidate(["url": "https://e.com/a.png", "type": "mask"]))
        XCTAssertNil(FaviconCandidate(["type": "icon"]))
    }

    func testVectorDetection() {
        XCTAssertTrue(icon("https://e.com/icon.SVG?v=2").isVector)
        XCTAssertTrue(icon("data:image/svg+xml,%3Csvg%3E").isVector)
        XCTAssertTrue(icon("https://e.com/icon.png", [0]).isVector, "sizes=\"any\"")
        XCTAssertTrue(icon("https://e.com/icon.png", [0, 16]).isVector, "sizes=\"any 16x16\"")
        XCTAssertFalse(icon("https://e.com/icon.png", [32]).isVector)
        XCTAssertFalse(icon("data:image/png;base64,AAAA").isVector)
        XCTAssertEqual(icon("https://e.com/m.ico", [16, 48, 32]).largest, 48)
        XCTAssertNil(icon("https://e.com/m.ico", [0]).largest)
    }

    // MARK: - Ranking

    /// What chatgpt.com declares (curl, 2026-11-23).
    func testChatGPTPicksItsSVG() {
        let cs = [icon("https://chatgpt.com/cdn/assets/favicon.6a33781f61.svg"),
                  icon("https://chatgpt.com/cdn/assets/favicon-48x48.7d42b2e65f.png", [48]),
                  touch("https://chatgpt.com/cdn/assets/favicon-180x180.9e0103ce69.png", [180])]
        XCTAssertEqual(FaviconRanking.ranked(cs), [cs[0].url, cs[1].url, cs[2].url])
    }

    /// What notion.so (→ www.notion.com) declares: an undeclared-size .ico (it holds 16–64 px frames) and a touch icon.
    func testNotionTriesItsIcoThenTheTouchIcon() {
        let cs = [icon("https://www.notion.com/front-static/favicon.ico"),
                  touch("https://www.notion.com/front-static/logo-ios.png")]
        XCTAssertEqual(FaviconRanking.ranked(cs), [cs[0].url, cs[1].url])
    }

    func testMultipleSizesUseTheLargestAndTheSmallestBigEnoughWins() {
        let cs = [icon("https://e.com/192.png", [192]), icon("https://e.com/multi.ico", [16, 32, 64]),
                  icon("https://e.com/48.png", [48]), icon("https://e.com/96.png", [96])]
        XCTAssertEqual(FaviconRanking.ranked(cs), ["https://e.com/multi.ico", "https://e.com/96.png",
                                                   "https://e.com/192.png", "https://e.com/48.png"])
    }

    func testIconsNoBiggerThanChromiumsOwnAreLeftOut() {
        let cs = [icon("https://e.com/16.png", [16]), icon("https://e.com/32.png", [16, 32])]
        XCTAssertEqual(FaviconRanking.ranked(cs), [])
    }

    func testSVGBeatsBitmapsAndBitmapsBeatTouchIcons() {
        let cs = [touch("https://e.com/t.png", [180]), icon("https://e.com/256.png", [256]), icon("https://e.com/i.svg")]
        XCTAssertEqual(FaviconRanking.ranked(cs), ["https://e.com/i.svg", "https://e.com/256.png", "https://e.com/t.png"])
    }

    func testTouchIconsRankByDeclaredSizeWithUndeclaredAs180() {
        let cs = [touch("https://e.com/120.png", [120]), touch("https://e.com/plain.png"), touch("https://e.com/512.png", [512])]
        XCTAssertEqual(FaviconRanking.ranked(cs), ["https://e.com/512.png", "https://e.com/plain.png", "https://e.com/120.png"])
    }

    func testTheIconChromiumDecodedLeadsTheUndeclaredOnes() {
        let cs = [icon("https://e.com/a.ico"), icon("https://e.com/b.png"), icon("https://e.com/favicon.ico", default: true)]
        XCTAssertEqual(FaviconRanking.ranked(cs, engineSource: "https://e.com/b.png"),
                       ["https://e.com/b.png", "https://e.com/a.ico", "https://e.com/favicon.ico"])
    }

    func testDataURLsCountAndOtherSchemesDont() {
        let svg = "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", png = "data:image/png;base64,AAAA"
        let cs = [icon("chrome://favicon/x"), icon("blob:https://e.com/1"), icon(png), icon(svg)]
        XCTAssertEqual(FaviconRanking.ranked(cs), [svg, png])
    }

    func testDuplicatesCollapseAndTheListIsCapped() {
        let cs = [icon("https://e.com/a.svg"), icon("https://e.com/a.svg"), icon("https://e.com/1.png", [64]),
                  icon("https://e.com/2.png", [128]), icon("https://e.com/3.png", [256]), icon("https://e.com/4.png", [512])]
        let r = FaviconRanking.ranked(cs)
        XCTAssertEqual(r.count, FaviconRanking.maxCandidates)
        XCTAssertEqual(r.first, "https://e.com/a.svg")
        XCTAssertEqual(Set(r).count, r.count)
    }

    func testAPageThatChangedItsIconsFromScriptNeverFallsBackToItsTouchIcon() {
        let cs = [icon("https://mail.e.com/badge-3.png"), touch("https://mail.e.com/touch.png", [180])]
        XCTAssertEqual(FaviconRanking.ranked(cs, dynamic: false), ["https://mail.e.com/badge-3.png", "https://mail.e.com/touch.png"])
        XCTAssertEqual(FaviconRanking.ranked(cs, dynamic: true), ["https://mail.e.com/badge-3.png"])
    }

    // MARK: - Following script changes

    func testTrackerMarksScriptChangesAndTheNewestListWins() {
        var t = FaviconCandidateTracker()
        let logo = icon("https://e.com/logo.svg"), touchIcon = touch("https://e.com/t.png", [180])
        XCTAssertEqual(t.update([logo, touchIcon], reason: "load"), ["https://e.com/logo.svg", "https://e.com/t.png"])
        XCTAssertFalse(t.dynamic)
        // The framework re-rendered the same <link>s after load: nothing changed.
        _ = t.update([logo, touchIcon], reason: "link")
        XCTAssertFalse(t.dynamic)
        // The page swapped its icon (an unread badge): the newest list, and no touch icon over the badge.
        let badge = icon("https://e.com/badge-1.png", [64])
        XCTAssertEqual(t.update([badge, touchIcon], reason: "link"), ["https://e.com/badge-1.png"])
        XCTAssertTrue(t.dynamic)
        // And again: still the newest.
        XCTAssertEqual(t.update([icon("https://e.com/badge-2.png", [64]), touchIcon], reason: "link"), ["https://e.com/badge-2.png"])
        // A new page: everything starts over.
        XCTAssertEqual(t.update([], reason: "load"), [])
        XCTAssertFalse(t.dynamic)
        XCTAssertEqual(t.update([logo, touchIcon], reason: "load").count, 2)
    }

    func testAMediaQuerySwapIsNotAScriptChange() {
        var t = FaviconCandidateTracker()
        _ = t.update([icon("https://e.com/light.svg")], reason: "load")
        XCTAssertEqual(t.update([icon("https://e.com/dark.svg"), touch("https://e.com/t.png")], reason: "media"),
                       ["https://e.com/dark.svg", "https://e.com/t.png"])
        XCTAssertFalse(t.dynamic)
    }

    func testTheFirstListMayArriveAsALinkChange() {
        var t = FaviconCandidateTracker()
        XCTAssertEqual(t.update([icon("https://e.com/i.svg"), touch("https://e.com/t.png")], reason: "link").count, 2)
        XCTAssertFalse(t.dynamic)
    }

    // MARK: - Live vs sharp

    func testASharpIconBeatsTheLiveOne() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: true, loading: false,
                                          sharpReady: true), .sharp)
    }

    func testWhileTheSharpIconLoadsTheRowKeepsWhatItDrew() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: false, lastShown: true, loading: false,
                                          sharpPending: true, liveChangedSinceShown: false), .lastShown)
        // Nothing drawn yet: Chromium's icon right away.
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: false, lastShown: false, loading: false,
                                          sharpPending: true), .live)
    }

    func testASmallLiveIconWaitsBrieflyForTheSharpOne() {
        // Nothing drawn yet and the sharp copy just started loading: the placeholder (or a sharp stored icon), not
        // Chromium's small decode upscaled.
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: false, lastShown: false, loading: true,
                                          sharpPending: true, holdSmallLive: true), .none)
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: false, loading: true,
                                          sharpPending: true, holdSmallLive: true), .stored)
        // The wait is over (or nothing sharper is coming): the live icon.
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: false, loading: true,
                                          sharpPending: true, holdSmallLive: false), .live)
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: true, lastShown: false, loading: true,
                                          sharpPending: false, holdSmallLive: true), .live)
    }

    func testSiteKeysSeparatePathsOnOneHost() {
        XCTAssertEqual(PageIconImages.siteKeys("https://docs.google.com/spreadsheets/d/1"), ["docs.google.com/spreadsheets", "docs.google.com"])
        XCTAssertEqual(PageIconImages.siteKeys("https://www.github.com/"), ["github.com"])
        XCTAssertEqual(PageIconImages.siteKeys("melon://start"), [])
    }

    func testAChangedLiveIconIsNeverHiddenBehindAnOldSharpOne() {
        XCTAssertEqual(TabIconChoice.pick(liveReported: true, liveReady: true, stored: false, lastShown: true, loading: false,
                                          sharpPending: true, liveChangedSinceShown: true), .live)
    }

    func testTabIconUsesTheSharpCandidateAndFollowsItsChanges() {
        let images = PageIconImages.shared
        var tab = TabInfo(id: UUID()); tab.url = "https://sharp.example.test/"
        tab.faviconURL = Self.pngDataURL(color: .red, side: 32)
        let liveOnly = images.tabIcon(tab)?.image
        XCTAssertEqual(liveOnly.map(SiteIconChoice.pixels), 32)

        let red128 = Self.pngDataURL(color: .red, side: 128)
        tab.faviconCandidates = [red128]
        let sharp = images.tabIcon(tab)?.image
        XCTAssertEqual(sharp.map(SiteIconChoice.pixels), 128)
        XCTAssertEqual(images.sharpURL(for: tab), red128)
        XCTAssertTrue(images.image(red128) === sharp, "surfaces that take a URL get the same image")

        // The page swapped its icon: the new candidate, at once.
        let blue96 = Self.pngDataURL(color: .blue, side: 96)
        tab.faviconCandidates = [blue96]
        let swapped = images.tabIcon(tab)?.image
        XCTAssertEqual(swapped.map(SiteIconChoice.pixels), 96)
        XCTAssertFalse(swapped === sharp)
    }

    func testACandidateNoSharperThanTheLiveIconIsSkipped() {
        let images = PageIconImages.shared
        var tab = TabInfo(id: UUID()); tab.url = "https://blurry.example.test/"
        let live = Self.pngDataURL(color: .green, side: 32)
        tab.faviconURL = live
        tab.faviconCandidates = [Self.pngDataURL(color: .green, side: 24)]
        XCTAssertTrue(images.tabIcon(tab)?.image === images.image(live))
        XCTAssertNil(images.sharpURL(for: tab))
    }

    func testASVGThatDrawsNothingIsNotASharperIcon() {
        // macOS draws chatgpt.com's SVG (fill set on :root from a <style>) fully transparent: fall through to the next.
        let images = PageIconImages.shared
        var tab = TabInfo(id: UUID()); tab.url = "https://blank-svg.example.test/"
        let live = Self.pngDataURL(color: .orange, side: 32)
        tab.faviconURL = live
        let blank = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3C/svg%3E"
        let png64 = Self.pngDataURL(color: .orange, side: 64)
        tab.faviconCandidates = [blank, png64]
        XCTAssertEqual(images.sharpURL(for: tab), png64)
    }

    func testAPrivateTabFetchesNothing() {
        let images = PageIconImages.shared
        var tab = TabInfo(id: UUID()); tab.url = "https://private.example.test/"
        tab.incognito = true
        let live = Self.pngDataURL(color: .purple, side: 32)
        tab.faviconURL = live
        tab.faviconCandidates = ["https://private.example.test/never-fetched.svg"]
        XCTAssertTrue(images.tabIcon(tab)?.image === images.image(live))
        XCTAssertNil(images.sharpURL(for: tab))
    }

    func testTheSessionKeepsCandidateURLsButNotBigDataOnes() throws {
        let big = "data:image/png;base64," + String(repeating: "A", count: 4096)
        XCTAssertEqual(SavedTab.keptCandidates(["https://e.com/i.svg", big]), ["https://e.com/i.svg"])
        XCTAssertNil(SavedTab.keptCandidates([big]))
        XCTAssertNil(SavedTab.keptCandidates(nil))
        var t = SavedTab(url: "https://e.com/", pinned: true, folderId: nil, spaceId: "s", toolKind: nil)
        t.faviconCandidates = ["https://e.com/i.svg"]
        XCTAssertEqual(try JSONDecoder().decode(SavedTab.self, from: JSONEncoder().encode(t)).faviconCandidates, ["https://e.com/i.svg"])
    }

    // MARK: -

    private static func pngDataURL(color: NSColor, side: Int) -> String {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        color.setFill(); NSRect(x: 0, y: 0, width: side, height: side).fill()
        NSGraphicsContext.restoreGraphicsState()
        return "data:image/png;base64," + rep.representation(using: .png, properties: [:])!.base64EncodedString()
    }
}
