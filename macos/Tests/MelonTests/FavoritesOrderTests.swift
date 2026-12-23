import XCTest
@testable import Melon

/// The Favorites grid's order through every path that changes it: a sync pull on this Mac, another device's reorder,
/// ties between devices, and adding or removing a Favorite. Synthetic tabs only.
@MainActor
final class FavoritesOrderTests: XCTestCase {
    typealias Device = SyncConvergenceTests.Device

    @discardableResult
    private func add(_ d: Device, _ name: String, _ sid: String = "s1", favorite: Bool = false, pinned: Bool = false,
                     url: String? = nil) -> UUID {
        let id = UUID()
        d.browser.insertSyncedTab(id: id, url: url ?? "https://\(name.lowercased()).test/", title: name, spaceId: sid,
                                  pinned: favorite, folderId: nil, listPinned: pinned)
        return id
    }

    private func favorites(_ b: BrowserModel, _ sid: String = "s1") -> [UUID] {
        b.tabs.filter { $0.spaceId == sid && $0.pinned }.map(\.id)
    }
    private func today(_ b: BrowserModel, _ sid: String = "s1") -> [UUID] {
        b.tabs.filter { $0.spaceId == sid && !$0.pinned && !$0.listPinned && $0.folderId == nil }.map(\.id)
    }

    /// Two Macs on the same Favorites, with Today tabs of both Spaces between them in the tab list (as opening a tab next
    /// to the active Favorite leaves them).
    private func twoMacs() -> (Device, Device, [UUID]) {
        let a = Device(spaces: ["s1", "s2"]), b = Device(spaces: ["s1", "s2"])
        var favs: [UUID] = []
        for (i, n) in ["Gmail", "Cal", "Docs", "Drive", "Slack", "Figma", "Notion", "Linear", "GitHub"].enumerated() {
            favs.append(add(a, n, favorite: true))
            add(a, "Today\(i)", i % 2 == 0 ? "s1" : "s2")
        }
        add(a, "Pin", pinned: true)
        SyncConvergenceTests().settle(a, b)
        XCTAssertEqual(favorites(b.browser), favs)
        return (a, b, favs)
    }

    // MARK: Sync

    /// The owner's report: a Favorite dragged on this Mac jumped back. A pull landed before the debounced scan had
    /// taken the move in (any record from another device re-sorted every tab by the agreed `order` values, which still
    /// had the old place).
    func testPullBeforeTheScanKeepsALocalReorder() {
        let (a, b, favs) = twoMacs()
        a.browser.moveTab(favs[7], before: favs[1])
        let moved = favorites(a.browser)
        // B changes something unrelated (a Today tab navigates); A pulls it before scanning its own move.
        let t = today(b.browser)[0]
        b.browser.setPageForTesting(t, url: "https://elsewhere.test/", title: "Elsewhere")
        a.receive(b.scan())
        XCTAssertEqual(favorites(a.browser), moved, "the pull put the dragged Favorite back")
        SyncConvergenceTests().settle(a, b)
        XCTAssertEqual(favorites(a.browser), moved)
        XCTAssertEqual(favorites(b.browser), moved)
    }

    /// A Favorite without a record (a page that isn't a web address, never synced) keeps its place among the others
    /// when the synced ones are re-sorted, even with other groups' tabs between them in the tab list.
    func testFavoriteWithoutARecordKeepsItsPlace() {
        for _ in 0..<40 { favoriteWithoutARecordKeepsItsPlace() }   // fresh ids each time: no tie may decide it
    }
    private func favoriteWithoutARecordKeepsItsPlace() {
        let a = Device(spaces: ["s1"]), b = Device(spaces: ["s1"])
        let f1 = add(a, "F1", favorite: true)
        add(a, "T1")
        let local = add(a, "Settings", favorite: true, url: "chrome://settings/")
        let f2 = add(a, "F2", favorite: true)
        add(a, "T2")
        SyncConvergenceTests().settle(a, b)
        XCTAssertEqual(favorites(a.browser), [f1, local, f2])
        // Anything arriving re-sorts by the agreed values.
        b.browser.setPageForTesting(f2, url: "https://f2.test/inbox", title: "F2 inbox")
        a.receive(b.scan())
        XCTAssertEqual(favorites(a.browser), [f1, local, f2])
    }

