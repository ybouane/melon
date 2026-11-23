import XCTest
@testable import Melon

/// Arc's pinned tabs, for Favorites and Pinned-section tabs alike: each remembers its own page; unloading it (⌘W, −,
/// hibernating, a relaunch) puts it back there; and an address typed in its address bar opens in a new tab while the
/// pinned tab stays. Synthetic fixture only.
@MainActor
final class PinnedHomeResetTests: XCTestCase {
    /// Space "s": Favorite V (home https://fav.test/), pinned P (home https://home.test/), Today T.
    private func model() -> (BrowserModel, v: UUID, p: UUID, t: UUID) {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        let v = UUID(), p = UUID(), t = UUID()
        m.performBatch {
            m.insertSyncedTab(id: v, url: "https://fav.test/", title: "Fav", spaceId: "s", pinned: true, folderId: nil)
            m.insertSyncedTab(id: p, url: "https://home.test/", title: "Home", spaceId: "s", pinned: false, folderId: nil, listPinned: true)
            m.insertSyncedTab(id: t, url: "https://today.test/", title: "Today", spaceId: "s", pinned: false, folderId: nil)
        }
        return (m, v, p, t)
    }

    func testFavoritesRememberTheirPage() {
        let (m, v, _, t) = model()
        XCTAssertEqual(m.info(v)?.pinnedURL, "https://fav.test/")
        XCTAssertEqual(m.info(v)?.pinnedTitle, "Fav")
        XCTAssertNil(m.info(t)?.pinnedURL)
        m.setPinned(t, true)                                      // dragged into Favorites
        XCTAssertEqual(m.info(t)?.pinnedURL, "https://today.test/")
        m.setPageForTesting(v, url: "https://fav.test/inbox/42", title: "Message")
        XCTAssertTrue(m.info(v)!.isAwayFromPinned)
        m.placeInPinned(v, in: nil, before: nil)                  // Favorite → Pinned keeps its page
        XCTAssertEqual(m.info(v)?.pinnedURL, "https://fav.test/")
        m.setPinned(t, false)                                     // back to Today: it forgets it
        XCTAssertNil(m.info(t)?.pinnedURL)
    }

    func testClosingAFavoriteThatBrowsedAwayPutsItBackHome() {
        let (m, v, _, t) = model()
        m.select(t); m.select(v)
        m.setPageForTesting(v, url: "https://elsewhere.test/article", title: "Article")
        let before = m.lifecycleHost(v)
        XCTAssertNotNil(before)
        m.closeTab(v)                                             // ⌘W
        let fav = m.info(v)!
        XCTAssertTrue(fav.pinned)
        XCTAssertEqual(fav.url, "https://fav.test/")
        XCTAssertEqual(fav.pinnedTitle, "Fav")                    // (the fresh page names the row once it loads)
        XCTAssertNil(fav.faviconURL)                              // another site's icon doesn't stay
        XCTAssertFalse(fav.isAwayFromPinned)
        XCTAssertFalse(fav.canGoBack)
        XCTAssertNotEqual(m.activeTabId, v)
        // Still loaded, as a closed Favorite is, but on a fresh page (no history of where it went).
        XCTAssertNotNil(m.lifecycleHost(v))
        XCTAssertFalse(m.lifecycleHost(v) === before)
    }

    func testClosingAFavoriteAtHomeKeepsItsPage() {
        let (m, v, _, t) = model()
        m.select(t); m.select(v)
        let host = m.lifecycleHost(v)
        m.closeTab(v)
        XCTAssertTrue(m.lifecycleHost(v) === host)
        XCTAssertEqual(m.info(v)?.url, "https://fav.test/")
    }

    func testClosingOrUnloadingAPinnedTabPutsItBackHome() {
        let (m, _, p, t) = model()
        m.select(t); m.select(p)
        m.setPageForTesting(p, url: "https://home.test/a/b", title: "Deep")
        m.closeTab(p)                                             // ⌘W, or the row's − (closeFromSidebar → closeTab)
        XCTAssertTrue(m.isAsleep(p))
        XCTAssertEqual(m.info(p)?.url, "https://home.test/")
        XCTAssertEqual(m.info(p)?.title, "Home")
        XCTAssertFalse(m.info(p)!.isAwayFromPinned)
        XCTAssertEqual(m.info(p)?.listPinned, true)
        // Opening it again loads the pinned page.
        m.select(p)
        XCTAssertEqual(m.info(p)?.url, "https://home.test/")
    }

