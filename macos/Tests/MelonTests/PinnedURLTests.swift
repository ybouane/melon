import XCTest
@testable import Melon

/// Arc's pinned URL: a Pinned-section tab remembers its own page, shows when it browsed away, and can go back, separate
/// the page into Today, or take a new pinned URL; the pinned URL persists and syncs. Synthetic fixture only.
@MainActor
final class PinnedURLTests: XCTestCase {
    /// Space "s": pinned P (home https://home.test/), folder F with tab Q, Today T.
    private func model() -> (BrowserModel, p: UUID, q: UUID, t: UUID, f: UUID) {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        let f = m.newFolder(named: "F", edit: false)
        let p = UUID(), q = UUID(), t = UUID()
        m.performBatch {
            m.insertSyncedTab(id: p, url: "https://home.test/", title: "Home", spaceId: "s", pinned: false, folderId: nil, listPinned: true)
            m.insertSyncedTab(id: q, url: "https://q.test/", title: "Q", spaceId: "s", pinned: false, folderId: f)
            m.insertSyncedTab(id: t, url: "https://today.test/", title: "Today", spaceId: "s", pinned: false, folderId: nil)
        }
        return (m, p, q, t, f)
    }

    func testPinningRemembersThePage() {
        let (m, p, q, t, _) = model()
        XCTAssertEqual(m.info(p)?.pinnedURL, "https://home.test/")
        XCTAssertEqual(m.info(q)?.pinnedURL, "https://q.test/")
        XCTAssertNil(m.info(t)?.pinnedURL)                         // Today tabs have none
        m.togglePinnedSection(t)
        XCTAssertEqual(m.info(t)?.pinnedURL, "https://today.test/")
        m.togglePinnedSection(p)                                     // unpinned: it forgets it
        XCTAssertNil(m.info(p)?.pinnedURL)
    }

    func testAwayOnlyWhenTheAddressReallyDiffers() {
        let (m, p, _, _, _) = model()
        XCTAssertFalse(m.info(p)!.isAwayFromPinned)
        m.setPageForTesting(p, url: "http://www.home.test#top", title: "Home")
        XCTAssertFalse(m.info(p)!.isAwayFromPinned)                 // same page
        m.setPageForTesting(p, url: "https://home.test/article/1", title: "Article")
        XCTAssertTrue(m.info(p)!.isAwayFromPinned)
        XCTAssertTrue(TabInfo.samePage("https://a.test/x/?", "https://a.test/x"))
        XCTAssertFalse(TabInfo.samePage("https://a.test/x?q=1", "https://a.test/x?q=2"))
    }

    func testBackToPinnedURLWhileAsleep() {
        let (m, p, _, _, _) = model()
        m.setPageForTesting(p, url: "https://other.test/page", title: "Other")
        m.backToPinnedURL(p)
        XCTAssertEqual(m.info(p)?.url, "https://home.test/")
        XCTAssertFalse(m.info(p)!.isAwayFromPinned)
        XCTAssertEqual(m.activeTabId, p)
    }