    /// Two devices that gave two Favorites the same `order` (each moved one into the same gap) show them the same way
    /// round, the way Melon Mobile does (by id), and settle instead of rewriting each other.
    func testTiedOrdersSortTheSameEverywhere() {
        let p = UUID(), q = UUID()
        func browser(_ first: UUID, _ second: UUID) -> BrowserModel {
            let b = BrowserModel()
            for id in [first, second] {
                b.insertSyncedTab(id: id, url: "https://\(id.uuidString.lowercased()).test/", title: "x", spaceId: "s1",
                                  pinned: true, folderId: nil)
            }
            return b
        }
        let x = browser(p, q), y = browser(q, p)
        let recs: [(col: String, id: String, data: [String: Any]?)] = [p, q].map { id in
            ("tabs", id.uuidString, ["spaceId": "s1", "url": "https://\(id.uuidString.lowercased()).test/", "title": "x",
                                     "pinned": true, "order": 1.5])
        }
        let order = { (_: String) -> Double? in 1.5 }
        CloudSync.applyBrowserRecords(recs, to: x, order: order)
        CloudSync.applyBrowserRecords(recs, to: y, order: order)
        let byId = [p, q].sorted { $0.uuidString < $1.uuidString }
        XCTAssertEqual(favorites(x), byId)
        XCTAssertEqual(favorites(y), byId)
    }

    /// Every move of one Favorite (first, last, across the grid's rows, by one) reaches the other Mac as it is, rewrites
    /// only the moved record, and nothing moves afterwards.
    func testEveryMoveSyncsAsIsAndRewritesOneRecord() {
        let (a, b, favs) = twoMacs()
        let n = favs.count
        for from in 0..<n {
            for to in 0..<n where to != from {
                var want = favorites(a.browser)
                let id = want.remove(at: from)
                want.insert(id, at: to)
                a.browser.moveTab(id, before: to + 1 < n ? want[to + 1] : nil)
                XCTAssertEqual(favorites(a.browser), want)
                let sent = a.scan()
                // One record: the moved one (or, for a move by one place, the neighbour it swapped with).
                XCTAssertEqual(sent.count, 1, "\(from)→\(to): \(sent.keys)")
                b.receive(sent)
                XCTAssertEqual(favorites(b.browser), want, "\(from)→\(to)")
                XCTAssertEqual(b.scan().count, 0, "\(from)→\(to): B rewrote records")
            }
        }
    }

    /// Favorites are ordered among themselves only: reordering Today or the Pinned section never rewrites a Favorite.
    func testFavoritesIndependentOfPinnedAndToday() {
        let (a, b, _) = twoMacs()
        let t = today(a.browser)
        a.browser.moveTab(t[2], before: t[0])
        let pin = a.browser.newFolder(named: "Folder", edit: false)
        let sent = a.scan()
        XCTAssertFalse(sent.keys.contains { k in favorites(a.browser).contains { k == "tabs/\($0.uuidString)" } }, "\(sent.keys)")
        let before = favorites(b.browser)
        b.receive(sent)
        XCTAssertEqual(favorites(b.browser), before)
        _ = pin
    }

    /// A move made on each Mac at the same time: both end with the same order, and it stays.
    func testConcurrentMovesConverge() {
        let (a, b, favs) = twoMacs()
        a.browser.moveTab(favs[0], before: nil)
        b.browser.moveTab(favs[8], before: favs[0])
        SyncConvergenceTests().concurrent(a, b)
        SyncConvergenceTests().settle(a, b)
        XCTAssertEqual(favorites(a.browser), favorites(b.browser))
        XCTAssertEqual(SyncConvergenceTests().settle(a, b), [0])
    }

