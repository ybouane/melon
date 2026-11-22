import XCTest
@testable import Melon

/// Ordering inside folders of the Pinned section: several tabs or one dropped at an exact place (before or after a
/// child, at the top, in a nested folder), moved within their folder and out of it, and that order surviving a save,
/// a relaunch and a sync round. Synthetic fixture only.
@MainActor
final class FolderOrderTests: XCTestCase {
    /// Space "s": folder F (A, B, C, D) with nested folder N (N1, N2) after D, pinned P1, Today T1…T4. Tabs reach the
    /// folders the way sync and "Move to Folder" put them there (no explicit place yet), like most real folders.
    private func model() -> (BrowserModel, [String: UUID], f: UUID, n: UUID) {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        var ids: [String: UUID] = [:]
        let f = m.newFolder(named: "F", edit: false)
        let n = m.newFolder(named: "N", in: f, edit: false)
        m.performBatch {
            @MainActor func add(_ name: String, folder: UUID?, listPinned: Bool = false) {
                let id = UUID(); ids[name] = id
                m.insertSyncedTab(id: id, url: "https://\(name.lowercased()).test/", title: name, spaceId: "s", pinned: false,
                                  folderId: folder, listPinned: listPinned)
            }
            for x in ["A", "B", "C", "D"] { add(x, folder: f) }
            for x in ["N1", "N2"] { add(x, folder: n) }
            add("P1", folder: nil, listPinned: true)
            for k in 1...4 { add("T\(k)", folder: nil) }
        }
        return (m, ids, f, n)
    }

