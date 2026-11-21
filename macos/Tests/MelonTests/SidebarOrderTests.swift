import XCTest
@testable import Melon

/// Order of Spaces, of the Pinned section (folders and tabs mixed, nested folders) and of Today, through an Arc import,
/// the sync records it pushes, and a second Mac applying them. Synthetic fixture only.
@MainActor
final class SidebarOrderTests: XCTestCase {
    /// A StorableSidebar.json shaped like Arc's: three Spaces listed out of alphabetical/id order; Work's Pinned section
    /// mixes tabs and folders (a tab above a folder, a nested folder between two tabs, an empty folder, a split);
    /// Today's tabs are in an order that's neither by title nor by id.
    static let fixture = #"""
    {"sidebar":{"containers":[{"global":{}},{"topAppsContainerIDs":[{"default":true},"TOP"],
      "spaces":["sZ",{"id":"sZ","title":"Work","profile":{"default":true},"customInfo":{},"containerIDs":["unpinned","UZ","pinned","PZ"]},
                "sA",{"id":"sA","title":"Home","profile":{"default":true},"customInfo":{},"containerIDs":["pinned","PA","unpinned","UA"]},
                "sM",{"id":"sM","title":"Alpha","profile":{"default":true},"customInfo":{},"containerIDs":["pinned","PM","unpinned","UM"]}],
      "items":[
        "TOP",{"id":"TOP","childrenIds":["fav2","fav1"],"data":{"itemContainer":{}}},
        "fav2",{"id":"fav2","childrenIds":[],"data":{"tab":{"savedURL":"https://fav-b.test/","savedTitle":"Fav B"}}},
        "fav1",{"id":"fav1","childrenIds":[],"data":{"tab":{"savedURL":"https://fav-a.test/","savedTitle":"Fav A"}}},

        "PZ",{"id":"PZ","childrenIds":["zt1","zF1","zt2","zF2","zSplit","zt3"],"data":{"itemContainer":{}}},
        "zt1",{"id":"zt1","childrenIds":[],"data":{"tab":{"savedURL":"https://zz-first.test/","savedTitle":"Z first"}}},
        "zF1",{"id":"zF1","title":"Alpha folder","childrenIds":["zF1b","zF1N","zF1a"],"data":{"list":{}}},
        "zF1b",{"id":"zF1b","childrenIds":[],"data":{"tab":{"savedURL":"https://b.test/","savedTitle":"B in folder"}}},
        "zF1N",{"id":"zF1N","title":"Nested","childrenIds":["zN2","zN1"],"data":{"list":{}}},
        "zN2",{"id":"zN2","childrenIds":[],"data":{"tab":{"savedURL":"https://n2.test/","savedTitle":"N2"}}},
        "zN1",{"id":"zN1","childrenIds":[],"data":{"tab":{"savedURL":"https://n1.test/","savedTitle":"N1"}}},
        "zF1a",{"id":"zF1a","title":"Renamed","childrenIds":[],"data":{"tab":{"savedURL":"https://a.test/","savedTitle":"A in folder"}}},
        "zt2",{"id":"zt2","childrenIds":[],"data":{"tab":{"savedURL":"https://aa-second.test/","savedTitle":"A second"}}},
        "zF2",{"id":"zF2","title":"Empty","childrenIds":[],"data":{"list":{}}},
        "zSplit",{"id":"zSplit","childrenIds":["zs1","zs2"],"data":{"splitView":{}}},
        "zs1",{"id":"zs1","childrenIds":[],"data":{"tab":{"savedURL":"https://split-1.test/","savedTitle":"S1"}}},
        "zs2",{"id":"zs2","childrenIds":[],"data":{"tab":{"savedURL":"https://split-2.test/","savedTitle":"S2"}}},
        "zt3",{"id":"zt3","childrenIds":[],"data":{"tab":{"savedURL":"https://last.test/","savedTitle":"Last"}}},
        "UZ",{"id":"UZ","childrenIds":["zu3","zu1","zu2"],"data":{"itemContainer":{}}},
        "zu3",{"id":"zu3","childrenIds":[],"data":{"tab":{"savedURL":"https://c.test/","savedTitle":"C"}}},
        "zu1",{"id":"zu1","childrenIds":[],"data":{"tab":{"savedURL":"https://a-open.test/","savedTitle":"A open"}}},
        "zu2",{"id":"zu2","childrenIds":[],"data":{"tab":{"savedURL":"https://b-open.test/","savedTitle":"B open"}}},

        "PA",{"id":"PA","childrenIds":["aF","at1"],"data":{"itemContainer":{}}},
        "aF",{"id":"aF","title":"Folder on top","childrenIds":["aFt"],"data":{"list":{}}},
        "aFt",{"id":"aFt","childrenIds":[],"data":{"tab":{"savedURL":"https://home-in.test/","savedTitle":"Inside"}}},
        "at1",{"id":"at1","childrenIds":[],"data":{"tab":{"savedURL":"https://home-below.test/","savedTitle":"Below"}}},
        "UA",{"id":"UA","childrenIds":["au2","au1"],"data":{"itemContainer":{}}},
        "au2",{"id":"au2","childrenIds":[],"data":{"tab":{"savedURL":"https://home-2.test/","savedTitle":"Home 2"}}},
        "au1",{"id":"au1","childrenIds":[],"data":{"tab":{"savedURL":"https://home-1.test/","savedTitle":"Home 1"}}},

        "PM",{"id":"PM","childrenIds":[],"data":{"itemContainer":{}}},
        "UM",{"id":"UM","childrenIds":[],"data":{"itemContainer":{}}}]}]}}
    """#

    static let sids = ["sZ": "space-work", "sA": "space-home", "sM": "space-alpha"]

    /// What Arc shows, as (kind, Arc id) lines with nesting, per Space: Pinned section, then Today.
    static let workPinned = ["t:zt1", "f:zF1", "  t:zF1b", "  f:zF1N", "    t:zN2", "    t:zN1", "  t:zF1a", "t:zt2", "f:zF2",
                             "t:zs1", "t:zs2", "t:zt3"]
    static let workToday = ["zu3", "zu1", "zu2"]
    static let homePinned = ["f:aF", "  t:aFt", "t:at1"]
    static let homeToday = ["au2", "au1"]

    private func arc() throws -> ArcSidebar { try ProfileImport.parseArcSidebar(Data(Self.fixture.utf8)) }

    /// Arc ids back from the Melon ids an import gives them.
    private func names(_ arc: ArcSidebar) -> [UUID: String] {
        var out: [UUID: String] = [:]
        func walk(_ items: [ArcSidebar.Item]) {
            for i in items {
                switch i {
                case .tab(let t): out[ArcSpaceImport.tabId(t)] = t.id
                case .folder(let f): out[ArcSpaceImport.folderId(f)] = f.id; walk(f.items)
                }
            }
        }
        for s in arc.spaces { walk(s.pinned); for t in s.open { out[ArcSpaceImport.tabId(t)] = t.id } }
        for t in arc.allFavorites { out[ArcSpaceImport.tabId(t)] = t.id }
        return out
    }

    private func importAll(_ arc: ArcSidebar, into browser: BrowserModel) {
        browser.performBatch {
            for (i, s) in arc.spaces.enumerated() {
                _ = ArcSpaceImport.place(s, favorites: i == 0 ? arc.favorites : [], into: browser, space: Self.sids[s.id]!)
            }
        }
    }

    /// The Pinned section of a Space as the sidebar walks it.
    private func pinnedLines(_ b: BrowserModel, _ sid: String, _ n: [UUID: String]) -> [String] {
        var lines: [String] = []
        let pool = b.tabs.filter { $0.spaceId == sid && !$0.pinned }
        func walk(_ parent: UUID?, _ depth: Int) {
            for item in b.pinnedChildren(of: parent, space: sid, pool: pool) {
                let pad = String(repeating: "  ", count: depth)
                switch item {
                case .folder(let f): lines.append(pad + "f:" + (n[f] ?? "?")); walk(f, depth + 1)
                case .tab(let t): lines.append(pad + "t:" + (n[t] ?? "?"))
                }
            }
        }
        walk(nil, 0)
        return lines
    }
    private func today(_ b: BrowserModel, _ sid: String, _ n: [UUID: String]) -> [String] {
        b.tabs.filter { $0.spaceId == sid && !$0.pinned && !$0.listPinned && $0.folderId == nil }.map { n[$0.id] ?? "?" }
    }
    private func favorites(_ b: BrowserModel, _ sid: String, _ n: [UUID: String]) -> [String] {
        b.tabs.filter { $0.spaceId == sid && $0.pinned }.map { n[$0.id] ?? "?" }
    }

    private func assertArcLayout(_ b: BrowserModel, _ n: [UUID: String], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(favorites(b, "space-work", n), ["fav2", "fav1"], file: file, line: line)
        XCTAssertEqual(pinnedLines(b, "space-work", n), Self.workPinned, file: file, line: line)
        XCTAssertEqual(today(b, "space-work", n), Self.workToday, file: file, line: line)
        XCTAssertEqual(pinnedLines(b, "space-home", n), Self.homePinned, file: file, line: line)
        XCTAssertEqual(today(b, "space-home", n), Self.homeToday, file: file, line: line)
        XCTAssertEqual(pinnedLines(b, "space-alpha", n), [], file: file, line: line)
    }

    // MARK: Import

    func testParseKeepsArcOrder() throws {
        let arc = try arc()
        XCTAssertEqual(arc.spaces.map(\.title), ["Work", "Home", "Alpha"])
        XCTAssertEqual(arc.favorites.map(\.id), ["fav2", "fav1"])
        func lines(_ items: [ArcSidebar.Item], _ depth: Int = 0) -> [String] {
            items.flatMap { i -> [String] in
                let pad = String(repeating: "  ", count: depth)
                switch i {
                case .tab(let t): return [pad + "t:" + t.id]
                case .folder(let f): return [pad + "f:" + f.id] + lines(f.items, depth + 1)
                }
            }
        }
        XCTAssertEqual(lines(arc.spaces[0].pinned), Self.workPinned)
        XCTAssertEqual(arc.spaces[0].open.map(\.id), Self.workToday)
        XCTAssertEqual(lines(arc.spaces[1].pinned), Self.homePinned)
        XCTAssertEqual(arc.spaces[1].open.map(\.id), Self.homeToday)
    }

    /// The imported sidebar matches Arc exactly: pinned tabs above a folder stay above it.
    func testImportKeepsPinnedTabsAndFoldersInterleaved() throws {
        let arc = try arc(), b = BrowserModel(), n = names(arc)
        importAll(arc, into: b)
        assertArcLayout(b, n)
        // Importing again changes nothing.
        importAll(arc, into: b)
        assertArcLayout(b, n)
        XCTAssertEqual(b.tabs.count, 2 + 12 + 4)
    }

    /// What an import before this fix left (no order kept between folders and tabs: folders first) comes back in Arc's
    /// order when importing again, while a container the person arranged themselves stays as they left it.
    func testReimportFixesUnarrangedButKeepsArranged() throws {
        let arc = try arc(), b = BrowserModel(), n = names(arc)
        importAll(arc, into: b)
        b.pinnedOrder = []
        XCTAssertEqual(pinnedLines(b, "space-work", n).first, "f:zF1")      // the old look: folders on top
        // The person moved "Below" above Home's folder themselves.
        let home = b.pinnedChildren(of: nil, space: "space-home", pool: b.tabs.filter { $0.spaceId == "space-home" && !$0.pinned }).map(\.id)
        b.pinnedOrder = PinnedOrder.placing(home[1], among: home, before: home[0], in: b.pinnedOrder)
        XCTAssertEqual(pinnedLines(b, "space-home", n), ["t:at1", "f:aF", "  t:aFt"])
        importAll(arc, into: b)
        XCTAssertEqual(pinnedLines(b, "space-work", n), Self.workPinned)
        XCTAssertEqual(pinnedLines(b, "space-home", n), ["t:at1", "f:aF", "  t:aFt"])
    }

    func testImportedSpacesTakeArcOrder() {
        // The Core listed the new Spaces by creation time, which tied: any order. Existing Spaces keep their places.
        let current = ["mine", "space-alpha", "space-home", "space-work"]
        XCTAssertEqual(ArcSpaceImport.spaceOrder(current: current, arcOrder: ["space-work", "space-home", "space-alpha"],
                                                 created: ["space-work", "space-home", "space-alpha"]),
                       ["mine", "space-work", "space-home", "space-alpha"])
        // Importing again (nothing created) leaves the person's order alone.
        XCTAssertNil(ArcSpaceImport.spaceOrder(current: current, arcOrder: ["space-work", "space-home", "space-alpha"], created: []))
        // One new Arc Space joins next to its Arc neighbour, wherever the person moved the others.
        XCTAssertEqual(ArcSpaceImport.spaceOrder(current: ["space-home", "mine", "space-new", "space-work"],
                                                 arcOrder: ["space-work", "space-new", "space-home"], created: ["space-new"]),
                       ["space-home", "mine", "space-work", "space-new"])
    }

    func testAdopting() {
        XCTAssertEqual(PinnedOrder.adopting([1, 2, 3, 4], fresh: [1, 2, 3, 4], in: [4, 3, 2, 1]), [1, 2, 3, 4])
        // 9 isn't in the source: it keeps its place; 2 follows 1, 3 goes before 4.
        XCTAssertEqual(PinnedOrder.adopting([1, 2, 3, 4], fresh: [2, 3], in: [9, 1, 4, 3, 2]), [9, 1, 2, 3, 4])
        XCTAssertEqual(PinnedOrder.adopting([1, 2], fresh: [1], in: [5, 2, 1]), [5, 1, 2])
        XCTAssertEqual(PinnedOrder.adopting([1, 2], fresh: [7], in: [7, 1]), [1, 7])
    }

    // MARK: Sync

    /// Every Space's records as this Mac pushes them, the first time (nothing agreed yet).
    static func records(_ b: BrowserModel, spaces: [String], agreed: [String: Double] = [:], prior: [String: String] = [:]) -> [String: String] {
        let orders = { (keys: [String]) in CloudSync.orders(keys, agreed: { agreed[$0] }) }
        var out: [String: String] = [:]
        let spaceOrder = orders(spaces.map { "spaces/\($0)" })
        for (i, sid) in spaces.enumerated() {
            out["spaces/\(sid)"] = CloudSync.canonical(["name": "Space \(i)", "order": spaceOrder["spaces/\(sid)"]!,
                                                        "environment": ["kind": "none"]])
            out.merge(CloudSync.browserRecords(b, space: sid, toolsSync: true, splitsSync: true, agreed: { agreed[$0] },
                                               prior: { CloudSync.object(prior[$0]) })) { a, _ in a }
        }
        return out
    }

    static let spaceIds = ["space-work", "space-home", "space-alpha"]

    /// Mac → records → a second Mac: the records arrive in any order (a first sync of a freshly imported profile pushes
    /// them all at once), the second Mac shows the same sidebar, and its own next push rewrites nothing.
    func testRoundTripToSecondMac() throws {
        let arc = try arc(), a = BrowserModel(), n = names(arc)
        importAll(arc, into: a)
        let recs = Self.records(a, spaces: Self.spaceIds)
        // Folders and tabs mix in one sequence, the Favorites first, Today last.
        let order = recs.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        func o(_ col: String, _ id: UUID) -> Double { order["\(col)/\(id.uuidString)"]! }
        let tab = { (arcId: String) in n.first { $0.value == arcId }!.key }
        XCTAssertLessThan(o("tabs", tab("fav1")), o("tabs", tab("zt1")))
        XCTAssertLessThan(o("tabs", tab("zt1")), o("folders", tab("zF1")))
        XCTAssertLessThan(o("folders", tab("zF1")), o("tabs", tab("zt2")))
        XCTAssertLessThan(o("tabs", tab("zt3")), o("tabs", tab("zu3")))

        for seed in 0..<5 {
            var rng = SeededRandom(seed: UInt64(seed + 1))
            let b = BrowserModel()
            let changed = recs.map { k, v -> (col: String, id: String, data: [String: Any]?) in
                let (col, id) = CloudSync.split(k)
                return (col, id, CloudSync.object(v))
            }.shuffled(using: &rng)
            CloudSync.applyBrowserRecords(changed, to: b, order: { order[$0] })
            assertArcLayout(b, n)
            // Its records equal the first Mac's: nothing moved, nothing to rewrite.
            XCTAssertEqual(Self.records(b, spaces: Self.spaceIds, agreed: order), recs)
        }
        XCTAssertEqual(Self.records(a, spaces: Self.spaceIds, agreed: order), recs)
    }

    // MARK: Folder membership through sync

    /// An Arc Space with a folder of 40 tabs (and a nested folder), as an import brings it in on Mac A.
    private func bigFolderMac() -> (BrowserModel, ArcSidebar.Space) {
        func tab(_ i: String) -> ArcSidebar.Tab { .init(id: "b\(i)", url: "https://t\(i).test/", title: "T\(i)") }
        let nested = ArcSidebar.Folder(id: "BN", name: "Nested", items: (0..<5).map { .tab(tab("n\($0)")) })
        let big = ArcSidebar.Folder(id: "BF", name: "Big", items: (0..<40).map { .tab(tab("\($0)")) } + [.folder(nested)])
        var s = ArcSidebar.Space(id: "sB", title: "Big")
        s.pinned = [.tab(tab("top")), .folder(big), .tab(tab("after"))]
        s.open = (0..<3).map { tab("u\($0)") }
        let a = BrowserModel()
        a.performBatch { _ = ArcSpaceImport.place(s, favorites: [], into: a, space: "space-big") }
        return (a, s)
    }

    private func membership(_ b: BrowserModel) -> [String: String] {
        var out: [String: String] = [:]
        for t in b.tabs { out[t.id.uuidString] = t.folderId?.uuidString ?? (t.listPinned ? "pinned" : "today") }
        return out
    }

    /// The owner's report: after a second Mac synced, most tabs of a 40-tab folder dropped into Today, on both Macs. B
    /// pulled tabs before their folder (pages of 1000 records, in the server's order) and pushed "left the folder".
    /// Now B, pulling in small shuffled pages and scanning between every page, never pushes a change it didn't make,
    /// and each folder takes its tabs back when it arrives; A, applying what B pushes, keeps everything.
    func testFolderMembershipSurvivesPagedPullsOutOfOrder() throws {
        let (a, _) = bigFolderMac()
        let ids = ["space-big"]
        let recs = Self.records(a, spaces: ids)
        let aLayout = membership(a)
        XCTAssertEqual(aLayout.values.filter { $0 == "today" }.count, 3)
        XCTAssertEqual(Dictionary(grouping: aLayout.values, by: { $0 }).values.map(\.count).max(), 40)

        for seed in 0..<6 {
            var rng = SeededRandom(seed: UInt64(seed + 11))
            var keys = recs.keys.filter { !$0.hasPrefix("spaces/") }.shuffled(using: &rng)
            // Worst case on some seeds: every tab before any folder.
            if seed == 0 { keys.sort { ($0.hasPrefix("folders/") ? 1 : 0, $0) < ($1.hasPrefix("folders/") ? 1 : 0, $1) } }
            let b = BrowserModel()
            var base: [String: String] = [:]
            for page in stride(from: 0, to: keys.count, by: 7).map({ Array(keys[$0..<min($0 + 7, keys.count)]) }) {
                for k in page { base[k] = recs[k] }
                let changed = page.map { k -> (col: String, id: String, data: [String: Any]?) in
                    let (col, id) = CloudSync.split(k)
                    return (col, id, CloudSync.object(recs[k]))
                }
                let agreed = base.compactMapValues { CloudSync.object($0)?["order"] as? Double }
                CloudSync.applyBrowserRecords(changed, to: b, order: { agreed[$0] }, record: { CloudSync.object(base[$0]) })
                // A scan now (between pages) would push whatever differs from the agreed records: nothing may.
                let snap = Self.records(b, spaces: ids, agreed: agreed, prior: base)
                for (k, v) in base { XCTAssertEqual(snap[k], v, "seed \(seed): B would push \(k)") }
            }
            XCTAssertEqual(membership(b), aLayout, "seed \(seed)")
            // B's push (nothing, or the same records) leaves A as it was.
            let agreed = base.compactMapValues { CloudSync.object($0)?["order"] as? Double }
            let fromB = Self.records(b, spaces: ids, agreed: agreed, prior: base)
            XCTAssertEqual(fromB, recs)
            let changed = fromB.filter { !$0.key.hasPrefix("spaces/") }.map { k, v -> (col: String, id: String, data: [String: Any]?) in
                let (col, id) = CloudSync.split(k)
                return (col, id, CloudSync.object(v))
            }
            CloudSync.applyBrowserRecords(changed, to: a, order: { agreed[$0] }, record: { CloudSync.object(fromB[$0]) })
            XCTAssertEqual(membership(a), aLayout)
        }
    }

    /// A tab whose folder never reaches this Mac keeps its folder in the record (it waits in Today here), and once the
    /// folder arrives in a later sync, even after a restart (the agreed records persist), it moves in.
    func testTabWaitsForItsFolderAcrossSyncs() throws {
        let (a, _) = bigFolderMac()
        let recs = Self.records(a, spaces: ["space-big"])
        let tabKeys = recs.keys.filter { $0.hasPrefix("tabs/") }
        var base: [String: String] = [:]
        for k in tabKeys { base[k] = recs[k] }
        let agreed = recs.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        let b = BrowserModel()
        CloudSync.applyBrowserRecords(tabKeys.map { k in let (c, i) = CloudSync.split(k); return (c, i, CloudSync.object(recs[k])) },
                                      to: b, order: { agreed[$0] }, record: { CloudSync.object(base[$0]) })
        XCTAssertEqual(membership(b).values.filter { $0 == "today" }.count, 3 + 45)   // all wait in Today here
        let snap = Self.records(b, spaces: ["space-big"], agreed: agreed, prior: base)
        for k in tabKeys { XCTAssertEqual(snap[k], recs[k]) }
        // The folders come later.
        let folderKeys = recs.keys.filter { $0.hasPrefix("folders/") }
        for k in folderKeys { base[k] = recs[k] }
        CloudSync.applyBrowserRecords(folderKeys.map { k in let (c, i) = CloudSync.split(k); return (c, i, CloudSync.object(recs[k])) },
                                      to: b, order: { agreed[$0] }, record: { CloudSync.object(base[$0]) })
        XCTAssertEqual(membership(b), membership(a))
        XCTAssertEqual(Self.records(b, spaces: ["space-big"], agreed: agreed, prior: base), recs)
    }

    /// Tabs that an older sync already dropped out of their folder go back in when the Space is imported from Arc again.
    func testReimportPutsDroppedTabsBack() throws {
        let (a, s) = bigFolderMac()
        let want = membership(a)
        for t in a.tabs where t.folderId != nil { a.setListPinned(t.id, false) }   // what the bug left
        XCTAssertNotEqual(membership(a), want)
        a.performBatch { _ = ArcSpaceImport.place(s, favorites: [], into: a, space: "space-big") }
        XCTAssertEqual(membership(a), want)
    }

    /// A rename on another device reaches this Mac's tab, so its next push doesn't put the old name back.
    func testRenameFromAnotherDeviceIsntPushedBack() throws {
        let (a, _) = bigFolderMac()
        var recs = Self.records(a, spaces: ["space-big"])
        let agreed = recs.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        func apply(_ b: BrowserModel, _ keys: [String]) {
            CloudSync.applyBrowserRecords(keys.map { k in let (c, i) = CloudSync.split(k); return (c, i, CloudSync.object(recs[k])) },
                                          to: b, order: { agreed[$0] }, record: { CloudSync.object(recs[$0]) })
        }
        let b = BrowserModel()
        apply(b, recs.keys.filter { !$0.hasPrefix("spaces/") }.sorted())
        let key = try XCTUnwrap(recs.keys.first { $0.hasPrefix("tabs/") })
        var d = try XCTUnwrap(CloudSync.object(recs[key]))
        d["customTitle"] = "Renamed elsewhere"
        recs[key] = CloudSync.canonical(d)
        apply(b, [key])
        XCTAssertEqual(Self.records(b, spaces: ["space-big"], agreed: agreed, prior: recs)[key], recs[key])
    }

    /// Spaces created from records arrive in the model in any order; ranking puts them in record order and leaves a
    /// Space that doesn't sync where it is.
    func testSpacesRankByRecordOrder() {
        let pos: [String: Double] = ["w": 1, "h": 2, "a": 3]
        XCTAssertEqual(CloudSync.ranked(["a", "local", "w", "h"], by: { pos[$0] }), ["w", "local", "h", "a"])
        XCTAssertEqual(CloudSync.ranked(["x", "y"], by: { _ in 5 }), ["x", "y"])      // ties keep their order
    }

    func testOrdersNeverTie() {
        // A gap too small to split: everything is numbered afresh instead of two records sharing a value.
        let agreed: [String: Double] = ["a": 1, "b": 1.0000000000000002]
        let o = CloudSync.orders(["a", "n", "m", "b"], agreed: { agreed[$0] })
        let vals = ["a", "n", "m", "b"].map { o[$0]! }
        XCTAssertEqual(vals, vals.sorted())
        XCTAssertEqual(Set(vals).count, 4)
    }

    /// The records of this imported layout, for Melon Mobile's test (ios/MelonKit SidebarOrderTests): the phone must show
    /// the same order. `MELON_WRITE_SYNC_FIXTURE=1` rewrites the file after a deliberate change.
    func testMobileFixtureIsCurrent() throws {
        let arc = try arc(), a = BrowserModel(), n = names(arc)
        importAll(arc, into: a)
        let recs = Self.records(a, spaces: Self.spaceIds)
        var doc: [String: Any] = [:]
        for (k, v) in recs { doc[k] = CloudSync.object(v) }
        // Arc ids for the phone test's expectations.
        var ids: [String: String] = [:]
        for (u, name) in n { ids[u.uuidString] = name }
        let data = try JSONSerialization.data(withJSONObject: ["records": doc, "arcIds": ids], options: [.sortedKeys, .prettyPrinted])
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("ios/MelonKit/Tests/Fixtures/imported-sidebar-records.json")
        if ProcessInfo.processInfo.environment["MELON_WRITE_SYNC_FIXTURE"] == "1" {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url)
        }
        let onDisk = try Data(contentsOf: url)
        let parse = { (d: Data) in try JSONSerialization.jsonObject(with: d) as? NSDictionary }
        XCTAssertEqual(try parse(onDisk), try parse(data), "run with MELON_WRITE_SYNC_FIXTURE=1 to refresh the phone's fixture")
    }
}

/// A small deterministic generator, so the shuffles repeat.
struct SeededRandom: RandomNumberGenerator {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}
