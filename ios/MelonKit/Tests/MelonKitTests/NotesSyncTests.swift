import Foundation
import MelonVault
import Testing
@testable import MelonKit

// Notes v2 on the phone (docs/NOTES.md §1, §2, §7.1): the tree rules, applying pulled records, and pushing sealed ones.

private func node(_ id: String, _ space: String = "S1", parent: String? = nil, kind: NoteNode.Kind = .note, order: Double = 0,
                  title: String? = nil) -> NoteNode {
    NoteNode(id: id, spaceId: space, parentId: parent, kind: kind, title: title ?? id, icon: nil, order: order, createdAt: 1, updatedAt: 1)
}

@Test func notesTreeShowsOrphansAndLoopsAtTheRootAndSortsByOrderThenId() {
    let nodes = [
        node("f1", kind: .folder, order: 2),
        node("a", parent: "f1", order: 1),
        node("b", parent: "f1", order: 1),          // same order: by id
        node("c", parent: "f1", order: 0.5),
        node("orphan", parent: "gone", order: 1),   // missing parent → root
        node("underNote", parent: "a", order: 0),   // a note isn't a folder → root
        node("otherSpace", parent: "fx", order: 3), // its parent is in another Space → root
        node("fx", "S2", kind: .folder),
        node("l1", parent: "l2", kind: .folder, order: 9),    // l1 → l2 → l1: cut at l1 (first in id order)
        node("l2", parent: "l1", kind: .folder, order: 8),
        // "a0" (smaller than every member) leads into the loop m2 → m3 → m2: the loop is cut at m2, its smallest id.
        node("a0", parent: "m3", order: 0),
        node("m2", parent: "m3", kind: .folder, order: 10),
        node("m3", parent: "m2", kind: .folder, order: 11),
    ]
    let tree = NotesTree.build(nodes, spaceId: "S1")
    #expect(tree.map(\.id) == ["underNote", "orphan", "f1", "otherSpace", "l1", "m2"])
    #expect(tree.first { $0.id == "m2" }?.children?.first?.id == "m3")
    #expect(tree.first { $0.id == "m2" }?.children?.first?.children?.map(\.id) == ["a0"])
    #expect(tree.first { $0.id == "f1" }?.children?.map(\.id) == ["c", "a", "b"])
    #expect(tree.first { $0.id == "l1" }?.children?.map(\.id) == ["l2"])
    #expect(tree.first { $0.id == "orphan" }?.children == nil)
    #expect(NotesTree.order(at: 1, among: [node("x", order: 1), node("y", order: 2)]) == 1.5)
    #expect(NotesTree.order(at: 0, among: [node("x", order: 1)]) == 0)
    #expect(NotesTree.order(at: 1, among: [node("x", order: 1)]) == 2)
    let id = NotesIds.node()
    #expect(id.hasPrefix("n_") && id.count == 24 && id.dropFirst(2).allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) })
    #expect(NotesIds.validIcon("📝") == "📝" && NotesIds.validIcon("👩🏽‍💻") == "👩🏽‍💻")
    #expect(NotesIds.validIcon("ab") == nil && NotesIds.validIcon("1") == nil && NotesIds.validIcon("") == nil)
}

/// A keyring, a temp store and a NotesSync against the scripted cloud on `host`.
@MainActor private struct Rig {
    let keyring: Keyring
    let nk: Data
    let store: NotesStore
    let sync: NotesSync
    let home: URL
    let host: String