    /// The sidebar as text: the Pinned section with folders as Name[...], then Today after a bar. Tabs are named by their
    /// address (a woken tab's page title is whatever the test host reports).
    private func layout(_ m: BrowserModel) -> String {
        func name(_ id: UUID) -> String {
            guard let t = m.info(id) else { return "?" }
            return URL(string: t.url)?.host?.replacingOccurrences(of: ".test", with: "").uppercased() ?? t.title
        }
        func walk(_ p: UUID?) -> String {
            m.pinnedChildren(of: p).map { item -> String in
                switch item {
                case .tab(let id): return name(id)
                case .folder(let id): return "\(m.folders.first { $0.id == id }?.name ?? "?")[\(walk(id))]"
                }
            }.joined(separator: " ")
        }
        let today = m.visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }.map { name($0.id) }.joined(separator: " ")
        return "\(walk(nil)) | \(today)"
    }

    func testFixture() {
        let (m, _, _, _) = model()
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C D] P1 | T1 T2 T3 T4")
    }

    // MARK: Several tabs at an exact place

    func testSeveralFromTodayBeforeAChild() {
        let (m, t, f, _) = model()
        m.moveTabs([t["T1"]!, t["T3"]!], to: .pinned(parent: f, before: t["B"]!))
        XCTAssertEqual(layout(m), "F[N[N1 N2] A T1 T3 B C D] P1 | T2 T4")
    }

    func testSeveralFromTodayAfterAChild() {
        let (m, t, f, _) = model()
        let moving: Set<UUID> = [t["T1"]!, t["T3"]!]
        m.moveTabs([t["T1"]!, t["T3"]!], to: .pinned(parent: f, before: m.pinnedItem(after: t["C"]!, in: f, ignoring: moving)))
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C T1 T3 D] P1 | T2 T4")
    }

    func testSeveralAtTheTopOfAFolder() {
        let (m, t, f, n) = model()
        m.moveTabs([t["T2"]!, t["T4"]!], to: .pinned(parent: f, before: m.pinnedChildren(of: f).first?.id))
        XCTAssertEqual(layout(m), "F[T2 T4 N[N1 N2] A B C D] P1 | T1 T3")
        m.moveTabs([t["T1"]!], to: .pinned(parent: n, before: t["N2"]!))
        XCTAssertEqual(layout(m), "F[T2 T4 N[N1 T1 N2] A B C D] P1 | T3")
    }

    func testSeveralWithinTheirFolder() {
        let (m, t, f, _) = model()
        m.moveTabs([t["C"]!, t["D"]!], to: .pinned(parent: f, before: t["A"]!))
        XCTAssertEqual(layout(m), "F[N[N1 N2] C D A B] P1 | T1 T2 T3 T4")
        m.moveTabs([t["C"]!, t["A"]!], to: .pinned(parent: f, before: nil))
        XCTAssertEqual(layout(m), "F[N[N1 N2] D B C A] P1 | T1 T2 T3 T4")
    }

    func testSeveralFromAnotherFolderAndPinned() {
        let (m, t, f, n) = model()
        m.moveTabs([t["P1"]!, t["N2"]!], to: .pinned(parent: f, before: t["C"]!))
        XCTAssertEqual(layout(m), "F[N[N1] A B P1 N2 C D] | T1 T2 T3 T4")
        // Out of the folders, before the folder at the top level.
        m.moveTabs([t["B"]!, t["N1"]!], to: .pinned(parent: nil, before: f))
        XCTAssertEqual(layout(m), "B N1 F[N[] A P1 N2 C D] | T1 T2 T3 T4")
        _ = n
    }

    // MARK: One tab

    func testOneTabWithinItsFolder() {
        let (m, t, f, _) = model()
        m.placeInPinned(t["D"]!, in: f, before: t["A"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] D A B C] P1 | T1 T2 T3 T4")
        m.placeInPinned(t["D"]!, in: f, after: t["B"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B D C] P1 | T1 T2 T3 T4")
        m.moveTab(t["D"]!, by: 1)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C D] P1 | T1 T2 T3 T4")
        m.moveTab(t["A"]!, by: -1)
        XCTAssertEqual(layout(m), "F[A N[N1 N2] B C D] P1 | T1 T2 T3 T4")
    }

    func testOneTabFromTodayIntoAFolderAndOut() {
        let (m, t, f, _) = model()
        m.placeInPinned(t["T2"]!, in: f, before: t["C"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B T2 C D] P1 | T1 T3 T4")
        m.placeInPinned(t["B"]!, in: nil, after: f)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A T2 C D] B P1 | T1 T3 T4")
        m.placeInToday(t["C"]!, before: t["T3"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A T2 D] B P1 | T1 C T3 T4")
    }

    /// "Move to Folder" from the menu puts a tab at the end of that folder, never in the middle of a placed order.
    func testMoveToFolderMenuGoesLast() {
        let (m, t, f, _) = model()
        m.placeInPinned(t["D"]!, in: f, before: t["A"]!)          // the folder now has a placed order
        m.setFolder(t["T1"]!, f)
        XCTAssertEqual(layout(m), "F[N[N1 N2] D A B C T1] P1 | T2 T3 T4")
        m.placeInPinned(t["T1"]!, in: f, before: t["A"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] D T1 A B C] P1 | T2 T3 T4")
    }

    // MARK: Order survives a save, a relaunch and sync

    func testFolderOrderSurvivesRelaunch() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("melon-folder-order-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let (m, t, f, _) = model()
        let store = SessionStore(directory: dir)
        m.session = store
        m.moveTabs([t["T1"]!, t["T3"]!], to: .pinned(parent: f, before: t["B"]!))
        m.placeInPinned(t["D"]!, in: f, before: t["A"]!)
        let shown = layout(m)
        XCTAssertEqual(shown, "F[N[N1 N2] D A T1 T3 B C] P1 | T2 T4")
        let b = BrowserModel()
        b.session = SessionStore(directory: dir)
        b.restoreSession(activeSpace: "s")
        XCTAssertEqual(layout(b), shown)
    }

    /// A move here, then a pull of an unrelated change before this Mac's scan ran: the moved tabs stay where dropped.
    func testPullBeforeTheScanKeepsTheDrop() throws {
        let (m, t, f, _) = model()
        // Agreed values as this Mac pushed them before the move.
        let before = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { _ in nil })
        let agreed = before.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        m.moveTabs([t["T1"]!, t["T3"]!], to: .pinned(parent: f, before: t["B"]!))
        m.placeInPinned(t["D"]!, in: f, before: t["A"]!)
        let shown = layout(m)
        // Another device renamed T4.
        var rec = try XCTUnwrap(CloudSync.object(before["tabs/\(t["T4"]!.uuidString)"]))
        rec["customTitle"] = "Renamed"
        CloudSync.applyBrowserRecords([("tabs", t["T4"]!.uuidString, rec)], to: m, order: { agreed[$0] })
        XCTAssertEqual(layout(m), shown)
    }

    /// The records this Mac pushes after the move put a second Mac's folder (and the phone's) in the same order.
    func testSecondMacShowsTheDroppedOrder() throws {
        let (m, t, f, _) = model()
        let first = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { _ in nil })
        var agreed = first.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        // Mac B has what Mac A pushed first.
        let b = BrowserModel()
        b.currentSpaceId = "s"
        func changes(_ recs: [String: String]) -> [(col: String, id: String, data: [String: Any]?)] {
            recs.sorted { $0.key < $1.key }.map { k, v in let (c, i) = CloudSync.split(k); return (c, i, CloudSync.object(v)) }
        }
        CloudSync.applyBrowserRecords(changes(first), to: b, order: { agreed[$0] })
        XCTAssertEqual(layout(b), layout(m))
        // A drops tabs inside the folder, pushes; B pulls just the records that changed.
        m.moveTabs([t["T1"]!, t["T3"]!], to: .pinned(parent: f, before: t["B"]!))
        m.moveTabs([t["D"]!, t["C"]!], to: .pinned(parent: f, before: t["A"]!))
        let second = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false, agreed: { agreed[$0] })
        let delta = second.filter { first[$0.key] != $0.value }
        for (k, v) in second { agreed[k] = CloudSync.object(v)?["order"] as? Double }
        CloudSync.applyBrowserRecords(changes(delta), to: b, order: { agreed[$0] })
        XCTAssertEqual(layout(b), layout(m))
        XCTAssertEqual(layout(m), "F[N[N1 N2] D C A T1 T3 B] P1 | T2 T4")
    }

    // MARK: Menus and drop zones

    /// With sync on, every tab has a place in the shared order (`applySyncedOrder` lists them all). "Move to Folder" used
    /// to keep that old place, so the tab landed anywhere in the folder (often the top); it goes last now. Pin goes last
    /// in the Pinned section, Unpin first in Today, Remove from Folder just after the folder.
    func testMenuMovesIgnoreAnOldPlaceInTheSharedOrder() {
        let (m, t, f, n) = model()
        // Positions as a pull gives them: Today's tabs numbered before the folder's.
        var positions: [UUID: Double] = [:]
        for (k, n) in ["T1", "T2", "T3", "T4", "P1", "A", "B", "C", "D", "N1", "N2"].enumerated() { positions[t[n]!] = Double(k) }
        m.applySyncedOrder(tabOrder: positions, folderOrder: [f: 3.5, n: 4.6])
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C D] P1 | T1 T2 T3 T4")
        m.moveToFolder(t["T1"]!, f)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C D T1] P1 | T2 T3 T4")
        m.togglePinnedSection(t["T2"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A B C D T1] P1 T2 | T3 T4")
        m.togglePinnedSection(t["B"]!)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A C D T1] P1 T2 | B T3 T4")
        m.moveToFolder(t["C"]!, nil)
        XCTAssertEqual(layout(m), "F[N[N1 N2] A D T1] C P1 T2 | B T3 T4")
        m.moveToFolder(t["N1"]!, nil)
        XCTAssertEqual(layout(m), "F[N[N2] N1 A D T1] C P1 T2 | B T3 T4")
    }

    /// An open folder with tabs has no "into" band: its lower half is the top of its tabs.
    func testOpenFolderRowHasNoIntoBand() {
        XCTAssertFalse(SidebarDropZone.folderTakesMiddle(open: true, hasChildren: true))
        XCTAssertTrue(SidebarDropZone.folderTakesMiddle(open: false, hasChildren: true))
        XCTAssertTrue(SidebarDropZone.folderTakesMiddle(open: true, hasChildren: false))
        XCTAssertEqual(SidebarDropZone.at(y: 20, height: 32, hasMiddle: false), .after)
        XCTAssertEqual(SidebarDropZone.at(y: 10, height: 32, hasMiddle: false), .before)
    }
}