    func testSeparateMovesThePageToTodayAndPutsThePinnedTabBack() {
        let (m, p, q, t, f) = model()
        m.renameTab(q, to: "My Q")
        m.setPageForTesting(q, url: "https://elsewhere.test/read", title: "Reading")
        let before = m.pinnedChildren(of: f).map(\.id)
        m.separateFromPinned(q)
        // The page is a Today tab now, first in Today, with nothing of the pinned tab left on it.
        let page = m.info(q)!
        XCTAssertNil(page.folderId); XCTAssertFalse(page.listPinned); XCTAssertNil(page.pinnedURL); XCTAssertNil(page.customTitle)
        XCTAssertEqual(page.url, "https://elsewhere.test/read")
        let today = m.visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }.map(\.id)
        XCTAssertEqual(today, [q, t])
        // A pinned tab took its place in the folder, home and asleep, keeping its name.
        let after = m.pinnedChildren(of: f).map(\.id)
        XCTAssertEqual(after.count, before.count)
        let pin = m.info(after[0])!
        XCTAssertNotEqual(pin.id, q)
        XCTAssertEqual(pin.url, "https://q.test/"); XCTAssertEqual(pin.pinnedURL, "https://q.test/")
        XCTAssertEqual(pin.customTitle, "My Q")
        XCTAssertFalse(m.awakeTabs.contains(pin.id))
        // Not away: nothing to separate.
        m.separateFromPinned(p)
        XCTAssertEqual(m.info(p)?.listPinned, true)
    }

    func testReplaceAndEditThePinnedURL() {
        let (m, p, _, _, _) = model()
        m.setPageForTesting(p, url: "https://home.test/dashboard", title: "Dashboard")
        m.replacePinnedURLWithCurrent(p)
        XCTAssertEqual(m.info(p)?.pinnedURL, "https://home.test/dashboard")
        XCTAssertFalse(m.info(p)!.isAwayFromPinned)
        m.setPinnedURL(p, to: "news.test/today", name: "News")
        XCTAssertEqual(m.info(p)?.pinnedURL, "https://news.test/today")
        XCTAssertEqual(m.info(p)?.customTitle, "News")
        XCTAssertTrue(m.info(p)!.isAwayFromPinned)
        m.setPinnedURL(p, to: "not a url at all", name: "")         // a search isn't a page: the URL stays
        XCTAssertEqual(m.info(p)?.pinnedURL, "https://news.test/today")
        XCTAssertNil(m.info(p)?.customTitle)
    }

    func testPinnedURLPersistsAndSyncs() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-pinned-url-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let (m, p, _, _, _) = model()
        m.session = SessionStore(directory: dir)
        m.setPageForTesting(p, url: "https://home.test/away", title: "Away")
        m.persistSession()
        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        b.restoreSession(activeSpace: "s")
        XCTAssertEqual(b.info(p)?.pinnedURL, "https://home.test/")
        XCTAssertEqual(b.info(p)?.pinnedTitle, "Home")
        // The record carries it, and a second Mac takes it in.
        let recs = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { _ in nil })
        let rec = try XCTUnwrap(CloudSync.object(recs["tabs/\(p.uuidString)"]))
        XCTAssertEqual(rec["pinnedURL"] as? String, "https://home.test/")
        let c = BrowserModel()
        c.currentSpaceId = "s"
        CloudSync.applyBrowserRecords([("tabs", p.uuidString, rec)], to: c, order: { _ in nil })
        XCTAssertEqual(c.info(p)?.pinnedURL, "https://home.test/")
        XCTAssertTrue(c.info(p)!.isAwayFromPinned)
        // Edited on the other device: this Mac follows.
        var edited = rec; edited["pinnedURL"] = "https://home.test/away"
        CloudSync.applyBrowserRecords([("tabs", p.uuidString, edited)], to: c, order: { _ in nil })
        XCTAssertEqual(c.info(p)?.pinnedURL, "https://home.test/away")
        XCTAssertFalse(c.info(p)!.isAwayFromPinned)
    }

    /// A pinned tool tab keeps its page too: the folder Files shows, the session an agents tab shows.
    func testPinnedToolTabsKeepTheirPage() {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        let files = UUID(), agents = UUID(), term = UUID()
        m.performBatch {
            m.insertSyncedToolTab(id: files, kind: "files", params: ["dir": "src"], title: "src", spaceId: "s", folderId: nil, listPinned: true)
            m.insertSyncedToolTab(id: agents, kind: "agents", params: [:], title: "New session", spaceId: "s", folderId: nil, listPinned: true)
            m.insertSyncedToolTab(id: term, kind: "terminal", params: ["sid": "t1"], title: "zsh", spaceId: "s", folderId: nil, listPinned: true)
        }
        let home = m.info(files)!.url
        XCTAssertEqual(m.info(files)?.pinnedURL, home)
        // The selection inside the folder isn't another page; another folder is.
        m.setPageForTesting(files, url: home + "&sel=src/a.ts", title: "src")
        XCTAssertFalse(m.info(files)!.isAwayFromPinned)
        m.setPageForTesting(files, url: "melon://files/?dir=docs", title: "docs")
        XCTAssertTrue(m.info(files)!.isAwayFromPinned)
        m.backToPinnedURL(files)
        XCTAssertEqual(m.info(files)?.url, home)
        // Files opened a file in place, then separated: the pinned tab comes back as Files on its folder.
        m.setPageForTesting(files, url: "melon://editor/?path=src/a.ts", title: "a.ts")
        XCTAssertTrue(m.info(files)!.isAwayFromPinned)
        m.separateFromPinned(files)
        let pin = m.visibleTabs.first { $0.listPinned && $0.pinnedURL == home }!
        XCTAssertEqual(pin.kind, .tool); XCTAssertEqual(pin.toolKind, "files"); XCTAssertEqual(pin.url, home)
        // An agents tab has a page once its session starts; another session is away from it.
        XCTAssertNil(m.info(agents)?.pinnedURL)
        m.setPageForTesting(agents, url: "melon://agents/?run=r1", title: "Fix the build")
        m.togglePinnedSection(agents); m.togglePinnedSection(agents)
        XCTAssertEqual(m.info(agents)?.pinnedURL, "melon://agents/?run=r1")
        m.setPageForTesting(agents, url: "melon://agents/?run=r2", title: "Other")
        XCTAssertTrue(m.info(agents)!.isAwayFromPinned)
        // A terminal is its shell: no pinned page.
        XCTAssertNil(m.info(term)?.pinnedURL)
        XCTAssertFalse(m.info(term)!.keepsHomePage)
    }
}
