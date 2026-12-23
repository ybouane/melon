import XCTest
@testable import Melon

/// Selecting several sidebar tabs (⌘-click, ⇧-click) and moving them together. Synthetic fixture only.
@MainActor
final class SidebarSelectionTests: XCTestCase {
    private let a = UUID(), b = UUID(), c = UUID(), d = UUID(), e = UUID(), s1 = UUID(), s2 = UUID()
    /// Rows as the sidebar shows them: A, B, a split S1|S2, C, D, E.
    private var units: [[UUID]] { [[a], [b], [s1, s2], [c], [d], [e]] }

    // MARK: Selection

    func testCommandClickAddsToTheActiveTab() {
        var sel = SidebarSelection()
        sel.click(c, .toggle, units: units, active: a)
        XCTAssertEqual(sel.ordered(units: units), [a, c])          // the active tab comes along, as in Arc
        sel.click(e, .toggle, units: units, active: a)
        XCTAssertEqual(sel.ordered(units: units), [a, c, e])
        sel.click(c, .toggle, units: units, active: a)             // ⌘-click again takes it out
        XCTAssertEqual(sel.ordered(units: units), [a, e])
        sel.click(e, .toggle, units: units, active: a)             // down to the active tab alone: no selection
        XCTAssertTrue(sel.isEmpty)
    }

    func testCommandClickWithoutAnActiveRow() {
        // The active tab is a Favorite (not a row): the first ⌘-clicked row stands alone, the next joins it.
        var sel = SidebarSelection()
        sel.click(b, .toggle, units: units, active: nil)
        XCTAssertEqual(sel.ordered(units: units), [b])
        sel.click(d, .toggle, units: units, active: nil)
        XCTAssertEqual(sel.ordered(units: units), [b, d])
    }

    func testShiftClickSelectsTheRunInDisplayOrder() {
        var sel = SidebarSelection()
        sel.click(d, .range, units: units, active: b)              // from the active tab down
        XCTAssertEqual(sel.ordered(units: units), [b, s1, s2, c, d])
        sel.click(a, .range, units: units, active: b)              // the other way: the run is replaced, same anchor
        XCTAssertEqual(sel.ordered(units: units), [a, b])
    }

    func testShiftClickKeepsCommandClickedRows() {
        var sel = SidebarSelection()
        sel.click(a, .toggle, units: units, active: e)             // {E, A}, anchor A
        sel.click(c, .toggle, units: units, active: e)             // {E, A, C}, anchor C
        sel.click(d, .range, units: units, active: e)              // C…D added, A and E kept
        XCTAssertEqual(sel.ordered(units: units), [a, c, d, e])
        XCTAssertEqual(sel.anchor, c)
        sel.click(b, .range, units: units, active: e)              // B…C instead of C…D
        XCTAssertEqual(sel.ordered(units: units), [a, b, s1, s2, c, e])
    }

    func testASplitIsSelectedWhole() {
        var sel = SidebarSelection()
        sel.click(s2, .toggle, units: units, active: a)            // a click on one of its tabs takes the pill
        XCTAssertEqual(sel.ordered(units: units), [a, s1, s2])
        XCTAssertEqual(sel.rowCount(units: units), 2)
        sel.click(s1, .toggle, units: units, active: a)
        XCTAssertTrue(sel.isEmpty)
    }

    func testPlainClickAndClear() {
        var sel = SidebarSelection()
        sel.click(c, .toggle, units: units, active: a)
        sel.click(d, .plain, units: units, active: a)
        XCTAssertTrue(sel.isEmpty)
        XCTAssertNil(sel.anchor)
        sel.click(c, .toggle, units: units, active: a)
        sel.clear()
        XCTAssertTrue(sel.isEmpty)
        // A click on something that isn't a row (a Favorite) is a plain click.
        sel.click(c, .toggle, units: units, active: a)
        sel.click(UUID(), .toggle, units: units, active: a)
        XCTAssertTrue(sel.isEmpty)
    }