    init(host: String, synced: Set<String> = ["S1"]) {
        self.host = host
        keyring = Keyring.new(accountId: "acc_1", recoveryKey: Vault.newRecoveryKey())
        nk = keyring.notesKeyData(epoch: keyring.epoch)!
        home = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-notes-\(UUID().uuidString.prefix(6))")
        store = NotesStore(folder: home)
        store.syncedSpaces = { synced }
        let secure = SecureStore(.memory)
        secure.setCodable(CloudTokens(accessToken: "tok", refreshToken: "ref", expiresAt: Date().addingTimeInterval(3600),
                                      accountId: "acc_1", email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
        let conf = URLSessionConfiguration.ephemeral
        conf.protocolClasses = [MockCloud.self]
        let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"),
                           store: secure, configuration: conf)
        let k = keyring
        sync = NotesSync(api: api, store: store, keyring: { k })
        sync.pushDelay = .seconds(3600)      // tests push by hand
        MockCloud.routes.withLock { $0[host] = [:] }
    }

    func seal(_ col: String, _ id: String, _ data: JSON, epoch: Int? = nil, key: Data? = nil) -> JSON {
        JSON(try! Vault.sealNotesRecord(key: key ?? nk, epoch: epoch ?? keyring.epoch, collection: col, id: id, data: data.vaultValue).jsonValue)
    }

    func rec(_ col: String, _ id: String, _ data: JSON?, _ hlc: String, seq: Int = 1) -> JSON {
        ["collection": .string(col), "id": .string(id), "data": data.map { seal(col, id, $0) } ?? .null, "hlc": .string(hlc),
         "deviceId": "dev_mac", "seq": .number(Double(seq))]
    }

    func pullAnswer(_ records: [JSON], cursor: Int = 10) -> JSON {
        ["records": .array(records), "cursor": .number(Double(cursor)), "more": false, "collections": ["notes", "noteops"]]
    }

    func queuePull(_ answers: JSON...) { MockCloud.queued.withLock { $0[host, default: [:]]["GET /v1/sync/pull"] = answers } }

    var pushedOps: [JSON] {
        MockCloud.seen.withLock { $0 }.filter { $0.host == host && $0.path == "/v1/sync/push" }.flatMap { $0.body?["ops"]?.array ?? [] }
    }

    /// A pushed op's data opened with the notes key (nil for a tombstone).
    func open(_ op: JSON) -> JSON? {
        guard let d = op["data"], d != .null else { return nil }
        return Vault.openNotesRecord(keys: [keyring.epoch: nk], collection: op["collection"]!.string!, id: op["id"]!.string!,
                                     record: d.vaultValue).map(JSON.init)
    }

    func cleanup() { try? FileManager.default.removeItem(at: home) }
}

private func nodeData(_ id: String, title: String, parent: String? = nil, kind: String = "note", order: Double = 1) -> JSON {
    ["id": .string(id), "spaceId": "S1", "parentId": parent.map(JSON.string) ?? .null, "kind": .string(kind), "title": .string(title),
     "icon": .null, "order": .number(order), "createdAt": 1, "updatedAt": 1]
}

private func b64(_ s: String) -> String { Data(s.utf8).base64EncodedString() }

@MainActor @Test func notesPullOpensAppliesLastWriterWinsTombstonesAndBuffersSnapshots() async throws {
    let rig = Rig(host: "notes-pull.test")
    defer { rig.cleanup() }
    let n1 = "n_aaaaaaaaaaaaaaaaaaaaaa", n2 = "n_bbbbbbbbbbbbbbbbbbbbbb"
    let otherKey = Data(repeating: 7, count: 32)
    rig.queuePull(rig.pullAnswer([
        rig.rec("notes", n1, nodeData(n1, title: "Plan"), "001700000000000-0000-dev_mac"),
        rig.rec("notes", n2, nodeData(n2, title: "Old"), "001700000000000-0000-dev_mac"),
        rig.rec("noteops", "u_1", ["noteId": .string(n1), "spaceId": "S1", "kind": "update", "y": .string(b64("one"))], "001700000000001-0000-dev_mac"),
        // Part 0 of 2: buffered, not handed to the editor until part 1 arrives.
        rig.rec("noteops", "s_g_x_0", ["noteId": .string(n1), "spaceId": "S1", "kind": "snapshot", "gen": "g_x", "part": 0, "parts": 2,
                                       "y": .string(b64("snap-"))], "001700000000002-0000-dev_mac"),
        // Sealed with a key the phone doesn't have: skipped.
        ["collection": "notes", "id": "n_cccccccccccccccccccccc", "hlc": "001700000000003-0000-dev_mac",
         "data": rig.seal("notes", "n_cccccccccccccccccccccc", nodeData("n_cccccccccccccccccccccc", title: "Nope"), key: otherKey)],
        // Another collection: ignored (the main sync's business).
        ["collection": "tabs", "id": "T1", "hlc": "001700000000003-0000-dev_mac", "data": ["url": "https://x"]],
    ], cursor: 5))
    await rig.sync.accountChanged()
    let pull = try #require(MockCloud.seen.withLock { $0 }.first { $0.host == rig.host && $0.path == "/v1/sync/pull" })
    #expect(pull.query?.contains("include=notes,noteops") == true && pull.query?.contains("cursor=0") == true)
    #expect(Set(rig.store.nodes.keys) == [n1, n2])
    #expect(rig.store.tree(spaceId: "S1").map(\.id) == [n1, n2])         // same order: by id
    #expect(rig.store.editorState(noteId: n1).updates == [b64("one")])
    #expect(rig.store.editorState(noteId: n1).opIds == ["u_1"])
    #expect(rig.store.state.cursor == 5)
    if case .upToDate = rig.store.status {} else { Issue.record("status \(rig.store.status)") }

    // An open editor hears of pulled updates; the snapshot generation arrives as one update once complete.
    let stream = rig.store.remoteUpdates(noteId: n1)
    rig.queuePull(rig.pullAnswer([
        rig.rec("noteops", "s_g_x_1", ["noteId": .string(n1), "spaceId": "S1", "kind": "snapshot", "gen": "g_x", "part": 1, "parts": 2,
                                       "y": .string(b64("state"))], "001700000000004-0000-dev_mac"),
        rig.rec("notes", n1, nodeData(n1, title: "Plan v2"), "001700000000005-0000-dev_mac"),     // newer: wins
        rig.rec("notes", n2, nodeData(n2, title: "Stale"), "001600000000000-0000-dev_mac"),       // older: ignored
    ], cursor: 8))
    await rig.sync.syncNow()
    var it = stream.makeAsyncIterator()
    let got = await it.next()
    #expect(got?.updates == [b64("snap-state")])
    #expect(got?.opIds == ["s_g_x_0", "s_g_x_1"])
    #expect(rig.store.editorState(noteId: n1).updates == [b64("one"), b64("snap-state")])
    #expect(rig.store.node(id: n1)?.title == "Plan v2" && rig.store.node(id: n2)?.title == "Old")
    #expect(rig.store.opStats(noteId: n1).count == 3)

    // Tombstones: a node goes, an op ("merged elsewhere") is dropped from the stored pieces.
    rig.queuePull(rig.pullAnswer([
        rig.rec("notes", n2, nil, "001700000000006-0000-dev_mac"),
        rig.rec("noteops", "u_1", nil, "001700000000006-0001-dev_mac"),
    ], cursor: 9))
    await rig.sync.syncNow()
    #expect(rig.store.node(id: n2) == nil)
    #expect(rig.store.editorState(noteId: n1).updates == [b64("snap-state")])

    // Restart: everything was kept in the container.
    rig.store.flush()
    let again = NotesStore(folder: rig.home)
    #expect(again.node(id: n1)?.title == "Plan v2" && again.editorState(noteId: n1).updates == [b64("snap-state")])
    #expect(again.state.cursor == 9)

    // `reset`: pull from 0, and what the cloud no longer has (and isn't queued here) is gone.
    rig.queuePull(["reset": true], rig.pullAnswer([
        rig.rec("notes", n1, nodeData(n1, title: "Plan v2"), "001700000000005-0000-dev_mac"),
    ], cursor: 3))
    await rig.sync.syncNow()
    #expect(rig.store.state.cursor == 3)
    #expect(Set(rig.store.nodes.keys) == [n1])
    #expect(rig.store.editorState(noteId: n1).updates.isEmpty)       // its ops weren't in the full pull
}

@MainActor @Test func notesPushSealsWithTheNotesKeyAndQueuesTreeEdits() async throws {
    let rig = Rig(host: "notes-push.test")
    defer { rig.cleanup() }
    MockCloud.routes.withLock { $0[rig.host]!["GET /v1/sync/pull"] = rig.pullAnswer([], cursor: 1) }
    await rig.sync.accountChanged()

    let folder = rig.store.createFolder(spaceId: "S1", parentId: nil, title: "Specs")
    let note = rig.store.createNote(spaceId: "S1", parentId: folder.id, title: "Notes v2", icon: "📝")
    let second = rig.store.createNote(spaceId: "S1", parentId: folder.id)
    _ = rig.store.createNote(spaceId: "S9", parentId: nil, title: "Not synced here")      // a Space this phone doesn't sync
    let opIds = rig.store.appendLocalUpdate(noteId: note.id, update: b64("hello"))
    #expect(opIds.count == 1 && opIds[0].hasPrefix("u_") && opIds[0].count == 24)
    #expect(second.order > note.order && note.parentId == folder.id && note.icon == "📝")
    await rig.sync.syncNow()

    var ops = rig.pushedOps
    #expect(ops.count == 4)
    #expect(!ops.contains { rig.open($0)?["spaceId"]?.string == "S9" })
    #expect(rig.store.state.outbox.count == 1)          // S9's note waits
    let pushedNote = try #require(ops.first { $0["id"]?.string == note.id })
    #expect(pushedNote["data"]?["v"] == 2 && pushedNote["data"]?["e"]?.int == rig.keyring.epoch)
    #expect(pushedNote["data"]?["title"] == nil)          // sealed, not plain
    #expect(rig.open(pushedNote)?["title"]?.string == "Notes v2")
    #expect(rig.open(pushedNote)?["parentId"]?.string == folder.id)
    // Not the records key: the main sync can't open it.
    #expect(Vault.openRecord(rig.keyring, collection: "notes", id: note.id, record: pushedNote["data"]!.vaultValue) == nil)
    let pushedOp = try #require(ops.first { $0["collection"]?.string == "noteops" })
    #expect(rig.open(pushedOp) == ["noteId": .string(note.id), "spaceId": "S1", "kind": "update", "y": .string(b64("hello"))])
    let hlcs = ops.compactMap { $0["hlc"]?.string }
    #expect(hlcs.allSatisfy { $0.hasSuffix("-dev_phone") && $0.count == 15 + 1 + 4 + 1 + 9 })

    // Rename, icon, move, then delete the folder: its notes and their ops go too, one tombstone each.
    rig.store.rename(id: second.id, title: "Ideas")
    rig.store.setIcon(id: second.id, icon: "💡")
    rig.store.move(id: second.id, parentId: nil)
    rig.store.move(id: folder.id, parentId: note.id)       // into a note: refused
    #expect(rig.store.node(id: folder.id)?.parentId == nil)
    await rig.sync.syncNow()
    let moved = try #require(rig.pushedOps.last { $0["id"]?.string == second.id })
    #expect(rig.open(moved)?["title"]?.string == "Ideas" && rig.open(moved)?["icon"]?.string == "💡" && rig.open(moved)?["parentId"] == .null)
    let before = rig.pushedOps.count
    rig.store.delete(id: folder.id)
    await rig.sync.syncNow()
    ops = Array(rig.pushedOps.dropFirst(before))
    #expect(Set(ops.compactMap { $0["id"]?.string }) == [folder.id, note.id, opIds[0]])
    #expect(ops.allSatisfy { $0["data"] == .null })
    #expect(rig.store.node(id: note.id) == nil && rig.store.node(id: second.id) != nil)

    // An update too big for one record goes as a snapshot generation of its own, parts ≤ 36,000 base64 chars.
    let big = Data((0..<70_000).map { UInt8($0 % 251) })
    let parts = rig.store.appendLocalUpdate(noteId: second.id, update: big.base64EncodedString())
    #expect(parts.count == 3 && parts.allSatisfy { $0.hasPrefix("s_g_") })
    await rig.sync.syncNow()
    let partOps = rig.pushedOps.filter { parts.contains($0["id"]?.string ?? "") }.compactMap(rig.open)
    #expect(partOps.count == 3 && partOps.allSatisfy { ($0["y"]?.string?.count ?? .max) <= 36_000 && $0["parts"]?.int == 3 })
    let joined = partOps.sorted { $0["part"]!.int! < $1["part"]!.int! }.reduce(Data()) { $0 + Data(base64Encoded: $1["y"]!.string!)! }
    #expect(joined == big)
    #expect(rig.store.editorState(noteId: second.id).updates == [big.base64EncodedString()])

    // A refused write takes the cloud's current record.
    rig.store.rename(id: second.id, title: "Mine")
    MockCloud.queued.withLock {
        $0[rig.host, default: [:]]["POST /v1/sync/push"] = [["results": [["collection": "notes", "id": .string(second.id), "accepted": false,
            "current": rig.rec("notes", second.id, nodeData(second.id, title: "Theirs"), "009900000000000-0000-dev_mac")]], "cursor": 12]]
    }
    await rig.sync.syncNow()
    #expect(rig.store.node(id: second.id)?.title == "Theirs")
    #expect(rig.store.state.outbox["notes/\(second.id)"] == nil)
}

@MainActor @Test func notesCompactionTombstonesTheCoveredOpsOnlyAfterEveryPartIsAccepted() async throws {
    let rig = Rig(host: "notes-compact.test")
    defer { rig.cleanup() }
    MockCloud.routes.withLock { $0[rig.host]!["GET /v1/sync/pull"] = rig.pullAnswer([], cursor: 1) }
    await rig.sync.accountChanged()
    let note = rig.store.createNote(spaceId: "S1", parentId: nil, title: "Long")
    var given: Set<String> = []
    for i in 0..<41 { given.formUnion(rig.store.appendLocalUpdate(noteId: note.id, update: b64("op \(i)"))) }
    #expect(rig.store.needsCompaction(noteId: note.id))
    await rig.sync.syncNow()
    // One more op arrives after the editor encoded its state: it isn't covered, it stays.
    let late = rig.store.appendLocalUpdate(noteId: note.id, update: b64("late"))
    let state = Data((0..<40_000).map { UInt8($0 % 13) }).base64EncodedString()

    // The first push of the snapshot fails for one part: nothing is tombstoned yet.
    let snap = rig.store.compact(noteId: note.id, state: state, covering: given)
    #expect(snap.count == 2 && !rig.store.needsCompaction(noteId: note.id))
    MockCloud.queued.withLock {
        $0[rig.host, default: [:]]["POST /v1/sync/push"] = [["results": [
            ["collection": "noteops", "id": .string(snap[0]), "accepted": true, "seq": 20],
            ["collection": "noteops", "id": .string(late[0]), "accepted": true, "seq": 21],
        ], "cursor": 21], ["results": [], "cursor": 21], ["results": [], "cursor": 21]]     // the other part: no answer
    }
    await rig.sync.syncNow()
    let first = rig.pushedOps.filter { $0["data"] == .null }
    #expect(first.isEmpty)
    // Then the other part is accepted: exactly the covered ops are tombstoned.
    await rig.sync.syncNow()
    let tombs = Set(rig.pushedOps.filter { $0["data"] == .null }.compactMap { $0["id"]?.string })
    #expect(tombs == given)
    let left = rig.store.editorState(noteId: note.id)
    #expect(left.opIds == Set(snap + late))
    #expect(rig.store.opStats(noteId: note.id).count == 3)
}

@Test func aNotesWebsiteSurvivesTheRoundTrip() throws {
    var n = node("n1")
    #expect(n.json["url"] == nil)
    n.url = "https://example.com/pull/7"
    n.title = "Renamed on the phone"
    let back = try #require(NoteNode(id: "n1", json: n.json))
    #expect(back == n)
}