    func testHibernatingResetsFavoritesAndPinnedTabsButNotTodayTabs() {
        let (m, v, p, t) = model()
        for id in [v, p, t] { m.select(id) }
        m.setPageForTesting(v, url: "https://other.test/1", title: "1")
        m.setPageForTesting(p, url: "https://other.test/2", title: "2")
        m.setPageForTesting(t, url: "https://other.test/3", title: "3")
        for id in [v, p, t] { m.hibernate(id) }
        XCTAssertEqual(m.info(v)?.url, "https://fav.test/")
        XCTAssertEqual(m.info(p)?.url, "https://home.test/")
        XCTAssertEqual(m.info(t)?.url, "https://other.test/3")    // a Today tab has no page of its own
    }

    func testResetKeepsTheIconOnTheSameSite() {
        var t = TabInfo(id: UUID())
        t.pinned = true; t.url = "https://www.mail.test/thread/9"; t.title = "Thread"; t.faviconURL = "data:icon"
        t.pinnedURL = "https://mail.test/"; t.pinnedTitle = "Inbox"; t.canGoBack = true
        let r = BrowserModel.homePageReset(t, home: "https://mail.test/")
        XCTAssertEqual(r.url, "https://mail.test/"); XCTAssertEqual(r.title, "Inbox")
        XCTAssertEqual(r.faviconURL, "data:icon"); XCTAssertFalse(r.canGoBack)
        t.url = "https://news.test/"
        XCTAssertNil(BrowserModel.homePageReset(t, home: "https://mail.test/").faviconURL)
    }

