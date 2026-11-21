import Foundation
import Testing
@testable import MelonKit

// The phone shows a synced Space in the desktop's order: Spaces, the Pinned section (folders and tabs mixed, nested
// folders), Today. The fixture is what the Mac pushes for an Arc import (written by the Mac's SidebarOrderTests).

private func fixture() throws -> (records: [String: JSON], arcIds: [String: String]) {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/imported-sidebar-records.json")
    struct Doc: Decodable { var records: [String: JSON]; var arcIds: [String: String] }
    let doc = try JSONDecoder().decode(Doc.self, from: Data(contentsOf: url))
    return (doc.records, doc.arcIds)
}

private func sidebar(_ snap: SyncMapper.Snapshot, _ spaceId: String) -> SpaceSidebar {
    let tabs = snap.tabs.filter { $0.spaceId == spaceId }
    let byId = Dictionary(snap.tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    return SpaceSidebar.build(tabs: tabs, folders: snap.folders.filter { $0.spaceId == spaceId },
                              split: { $0.splitId.flatMap { snap.splits[$0] } },
                              leaves: { $0.tree.leaves.compactMap { byId[$0] } })
}

/// Rows as "t:<name>" / "f:<name>" / "s:<names>" lines, indented by nesting.
private func lines(_ rows: [SpaceSidebar.Row], _ name: (String) -> String, depth: Int = 0) -> [String] {
    let pad = String(repeating: "  ", count: depth)
    return rows.flatMap { row -> [String] in
        switch row {
        case .tab(let t): return [pad + "t:" + name(t.id)]
        case .split(_, let leaves): return [pad + "s:" + leaves.map { name($0.id) }.joined(separator: "+")]
        case .folder(let f, let children): return [pad + "f:" + name(f.id)] + lines(children, name, depth: depth + 1)
        }
    }
}

@Test func importedMacLayoutShowsInTheSameOrderOnThePhone() throws {
    let (records, arcIds) = try fixture()
    // The records arrive in whatever order the store lists them: the phone sorts by `order`, never by name or id.
    let snap = SyncMapper.build(records: records, shares: [:])
    #expect(snap.spaces.map(\.id) == ["space-work", "space-home", "space-alpha"])
    let name = { (id: String) in arcIds[id] ?? id }

    let work = sidebar(snap, "space-work")
    #expect(work.favorites.map { name($0.id) } == ["fav2", "fav1"])
    #expect(lines(work.pinned, name) == ["t:zt1", "f:zF1", "  t:zF1b", "  f:zF1N", "    t:zN2", "    t:zN1", "  t:zF1a",
                                         "t:zt2", "f:zF2", "t:zs1", "t:zs2", "t:zt3"])
    #expect(lines(work.tabs, name) == ["t:zu3", "t:zu1", "t:zu2"])
    // Swiping walks the same order: Favorites, Pinned (folder tabs in place), Today.
    #expect(work.tabsInDisplayOrder.map { name($0.id) }.prefix(4) == ["fav2", "fav1", "zt1", "zF1b"])
    #expect(work.tabsInDisplayOrder.map { name($0.id) }.suffix(3) == ["zu3", "zu1", "zu2"])

    let home = sidebar(snap, "space-home")
    #expect(lines(home.pinned, name) == ["f:aF", "  t:aFt", "t:at1"])
    #expect(lines(home.tabs, name) == ["t:au2", "t:au1"])
    #expect(sidebar(snap, "space-alpha") == SpaceSidebar())
}

@Test func sidebarMixesFoldersToolTabsAndSplitsByOrder() {
    func web(_ id: String, _ order: Double, pinned: Bool = false, listPinned: Bool = false, folder: String? = nil, split: String? = nil) -> SyncedTab {
        SyncedTab(id: id, spaceId: "S", content: .web(url: "https://\(id).test/"), title: id, pinned: pinned, listPinned: listPinned,
                  folderId: folder, splitId: split, order: order)
    }
    func tool(_ id: String, _ order: Double, listPinned: Bool = false, split: String? = nil) -> SyncedTab {
        SyncedTab(id: id, spaceId: "S", content: .tool(kind: .terminal, sid: nil, runId: nil, path: nil), title: id,
                  listPinned: listPinned, splitId: split, order: order)
    }
    let folders = [SyncedFolder(id: "F", spaceId: "S", name: "F", order: 3), SyncedFolder(id: "G", spaceId: "S", name: "G", parentId: "F", order: 5),
                   SyncedFolder(id: "E", spaceId: "S", name: "E", order: 1)]
    let tabs = [
        web("fav", 0, pinned: true),
        web("p1", 2, listPinned: true),                 // between two folders
        web("inF", 4, folder: "F"), web("inG", 6, folder: "G"), web("inF2", 7, folder: "F"),
        tool("ptool", 8, listPinned: true),
        web("lost", 9, folder: "gone"),                 // its folder isn't here: Today, as on the desktop
        web("t1", 10), tool("term", 11), web("sa", 12, split: "SP"), tool("sb", 13, split: "SP"), web("t2", 14),
        web("tie-b", 15), web("tie-a", 15),             // equal orders keep the order they came in
    ]
    let splits = ["SP": SplitLayout(id: "SP", spaceId: "S", tree: .split(vertical: false, children: [.leaf(tabId: "sa"), .leaf(tabId: "sb")],
                                                                         fractions: [0.5, 0.5]))]
    let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    let s = SpaceSidebar.build(tabs: tabs.shuffled().sorted { $0.order < $1.order || ($0.order == $1.order && $0.id > $1.id) },
                               folders: folders.shuffled(), split: { $0.splitId.flatMap { splits[$0] } },
                               leaves: { $0.tree.leaves.compactMap { byId[$0] } })
    #expect(s.favorites.map(\.id) == ["fav"])
    #expect(lines(s.pinned, { $0 }) == ["f:E", "t:p1", "f:F", "  t:inF", "  f:G", "    t:inG", "  t:inF2", "t:ptool"])
    #expect(lines(s.tabs, { $0 }) == ["t:lost", "t:t1", "t:term", "s:sa+sb", "t:t2", "t:tie-b", "t:tie-a"])
}

/// Favorites after a drag on the Mac and a tie between two devices (the Mac's FavoritesOrderTests writes the fixture with
/// the order the Mac shows): the phone shows the same, ties by id.
@Test func favoritesShowInTheMacsOrderOnThePhone() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/favorites-order-records.json")
    struct Doc: Decodable { var records: [String: JSON]; var favorites: [String]; var today: [String] }
    let doc = try JSONDecoder().decode(Doc.self, from: Data(contentsOf: url))
    let snap = SyncMapper.build(records: doc.records, shares: [:])
    let s = sidebar(snap, "space-fav")
    #expect(s.favorites.map(\.id) == doc.favorites)
    #expect(lines(s.tabs, { $0 }) == doc.today.map { "t:" + $0 })
}
