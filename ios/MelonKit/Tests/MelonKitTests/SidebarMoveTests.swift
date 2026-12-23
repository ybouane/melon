import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import MelonKit

private func web(_ id: String, _ order: Double, listPinned: Bool = false, folder: String? = nil, split: String? = nil) -> SyncedTab {
    SyncedTab(id: id, spaceId: "S", content: .web(url: "https://\(id).test/"), title: id, listPinned: listPinned, folderId: folder,
              splitId: split, order: order)
}

/// The rows after writing the changes, sorted as every device sorts them.
private func applied(_ rows: [SpaceSidebar.Row], _ changes: [SidebarMove.Change]) -> [String] {
    let new = Dictionary(changes.map { ($0.id, $0.order) }, uniquingKeysWith: { a, _ in a })
    return rows.map { row -> (String, Double) in
        switch row {
        case .tab(let t): (t.id, new[t.id] ?? t.order)
        case .folder(let f, _): (f.id, new[f.id] ?? f.order)
        case .split(let s, let leaves): (s.id, leaves.map { new[$0.id] ?? $0.order }.min() ?? 0)
        }
    }.sorted { $0.1 < $1.1 }.map(\.0)
}

@Test func movingOneRowRewritesOnlyThatRow() {
    let rows: [SpaceSidebar.Row] = [.tab(web("a", 1)), .tab(web("b", 2)), .tab(web("c", 3)), .tab(web("d", 4))]
    // Down, up, to the top, to the bottom.
    let cases: [(String, String, Bool, Double, [String])] = [
        ("a", "c", true, 3.5, ["b", "c", "a", "d"]),
        ("d", "b", false, 1.5, ["a", "d", "b", "c"]),
        ("c", "a", false, 0, ["c", "a", "b", "d"]),
        ("a", "d", true, 5, ["b", "c", "d", "a"]),
    ]
    for (moving, target, after, order, expected) in cases {
        let changes = SidebarMove.changes(rows: rows, moving: "tab-\(moving)", target: "tab-\(target)", after: after)
        #expect(changes == [.init(isFolder: false, id: moving, order: order)])
        #expect(applied(rows, changes) == expected)
    }
    // A swap of neighbours still writes the row that was dragged, not the one it passed.
    #expect(SidebarMove.changes(rows: rows, moving: "tab-c", target: "tab-b", after: false).map(\.id) == ["c"])
    // Nowhere new, onto itself, or a row that isn't in the group.
    #expect(SidebarMove.changes(rows: rows, moving: "tab-a", target: "tab-b", after: false).isEmpty)
    #expect(SidebarMove.changes(rows: rows, moving: "tab-a", target: "tab-a", after: true).isEmpty)
    #expect(SidebarMove.changes(rows: rows, moving: "tab-x", target: "tab-a", after: true).isEmpty)
    #expect(SidebarMove.changes(rows: rows, moving: "tab-a", target: "tab-x", after: true).isEmpty)
}

@Test func movingAmongEqualOrdersAndASplitKeepsEveryOtherPlace() {
    // Equal orders (two devices added a tab at once) are only separated where the move needs room.
    let ties: [SpaceSidebar.Row] = [.tab(web("a", 1)), .tab(web("b", 2)), .tab(web("c", 2)), .tab(web("d", 3))]
    let t = SidebarMove.changes(rows: ties, moving: "tab-d", target: "tab-b", after: true)
    #expect(applied(ties, t) == ["a", "b", "d", "c"])
    #expect(!t.contains { $0.id == "a" })

    // A split is one row: moved, its views go together and keep their order.
    let split = SplitLayout(id: "sp", spaceId: "S", tree: .split(vertical: false, children: [.leaf(tabId: "s1"), .leaf(tabId: "s2")], fractions: [0.5, 0.5]))
    let rows: [SpaceSidebar.Row] = [.split(split, leaves: [web("s2", 2, split: "sp"), web("s1", 1, split: "sp")]), .tab(web("a", 3)), .tab(web("b", 4))]
    let moved = SidebarMove.changes(rows: rows, moving: "split-sp", target: "tab-a", after: true)
    #expect(moved.map(\.id) == ["s1", "s2"])
    #expect(moved.allSatisfy { $0.order > 3 && $0.order < 4 })
    #expect(moved[0].order < moved[1].order)
    // A tab moved past a split leaves the split's records alone.
    #expect(SidebarMove.changes(rows: rows, moving: "tab-b", target: "split-sp", after: false).map(\.id) == ["b"])
}