    func testModifierKeys() {
        XCTAssertEqual(SidebarSelection.click(for: [.command]), .toggle)
        XCTAssertEqual(SidebarSelection.click(for: [.shift]), .range)
        XCTAssertEqual(SidebarSelection.click(for: [.shift, .command]), .range)
        XCTAssertEqual(SidebarSelection.click(for: [.option]), .plain)
        XCTAssertEqual(SidebarSelection.click(for: []), .plain)
    }

    func testPruneDropsTabsThatLeftTheList() {
        var sel = SidebarSelection()
        sel.click(c, .toggle, units: units, active: a)
        sel.click(e, .toggle, units: units, active: a)
        sel.prune(units: units.filter { $0 != [c] }, active: a)        // C closed
        XCTAssertEqual(sel.ordered(units: units), [a, e])
        sel.prune(units: units.filter { $0 != [e] }, active: a)        // E gone too: the active tab alone is no selection
        XCTAssertTrue(sel.isEmpty)
    }

    // MARK: Placement

    func testLineKeepsRelativeOrderAtTheDropPoint() {
        // Moving C and A (given in sidebar order: A, C) before E.
        XCTAssertEqual(MultiMove.line([1, 2, 3, 4, 5], moving: [1, 3], before: 5), [2, 4, 1, 3, 5])
        XCTAssertEqual(MultiMove.line([1, 2, 3, 4, 5], moving: [4, 5], before: 1), [4, 5, 1, 2, 3])
        XCTAssertEqual(MultiMove.line([1, 2, 3, 4, 5], moving: [2, 4], before: nil), [1, 3, 5, 2, 4])
        // Dropped "before" a row that is itself moving: they land before the first row after it that stays.
        XCTAssertEqual(MultiMove.line([1, 2, 3, 4, 5], moving: [2, 3], before: 3), [1, 2, 3, 4, 5])
        XCTAssertEqual(MultiMove.line([1, 2, 3, 4, 5], moving: [1, 3], before: 3), [2, 1, 3, 4, 5])
        XCTAssertEqual(MultiMove.line([1, 2, 3], moving: [2, 3], before: 3), [1, 2, 3])
        // Ids new to the line join it.
        XCTAssertEqual(MultiMove.line([1, 2, 3], moving: [9, 8], before: 2), [1, 9, 8, 2, 3])
        XCTAssertEqual(MultiMove.resolve(3, in: [1, 2, 3, 4], moving: [3]), 4)
        XCTAssertNil(MultiMove.resolve(4, in: [1, 2, 3, 4], moving: [4]))
        XCTAssertEqual(MultiMove.resolve(2, in: [1, 2, 3, 4], moving: [3]), 2)
    }

    // MARK: Moving several tabs in a model

    /// A Space "s": folder F (F1, F2), pinned P1, Today T1…T5.
    private func model() -> (BrowserModel, [String: UUID], UUID) {
        let m = BrowserModel()
        m.currentSpaceId = "s"
        var ids: [String: UUID] = [:]
        let f = m.newFolder(named: "F", edit: false)
        m.performBatch {
            for n in ["F1", "F2"] {
                let id = UUID(); ids[n] = id
                m.insertSyncedTab(id: id, url: "https://\(n.lowercased()).test/", title: n, spaceId: "s", pinned: false, folderId: f)
            }
            let p = UUID(); ids["P1"] = p
            m.insertSyncedTab(id: p, url: "https://p1.test/", title: "P1", spaceId: "s", pinned: false, folderId: nil, listPinned: true)
            for k in 1...5 {
                let id = UUID(); ids["T\(k)"] = id
                m.insertSyncedTab(id: id, url: "https://t\(k).test/", title: "T\(k)", spaceId: "s", pinned: false, folderId: nil)
            }
        }
        return (m, ids, f)
    }