    // MARK: Dragging inside the grid

    private func ids(_ n: Int) -> [UUID] { (0..<n).map { _ in UUID() } }

    /// Moving `order[from]` so it ends at `to`, as the grid should show it.
    private func moved(_ order: [UUID], _ from: Int, _ to: Int) -> [UUID] {
        var o = order
        let id = o.remove(at: from)
        o.insert(id, at: to)
        return o
    }

    func testHoverPutsTheDraggedTileUnderThePointer() {
        let order = ids(6)
        for from in order.indices {
            for to in order.indices {
                var r = FavoritesReorder(dragged: order[from], order: order)!
                r.hover(at: to)
                XCTAssertEqual(r.order, moved(order, from, to), "\(from)→\(to)")
                // Staying over the same place moves nothing (the tile under the pointer is the dragged one now).
                XCTAssertFalse(r.hover(at: to), "\(from)→\(to) moved again")
                XCTAssertFalse(r.hover(r.dragged))
                XCTAssertEqual(r.moved, from != to)
            }
        }
    }

    func testDraggingBackToTheOriginRestoresTheOrder() {
        let order = ids(7)
        var r = FavoritesReorder(dragged: order[2], order: order)!
        for i in [3, 6, 0, 5, 1, 2] { r.hover(at: i) }
        XCTAssertEqual(r.order, order)
        XCTAssertFalse(r.moved)
    }

    func testNoReorderForATabThatIsntAFavorite() {
        XCTAssertNil(FavoritesReorder(dragged: UUID(), order: ids(3)))
    }

    /// The pointer moving across a wrapped grid (every column count the sidebar uses, one to three rows, a drag from every
    /// tile to every tile, sampled every few points like drag updates): the tile under the pointer is always the dragged
    /// one once it has moved there, nothing ever flips back and forth, and where it's released is what the grid showed.
    func testPointerPathsAcrossWrappedGrids() {
        let rowHeight: CGFloat = 55
        for columns in 1...4 {
            for count in [1, 2, 3, 4, 5, 7, 8, 11, 12] where count >= columns || columns == 1 {
                for width: CGFloat in [180, 243, 320] {
                    let g = FavoritesGridGeometry(columns: columns, count: count, width: width, rowHeight: rowHeight)
                    func center(_ i: Int) -> CGPoint {
                        CGPoint(x: (CGFloat(i % columns) + 0.5) * g.cellWidth, y: (CGFloat(i / columns) + 0.5) * rowHeight)
                    }
                    let order = ids(count)
                    for from in 0..<count {
                        for to in 0..<count {
                            var r = FavoritesReorder(dragged: order[from], order: order)!
                            let a = center(from), b = center(to)
                            var lastIndex: Int?
                            var history: [[UUID]] = [r.order]
                            for step in 0...24 {
                                let t = CGFloat(step) / 24
                                let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
                                let i = g.index(at: p)!
                                r.hover(at: i)
                                XCTAssertEqual(r.order.firstIndex(of: r.dragged), i, "the dragged tile isn't under the pointer")
                                if i == lastIndex { XCTAssertEqual(r.order, history.last, "moved without the pointer changing tile") }
                                if history.last != r.order { history.append(r.order) }
                                lastIndex = i
                            }
                            XCTAssertEqual(r.order, moved(order, from, to), "\(columns) cols, \(count) tiles: \(from)→\(to)")
                        }
                    }
                }
            }
        }
    }