@Test func exhaustedPrecisionRenumbersRatherThanTying() {
    let low = 1.0, high = low.nextUp
    let rows: [SpaceSidebar.Row] = [.tab(web("a", low)), .tab(web("b", high)), .tab(web("c", 5))]
    let changes = SidebarMove.changes(rows: rows, moving: "tab-c", target: "tab-a", after: true)
    #expect(applied(rows, changes) == ["a", "c", "b"])
}

@Test func groupsFollowTheSidebarsSectionsAndFolders() {
    let folders = [SyncedFolder(id: "F", spaceId: "S", name: "F", order: 2), SyncedFolder(id: "G", spaceId: "S", name: "G", parentId: "F", order: 1)]
    var fav = web("fav", 1)
    fav.pinned = true
    let tabs = [fav, web("p", 1, listPinned: true), web("inF", 2, folder: "F"), web("inG", 1, folder: "G"), web("today", 9)]
    let s = SpaceSidebar.build(tabs: tabs, folders: folders, split: { _ in nil }, leaves: { _ in [] })
    #expect(s.rows(in: .favorites).map(\.id) == ["tab-fav"])
    #expect(s.rows(in: .pinned(folderId: nil)).map(\.id) == ["tab-p", "folder-F"])
    #expect(s.rows(in: .pinned(folderId: "F")).map(\.id) == ["folder-G", "tab-inF"])
    #expect(s.rows(in: .pinned(folderId: "G")).map(\.id) == ["tab-inG"])
    #expect(s.rows(in: .pinned(folderId: "gone")).isEmpty)
    #expect(s.rows(in: .today).map(\.id) == ["tab-today"])
    // A tab moved above a folder of the Pinned section writes only the tab.
    #expect(SidebarMove.changes(rows: s.rows(in: .pinned(folderId: nil)), moving: "folder-F", target: "tab-p", after: false)
        == [.init(isFolder: true, id: "F", order: 0)])
    #expect(SidebarMove.changes(rows: s.rows(in: .pinned(folderId: "F")), moving: "tab-inF", target: "folder-G", after: false)
        == [.init(isFolder: false, id: "inF", order: 0)])
}

@MainActor @Test func reorderingAndPinningWriteTheSyncRecords() async throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-move-\(UUID().uuidString.prefix(6))")
    defer { try? FileManager.default.removeItem(at: home) }
    let rec = { (c: String, id: String, d: JSON) -> JSON in
        ["collection": .string(c), "id": .string(id), "data": d, "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1]
    }
    let host = "move.test"
    MockCloud.routes.withLock {
        $0[host] = [:]
        $0[host]!["GET /v1/sync/pull"] = ["cursor": 3, "more": false, "records": [
            rec("spaces", "S1", ["name": "Melon", "order": 0, "environment": ["kind": "local"]]),
            rec("tabs", "A", ["spaceId": "S1", "url": "https://a.dev", "title": "A", "order": 1, "customTitle": "Mine"]),
            rec("tooltabs", "X", ["spaceId": "S1", "kind": "terminal", "title": "zsh", "order": 2, "sid": "s1"]),
        ]]
        $0[host]!["GET /v1/shares"] = ["shares": [], "grants": [], "purges": []]
    }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockCloud.self]
    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "acc-tok", refreshToken: "ref", expiresAt: Date().addingTimeInterval(3600),
                                  accountId: "acc_1", email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: "test-build-key", version: "ios-0.1"),
                       store: secure, configuration: config)
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store, cacheFile: home.appendingPathComponent("sync-cache.json"))
    store.impl = sync
    await sync.accountChanged()
    await sync.syncNow()
    defer { sync.stop(clear: true) }

    let s = SpaceSidebar.build(tabs: store.tabs(in: "S1"), folders: [], split: { _ in nil }, leaves: { _ in [] })
    store.reorder(spaceId: "S1", SidebarMove.changes(rows: s.rows(in: .today), moving: "tab-X", target: "tab-A", after: false))
    #expect(store.tabs(in: "S1").map(\.id) == ["X", "A"])
    // The tool tab's record keeps everything else it said; the one it passed isn't written.
    #expect(sync.cache.records["tooltabs/X"]?.data?["sid"]?.string == "s1")
    #expect(sync.cache.records["tooltabs/X"]?.data?["order"]?.number == 0)
    #expect(sync.cache.records["tabs/A"]?.hlc == "001-0000-dev_mac")

    let tab = try #require(store.openWebTab(spaceId: "S1", url: "https://phone.dev", title: "Phone", listPinned: true))
    let data = try #require(sync.cache.records["tabs/\(tab.id)"]?.data)
    #expect(data["listPinned"]?.bool == true)
    #expect(data["pinnedURL"]?.string == "https://phone.dev")
    #expect(data["pinned"]?.bool == false)
    #expect(tab.listPinned)
}