    func testRelaunchPutsSleepingPinnedTabsBackHome() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-pinned-home-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let (m, v, p, t) = model()
        m.session = SessionStore(directory: dir)
        m.setPageForTesting(v, url: "https://fav.test/away", title: "Away")
        m.setPageForTesting(p, url: "https://home.test/away", title: "Away")
        m.setPageForTesting(t, url: "https://today.test/next", title: "Next")
        m.select(p)                                               // in front when Melon quits
        m.persistSession()
        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        b.restoreSession(activeSpace: "s")
        XCTAssertEqual(b.activeTabId, p)
        XCTAssertEqual(b.info(p)?.url, "https://home.test/away")  // the tab on screen again stays where it was
        XCTAssertEqual(b.info(v)?.url, "https://fav.test/")       // the sleeping Favorite is home
        XCTAssertEqual(b.info(v)?.title, "Fav")
        XCTAssertEqual(b.info(v)?.pinnedURL, "https://fav.test/")
        XCTAssertTrue(b.info(v)!.pinned)
        XCTAssertEqual(b.info(t)?.url, "https://today.test/next")
        // The reset is what's saved (and what sync sends) from then on.
        let c = BrowserModel()
        c.session = SessionStore(directory: dir)
        c.restoreSession(activeSpace: "s")
        XCTAssertEqual(c.info(v)?.url, "https://fav.test/")
    }

    func testAddressBarOfAPinnedTabOpensANewTab() {
        let (m, v, p, t) = model()
        for id in [t, p, v] {
            m.select(id)
            let before = m.tabs.count
            let opened = m.openFromAddressBar(id, URL(string: "https://typed.test/")!)
            let isPinned = id != t
            XCTAssertEqual(opened == id, !isPinned)
            XCTAssertEqual(m.tabs.count, before + (isPinned ? 1 : 0))
            if isPinned {
                let n = m.info(opened!)!
                XCTAssertFalse(n.pinned); XCTAssertFalse(n.listPinned); XCTAssertNil(n.folderId)
                XCTAssertEqual(m.activeTabId, opened)
                XCTAssertNotEqual(m.info(id)?.url, "https://typed.test/")   // the pinned tab didn't move
            }
        }
        // Enter on the address it already shows reloads it in place, whatever it is.
        m.select(v)
        let count = m.tabs.count
        XCTAssertEqual(m.openFromAddressBar(v, URL(string: "https://fav.test")!), v)
        XCTAssertEqual(m.tabs.count, count)
    }

    func testWhichAddressBarEntriesOpenANewTab() {
        var t = TabInfo(id: UUID())
        t.url = "https://a.test/page"
        let other = URL(string: "https://b.test/")!, same = URL(string: "http://www.a.test/page/")!
        XCTAssertFalse(BrowserModel.addressBarOpensNewTab(t, other))     // Today
        t.pinned = true
        XCTAssertTrue(BrowserModel.addressBarOpensNewTab(t, other))
        XCTAssertFalse(BrowserModel.addressBarOpensNewTab(t, same))
        t.pinned = false; t.folderId = UUID()
        XCTAssertTrue(BrowserModel.addressBarOpensNewTab(t, other))
        t.url = ""                                                        // a blank pinned tab takes its first page
        XCTAssertFalse(BrowserModel.addressBarOpensNewTab(t, other))
        t.url = "https://a.test/"; t.kind = .tool
        XCTAssertFalse(BrowserModel.addressBarOpensNewTab(t, other))
    }

    func testFavoriteMenuActions() {
        let (m, v, _, t) = model()
        m.setPageForTesting(v, url: "https://fav.test/settings", title: "Settings")
        m.replacePinnedURLWithCurrent(v)
        XCTAssertEqual(m.info(v)?.pinnedURL, "https://fav.test/settings")
        m.setPinnedURL(v, to: "fav.test/home", name: "My Fav")
        XCTAssertEqual(m.info(v)?.pinnedURL, "https://fav.test/home")
        XCTAssertEqual(m.info(v)?.customTitle, "My Fav")
        // Separate: the page goes on in Today, a Favorite takes its place in the grid.
        let favsBefore = m.visibleTabs.filter(\.pinned).map(\.id)
        m.separateFromPinned(v)
        let favs = m.visibleTabs.filter(\.pinned)
        XCTAssertEqual(favs.count, favsBefore.count)
        XCTAssertNotEqual(favs[0].id, v)
        XCTAssertEqual(favs[0].url, "https://fav.test/home"); XCTAssertEqual(favs[0].customTitle, "My Fav")
        let page = m.info(v)!
        XCTAssertFalse(page.pinned); XCTAssertNil(page.pinnedURL); XCTAssertEqual(page.url, "https://fav.test/settings")
        XCTAssertEqual(m.visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }.map(\.id).first, v)
        _ = t
    }

    func testFavoriteHomePagePersistsAndSyncs() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-fav-home-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let (m, v, _, _) = model()
        m.session = SessionStore(directory: dir)
        m.select(v)
        m.setPageForTesting(v, url: "https://fav.test/away", title: "Away")
        m.persistSession()
        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        b.restoreSession(activeSpace: "s")
        XCTAssertEqual(b.info(v)?.pinnedURL, "https://fav.test/")
        XCTAssertEqual(b.info(v)?.pinnedTitle, "Fav")
        XCTAssertTrue(b.info(v)!.isAwayFromPinned)                // it was in front: still away
        // The record carries it; another Mac takes it in, and then the reset.
        let recs = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { _ in nil })
        let rec = try XCTUnwrap(CloudSync.object(recs["tabs/\(v.uuidString)"]))
        XCTAssertEqual(rec["pinnedURL"] as? String, "https://fav.test/")
        XCTAssertEqual(rec["pinned"] as? Bool, true)
        let c = BrowserModel()
        c.currentSpaceId = "s"
        CloudSync.applyBrowserRecords([("tabs", v.uuidString, rec)], to: c, order: { _ in nil })
        XCTAssertEqual(c.info(v)?.pinnedURL, "https://fav.test/")
        XCTAssertTrue(c.info(v)!.isAwayFromPinned)
        m.closeTab(v)                                             // reset here…
        let recs2 = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { _ in nil })
        let rec2 = try XCTUnwrap(CloudSync.object(recs2["tabs/\(v.uuidString)"]))
        XCTAssertEqual(rec2["url"] as? String, "https://fav.test/")
        CloudSync.applyBrowserRecords([("tabs", v.uuidString, rec2)], to: c, order: { _ in nil })
        XCTAssertEqual(c.info(v)?.url, "https://fav.test/")      // …and there
        XCTAssertFalse(c.info(v)!.isAwayFromPinned)
    }
}