    func testGridGeometry() {
        let g = FavoritesGridGeometry(columns: 4, count: 6, width: 240, rowHeight: 55)
        XCTAssertEqual(g.index(at: CGPoint(x: 1, y: 1)), 0)
        XCTAssertEqual(g.index(at: CGPoint(x: 239, y: 1)), 3)
        XCTAssertEqual(g.index(at: CGPoint(x: 61, y: 56)), 5)
        // Past the last tile in its row, and below the grid: the last tile. Outside on the left/top: the first column/row.
        XCTAssertEqual(g.index(at: CGPoint(x: 200, y: 80)), 5)
        XCTAssertEqual(g.index(at: CGPoint(x: 10, y: 500)), 5)
        XCTAssertEqual(g.index(at: CGPoint(x: -10, y: -10)), 0)
        XCTAssertEqual(g.index(at: CGPoint(x: 999, y: 20)), 3)
        // Halves of a tile, and the empty end of the last row counts as after the last tile.
        XCTAssertFalse(g.after(at: CGPoint(x: 65, y: 20)))
        XCTAssertTrue(g.after(at: CGPoint(x: 95, y: 20)))
        XCTAssertTrue(g.after(at: CGPoint(x: 200, y: 80)))
        XCTAssertNil(FavoritesGridGeometry(columns: 4, count: 0, width: 240, rowHeight: 55).index(at: .zero))
        XCTAssertNil(FavoritesGridGeometry(columns: 4, count: 3, width: 0, rowHeight: 55).index(at: .zero), "not measured yet")
    }

    func testShownOrderFollowsThePreviewAndTheModel() {
        let o = ids(4)
        XCTAssertEqual(FavoritesOrder.shown(model: o, preview: nil), o)
        XCTAssertEqual(FavoritesOrder.shown(model: o, preview: [o[3], o[0], o[1], o[2]]), [o[3], o[0], o[1], o[2]])
        // Closed mid-drag drops out; a new Favorite joins after the preview's.
        let n = UUID()
        XCTAssertEqual(FavoritesOrder.shown(model: [o[0], n, o[2], o[3]], preview: [o[3], o[0], o[1], o[2]]), [o[3], o[0], o[2], n])
        var r = FavoritesReorder(dragged: o[0], order: o)!
        r.hover(at: 3)
        XCTAssertEqual(r.reconciled(with: [o[1], o[0], o[3]])?.order, [o[1], o[3], o[0]])
        XCTAssertNil(r.reconciled(with: [o[1], o[2]]), "the dragged tab stopped being a Favorite")
    }

    // MARK: The model

    /// A browser whose tab list mixes two Spaces' Favorites, Today and Pinned tabs, as real use leaves it.
    private func mixedBrowser() -> (BrowserModel, favs: [UUID], other: [UUID]) {
        let b = BrowserModel()
        b.currentSpaceId = "s1"
        var favs: [UUID] = [], other: [UUID] = []
        for i in 0..<6 {
            let f = UUID(), t = UUID(), o = UUID()
            b.insertSyncedTab(id: f, url: "https://fav\(i).test/", title: "Fav \(i)", spaceId: "s1", pinned: true, folderId: nil)
            b.insertSyncedTab(id: t, url: "https://today\(i).test/", title: "Today \(i)", spaceId: "s1", pinned: false, folderId: nil,
                              listPinned: i % 3 == 0)
            b.insertSyncedTab(id: o, url: "https://other\(i).test/", title: "Other \(i)", spaceId: "s2", pinned: i % 2 == 0, folderId: nil)
            favs.append(f); other.append(t); other.append(o)
        }
        return (b, favs, other)
    }

    func testSetFavoritesOrderOnlyPermutesTheFavorites() {
        let (b, favs, _) = mixedBrowser()
        let before = b.tabs.map(\.id)
        let want = [favs[5], favs[0], favs[3], favs[1], favs[4], favs[2]]
        b.setFavoritesOrder(want)
        XCTAssertEqual(favorites(b), want)
        // Every other tab is exactly where it was.
        let fs = Set(favs)
        XCTAssertEqual(b.tabs.map(\.id).filter { !fs.contains($0) }, before.filter { !fs.contains($0) })
        for (i, id) in b.tabs.map(\.id).enumerated() where !fs.contains(id) { XCTAssertEqual(before[i], id) }
        XCTAssertEqual(favorites(b, "s2"), before.filter { id in b.info(id)?.spaceId == "s2" && b.info(id)?.pinned == true })
    }