    private func layout(_ m: BrowserModel) -> String {
        func name(_ id: UUID) -> String { m.info(id)?.title ?? "?" }
        func walk(_ parent: UUID?) -> String {
            m.pinnedChildren(of: parent).map { item -> String in
                switch item {
                case .tab(let id): return name(id)
                case .folder(let id): return "\(m.folders.first { $0.id == id }?.name ?? "?")[\(walk(id))]"
                }
            }.joined(separator: " ")
        }
        let favs = m.visibleTabs.filter(\.pinned).map { name($0.id) }.joined(separator: " ")
        let today = m.visibleTabs.filter { !$0.pinned && !$0.listPinned && $0.folderId == nil }.map { name($0.id) }.joined(separator: " ")
        return "{\(favs)} \(walk(nil)) | \(today)"
    }

    func testCloseOtherTabsClosesOnlyTodayTabs() {
        let (m, t, _) = model()
        m.closeOthers(t["T3"]!)
        XCTAssertEqual(layout(m), "{} F[F1 F2] P1 | T3")
        m.closeOthers(t["P1"]!)                                        // from a pinned row: every Today tab
        XCTAssertEqual(layout(m), "{} F[F1 F2] P1 | ")
    }

    func testUnitsFollowTheSidebar() {
        let (m, t, f) = model()
        XCTAssertEqual(layout(m), "{} F[F1 F2] P1 | T1 T2 T3 T4 T5")
        XCTAssertEqual(m.sidebarUnits().joined().map { m.info($0)!.title }, ["F1", "F2", "P1", "T1", "T2", "T3", "T4", "T5"])
        m.toggleFolder(f)                                              // a closed folder's tabs aren't rows
        XCTAssertEqual(m.sidebarUnits().joined().map { m.info($0)!.title }, ["P1", "T1", "T2", "T3", "T4", "T5"])
        // ⇧-click across the Pinned section and Today, from a ⌘-clicked anchor.
        m.toggleFolder(f)
        XCTAssertTrue(m.sidebarClick(t["T3"]!, .toggle))
        XCTAssertTrue(m.sidebarClick(t["F2"]!, .range))
        XCTAssertEqual(m.selectedTabsInOrder.map { m.info($0)!.title }, ["F2", "P1", "T1", "T2", "T3"])
        XCTAssertFalse(m.sidebarClick(t["T5"]!, .plain))               // a plain click opens the row and ends the selection
        XCTAssertTrue(m.sidebarSelection.isEmpty)
    }

    func testMoveIntoAFolderKeepsOrderAndMembership() {
        let (m, t, f) = model()
        m.moveTabs([t["T2"]!, t["T4"]!], to: .pinned(parent: f, before: t["F2"]!))
        XCTAssertEqual(layout(m), "{} F[F1 T2 T4 F2] P1 | T1 T3 T5")
        for n in ["T2", "T4"] {
            XCTAssertEqual(m.info(t[n]!)?.folderId, f)
            XCTAssertEqual(m.info(t[n]!)?.listPinned, false)
        }
        // Into the Pinned section's top level, after P1 (the end), from a folder and Today at once.
        m.moveTabs([t["F1"]!, t["T5"]!], to: .pinned(parent: nil, before: nil))
        XCTAssertEqual(layout(m), "{} F[T2 T4 F2] P1 F1 T5 | T1 T3")
        XCTAssertNil(m.info(t["F1"]!)?.folderId)
        XCTAssertEqual(m.info(t["T5"]!)?.listPinned, true)
        // Above the folder.
        m.moveTabs([t["F1"]!, t["T5"]!], to: .pinned(parent: nil, before: f))
        XCTAssertEqual(layout(m), "{} F1 T5 F[T2 T4 F2] P1 | T1 T3")
    }