    func testCommittedDragIsWhatTheGridShowed() {
        let (b, favs, _) = mixedBrowser()
        var r = FavoritesReorder(dragged: favs[1], order: favorites(b))!
        for i in [2, 4, 5, 3] { r.hover(at: i) }
        let shown = FavoritesOrder.shown(model: favorites(b), preview: r.order)
        b.setFavoritesOrder(r.reconciled(with: favorites(b))!.order)
        XCTAssertEqual(favorites(b), shown)
        // Nothing changed in the model while dragging, so a cancelled drag has nothing to put back.
        let (c, cfavs, _) = mixedBrowser()
        var r2 = FavoritesReorder(dragged: cfavs[0], order: favorites(c))!
        r2.hover(at: 5)
        XCTAssertEqual(favorites(c), cfavs)
    }

    func testAddingAFavoriteJoinsAtTheEnd() {
        let (b, favs, other) = mixedBrowser()
        // A Today tab that sits between two Favorites in the tab list.
        let t = other[2]
        XCTAssertFalse(b.info(t)!.pinned)
        b.togglePin(t)
        XCTAssertEqual(favorites(b), favs + [t])
        let t2 = other[4]
        b.setPinned(t2, true)
        XCTAssertEqual(favorites(b), favs + [t, t2])
        // A selection dragged in joins at the end, in its order.
        let sel = [other[10], other[6]]
        b.moveTabs(sel, to: .favorites)
        XCTAssertEqual(favorites(b), favs + [t, t2] + sel)
    }

    func testRemovingAFavoriteKeepsTheOthersInOrder() {
        let (b, favs, _) = mixedBrowser()
        b.setPinned(favs[2], false)
        XCTAssertEqual(favorites(b), [favs[0], favs[1], favs[3], favs[4], favs[5]])
        b.togglePin(favs[4])
        XCTAssertEqual(favorites(b), [favs[0], favs[1], favs[3], favs[5]])
        b.closeTab(favs[0], force: true)
        XCTAssertEqual(favorites(b), [favs[1], favs[3], favs[5]])
        // Unpinned and pinned again: the end.
        b.togglePin(favs[2])
        XCTAssertEqual(favorites(b), [favs[1], favs[3], favs[5], favs[2]])
    }

    func testMoveUpDownFromTheMenu() {
        let (b, favs, _) = mixedBrowser()
        b.moveTab(favs[0], by: 1)
        XCTAssertEqual(favorites(b), [favs[1], favs[0]] + favs[2...])
        b.moveTab(favs[5], by: -1)
        XCTAssertEqual(favorites(b), [favs[1], favs[0], favs[2], favs[3], favs[5], favs[4]])
        XCTAssertFalse(b.canMoveTab(favs[1], by: -1))
        XCTAssertFalse(b.canMoveTab(favs[4], by: 1))
    }

    // MARK: Persistence

    /// The order after a drop survives a relaunch (session.json in tab-list order), for both Spaces, Today included.
    func testOrderSurvivesRestart() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("order-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let (a, favs, _) = mixedBrowser()
        a.session = SessionStore(directory: dir)
        a.setFavoritesOrder([favs[4], favs[2], favs[0], favs[5], favs[1], favs[3]])
        a.persistSession()
        let want1 = favorites(a), want2 = favorites(a, "s2"), today1 = today(a), today2 = today(a, "s2")

        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        XCTAssertTrue(b.restoreSession())
        XCTAssertEqual(favorites(b), want1)
        XCTAssertEqual(favorites(b, "s2"), want2)
        XCTAssertEqual(today(b), today1)
        XCTAssertEqual(today(b, "s2"), today2)
        // Saved again without a change: the same tabs in the same order.
        let saved = SessionStore(directory: dir).load().map { "\($0.id ?? "")|\($0.pinned)|\($0.spaceId ?? "")" }
        b.persistSession()
        XCTAssertEqual(SessionStore(directory: dir).load().map { "\($0.id ?? "")|\($0.pinned)|\($0.spaceId ?? "")" }, saved)
        XCTAssertEqual(saved.count, a.tabs.count)
    }