    func testMoveIntoToday() {
        let (m, t, f) = model()
        // Out of the folder and the Pinned section, landing before T3, in sidebar order.
        m.moveTabs([t["F1"]!, t["P1"]!], to: .today(before: t["T3"]!))
        XCTAssertEqual(layout(m), "{} F[F2] | T1 T2 F1 P1 T3 T4 T5")
        XCTAssertNil(m.info(t["F1"]!)?.folderId)
        XCTAssertEqual(m.info(t["P1"]!)?.listPinned, false)
        // Reorder within Today, dropped on a selected row: before the next row that stays.
        m.moveTabs([t["T1"]!, t["T4"]!], to: .today(before: t["T4"]!))
        XCTAssertEqual(layout(m), "{} F[F2] | T2 F1 P1 T3 T1 T4 T5")
        m.moveTabs([t["T5"]!, t["T2"]!], to: .today(before: nil))       // given out of order: moved as given
        XCTAssertEqual(layout(m), "{} F[F2] | F1 P1 T3 T1 T4 T5 T2")
        _ = f
    }

    func testMoveIntoFavorites() {
        let (m, t, _) = model()
        m.moveTabs([t["F2"]!, t["T1"]!, t["T3"]!], to: .favorites)
        XCTAssertEqual(layout(m), "{F2 T1 T3} F[F1] P1 | T2 T4 T5")
        XCTAssertNil(m.info(t["F2"]!)?.folderId)
    }

    func testAMoveIgnoresAMissingFolder() {
        let (m, t, _) = model()
        let before = layout(m)
        m.moveTabs([t["T1"]!], to: .pinned(parent: UUID(), before: nil))
        XCTAssertEqual(layout(m), before)
        m.moveTabs([UUID()], to: .today(before: nil))
        XCTAssertEqual(layout(m), before)
    }

    /// The moved tabs' sync records carry their new folder and orders that sort them where they now show.
    func testSyncRecordsFollowAMultiMove() throws {
        let (m, t, f) = model()
        m.moveTabs([t["T5"]!, t["T1"]!, t["P1"]!].sorted { a, b in
            m.sidebarUnits().joined().firstIndex(of: a)! < m.sidebarUnits().joined().firstIndex(of: b)!
        }, to: .pinned(parent: f, before: t["F1"]!))
        XCTAssertEqual(layout(m), "{} F[P1 T1 T5 F1 F2] | T2 T3 T4")
        let recs = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false,
                                            agreed: { _ in nil }, prior: { _ in nil })
        func rec(_ n: String) throws -> [String: Any] { try XCTUnwrap(CloudSync.object(recs["tabs/\(t[n]!.uuidString)"])) }
        for n in ["P1", "T1", "T5"] {
            XCTAssertEqual(try rec(n)["folderId"] as? String, f.uuidString)
            XCTAssertNil(try rec(n)["listPinned"])
        }
        let shown = ["P1", "T1", "T5", "F1", "F2", "T2", "T3", "T4"]
        let orders = try shown.map { try XCTUnwrap(rec($0)["order"] as? Double) }
        XCTAssertEqual(orders, orders.sorted())
    }

    /// A Today tab waiting for a folder this Mac hasn't received keeps that folder in its record when the selection it's
    /// part of is reordered within Today (the guard from "sync keeps folder membership").
    func testWaitingTabKeepsItsFolderThroughAMultiMove() throws {
        let (m, t, _) = model()
        let unknown = UUID()
        let key = "tabs/\(t["T2"]!.uuidString)"
        let prior = CloudSync.canonical(["spaceId": "s", "url": "https://t2.test/", "title": "T2", "pinned": false,
                                         "order": 3.0, "folderId": unknown.uuidString])
        m.moveTabs([t["T2"]!, t["T3"]!], to: .today(before: nil))
        let recs = CloudSync.browserRecords(m, space: "s", toolsSync: false, splitsSync: false,
                                            agreed: { _ in nil },
                                            prior: { $0 == key ? CloudSync.object(prior) : nil })
        XCTAssertEqual(CloudSync.object(recs[key])?["folderId"] as? String, unknown.uuidString)
    }
}