    /// The order after a drop syncs as is through the records a second Mac applies, and the second Mac's push changes
    /// nothing; a relaunch of the second Mac (its session file) shows it too.
    func testDropSyncsAndRestoresOnTheOtherMac() {
        let (a, b, favs) = twoMacs()
        a.browser.currentSpaceId = "s1"
        let want = [favs[8], favs[3], favs[0], favs[1], favs[2], favs[7], favs[4], favs[5], favs[6]]
        a.browser.setFavoritesOrder(want)
        b.receive(a.scan())
        XCTAssertEqual(favorites(b.browser), want)
        XCTAssertEqual(b.scan().count, 0)
        XCTAssertEqual(SyncConvergenceTests().settle(a, b), [0])
    }

    // MARK: Melon Mobile

    /// Favorites after a drag here and a tie from two devices, as records, with the order this Mac shows for them: Melon
    /// Mobile's test (ios/MelonKit SidebarOrderTests) checks the phone shows the same. `MELON_WRITE_SYNC_FIXTURE=1`
    /// rewrites the file after a deliberate change.
    func testMobileFavoritesFixtureIsCurrent() throws {
        func id(_ n: Int) -> UUID { UUID(uuidString: String(format: "00000000-0000-4000-8000-%012d", n))! }
        let a = BrowserModel()
        a.currentSpaceId = "space-fav"
        for i in 1...9 {
            a.insertSyncedTab(id: id(i), url: "https://fav\(i).test/", title: "Fav \(i)", spaceId: "space-fav", pinned: true, folderId: nil)
            a.insertSyncedTab(id: id(100 + i), url: "https://today\(i).test/", title: "Today \(i)", spaceId: "space-fav",
                              pinned: false, folderId: nil)
        }
        let first = SidebarOrderTests.records(a, spaces: ["space-fav"])
        let agreed = first.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        // A drag here: 7 to the front, 2 to the end.
        a.setFavoritesOrder([7, 1, 3, 4, 5, 6, 8, 9, 2].map(id))
        var recs = SidebarOrderTests.records(a, spaces: ["space-fav"], agreed: agreed)
        // Two devices moved 4 and 9 into the same gap: the same value.
        for n in [4, 9] {
            let k = "tabs/\(id(n).uuidString)"
            var d = try XCTUnwrap(CloudSync.object(recs[k]))
            d["order"] = (CloudSync.object(recs["tabs/\(id(7).uuidString)"])?["order"] as! Double) + 0.25
            recs[k] = CloudSync.canonical(d)
        }
        let b = BrowserModel()
        let order = recs.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        CloudSync.applyBrowserRecords(recs.filter { !$0.key.hasPrefix("spaces/") }.sorted { $0.key > $1.key }.map { k, v in
            let (c, i) = CloudSync.split(k); return (c, i, CloudSync.object(v))
        }, to: b, order: { order[$0] })
        let shown = favorites(b, "space-fav")
        XCTAssertEqual(shown, [7, 4, 9, 1, 3, 5, 6, 8, 2].map(id), "the tie goes by id")
        var doc: [String: Any] = [:]
        for (k, v) in recs { doc[k] = CloudSync.object(v) }
        let data = try JSONSerialization.data(withJSONObject: ["records": doc, "favorites": shown.map(\.uuidString),
                                                               "today": today(b, "space-fav").map(\.uuidString)],
                                              options: [.sortedKeys, .prettyPrinted])
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("ios/MelonKit/Tests/Fixtures/favorites-order-records.json")
        if ProcessInfo.processInfo.environment["MELON_WRITE_SYNC_FIXTURE"] == "1" { try data.write(to: url) }
        let parse = { (d: Data) in try JSONSerialization.jsonObject(with: d) as? NSDictionary }
        XCTAssertEqual(try parse(Data(contentsOf: url)), try parse(data), "run with MELON_WRITE_SYNC_FIXTURE=1 to refresh the phone's fixture")
    }
}
