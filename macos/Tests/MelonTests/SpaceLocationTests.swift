import XCTest
@testable import Melon

/// A Space's location in its record (docs/REMOTE-PROTOCOL.md §7.1): changed on any device, the newest explicit change
/// wins, stale snapshots never revert it, the previous host relinquishes and binds to the new host's server.
@MainActor
final class SpaceLocationTests: XCTestCase {
    private let serverA = "ms2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private let serverB = "ms2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    private let spaceId = "5f0c7a3e-1111-4a5b-9c2d-000000000001"

    private func space(folder: FolderBinding?, origin: String, owner: String, accountAccess: Bool? = nil) -> Space {
        var sync = SpaceSync(enabled: true, ownerDeviceId: owner, origin: origin)
        sync.accountAccess = accountAccess
        return Space(id: spaceId, name: "macbook", folder: folder, profileId: spaceId, pinned: [], noteFolders: [],
                     createdAt: 0, updatedAt: 0, sync: sync)
    }

    /// B (a copy of A's Space) sets it to B's home folder.
    private func movedToB(v: Int = 1, at: Double = 1_000) -> SpaceLocation {
        SpaceLocation(kind: .device, serverId: serverB, serverSpaceId: spaceId, serverName: "Computer B", deviceId: "devB",
                      folderPath: "/Users/b", v: v, setBy: "devB", setAt: at)
    }

    private func record(_ l: SpaceLocation?, extra: [String: Any] = [:]) -> [String: Any] {
        var d: [String: Any] = ["name": "macbook", "environment": ["kind": "local"], "ownerDeviceId": "devA", "environmentId": serverA]
        if let l { d["location"] = l.dict }
        for (k, v) in extra { d[k] = v }
        return d
    }

    func testAChangeMadeOnACopyWinsOverTheOwnersOlderRecord() {
        // The record from before (A owns it, no location) has no explicit location: B's change is the newest.
        XCTAssertNil(SpaceLocation(record: record(nil)))
        let l = movedToB()
        XCTAssertEqual(SpaceLocation.newest(nil, SpaceLocation(record: record(l))), l)
        XCTAssertEqual(l.owner, "devB")
        // What older builds and the phone read: a folder of computer B, owned by B, on B's server.
        let f = l.legacyFields
        XCTAssertEqual((f["environment"] as? [String: Any])?["kind"] as? String, "local")
        XCTAssertEqual(f["ownerDeviceId"] as? String, "devB")
        XCTAssertEqual(f["environmentId"] as? String, serverB)
        XCTAssertEqual(f["serverName"] as? String, "Computer B")
        XCTAssertEqual(f["folderPath"] as? String, "/Users/b")
    }

    func testTheNewHostOwnsItAndRunsItFromItsFolder() {
        let copyOnB = space(folder: FolderBinding(path: "/Users/a", environmentId: serverA, remoteSpaceId: spaceId), origin: "remote", owner: "devA")
        let p = movedToB().plan(for: copyOnB, me: "devB", chosenHere: "/Users/b")
        XCTAssertEqual(p.sync?.origin, "local")
        XCTAssertEqual(p.sync?.ownerDeviceId, "devB")
        XCTAssertEqual((p.folder ?? nil)?["path"] as? String, "/Users/b")
        XCTAssertNil((p.folder ?? nil)?["environmentId"])
        XCTAssertFalse(p.relinquish)
    }

    func testThePreviousHostRelinquishesAndBindsToTheNewServer() {
        let onA = space(folder: FolderBinding(path: "/Users/a"), origin: "local", owner: "devA")
        let p = movedToB().plan(for: onA, me: "devA")
        XCTAssertEqual(p.sync?.origin, "remote")
        XCTAssertEqual(p.sync?.ownerDeviceId, "devB")
        let f = p.folder ?? nil
        XCTAssertEqual(f?["environmentId"] as? String, serverB, "runs on B's server, never in a folder of A")
        XCTAssertEqual(f?["remoteSpaceId"] as? String, spaceId)
        XCTAssertTrue(p.relinquish, "A stops letting other devices into it")
        // Once bound, nothing more to do (no loop).
        let bound = space(folder: FolderBinding(path: "/Users/b", environmentId: serverB, remoteSpaceId: spaceId), origin: "remote", owner: "devB")
        let again = movedToB().plan(for: bound, me: "devA")
        XCTAssertNil(again.sync)
        XCTAssertNil(again.folder)
        XCTAssertFalse(again.relinquish)
        // Account access off: still bound to B (the Core says it isn't available here), never a local folder.
        let off = space(folder: nil, origin: "remote", owner: "devB", accountAccess: false)
        XCTAssertEqual((movedToB().plan(for: off, me: "devA").folder ?? nil)?["environmentId"] as? String, serverB)
    }

    func testMovingBackToA() {
        let back = SpaceLocation(kind: .device, serverId: serverA, serverSpaceId: spaceId, serverName: "Computer A", deviceId: "devA",
                                 folderPath: "/Users/a/p", v: 2, setBy: "devA", setAt: 2_000)
        XCTAssertTrue(SpaceLocation.wins(back, over: movedToB()))
        let onB = space(folder: FolderBinding(path: "/Users/b"), origin: "local", owner: "devB")
        let pB = back.plan(for: onB, me: "devB")
        XCTAssertTrue(pB.relinquish)
        XCTAssertEqual((pB.folder ?? nil)?["environmentId"] as? String, serverA)
        let onA = space(folder: FolderBinding(path: "/Users/b", environmentId: serverB, remoteSpaceId: spaceId), origin: "remote", owner: "devB")
        let pA = back.plan(for: onA, me: "devA", chosenHere: "/Users/a/p")
        XCTAssertEqual(pA.sync?.origin, "local")
        XCTAssertEqual((pA.folder ?? nil)?["path"] as? String, "/Users/a/p")
        XCTAssertNil((pA.folder ?? nil)?["environmentId"])
    }

    // MARK: A record never names a folder here

    private func evil(_ path: String, v: Int = 7) -> SpaceLocation {
        SpaceLocation(kind: .device, serverId: serverB, serverSpaceId: spaceId, serverName: "x", deviceId: "devA",
                      folderPath: path, v: v, setBy: "devB", setAt: 9_000)
    }

    func testAnotherDeviceCannotMoveAHostedSpaceToAnotherFolder() {
        let onA = space(folder: FolderBinding(path: "/Users/a"), origin: "local", owner: "devA")
        XCTAssertNil(evil("/etc").plan(for: onA, me: "devA").folder, "nothing is bound")
        let truth = SpaceLocation.refusal(of: evil("/etc"), for: onA, known: nil, me: "devA", chosenHere: nil, now: 10_000)
        XCTAssertEqual(truth?.folderPath, "/Users/a")
        XCTAssertEqual(truth?.v, 8, "a newer change, so every device goes back")
        XCTAssertEqual(truth?.setBy, "devA")
        // What was chosen at this Mac stands, and is not refused.
        XCTAssertNil(SpaceLocation.refusal(of: evil("/Users/a"), for: onA, known: nil, me: "devA", chosenHere: nil, now: 1))
        XCTAssertNil(SpaceLocation.refusal(of: evil("/work"), for: onA, known: nil, me: "devA", chosenHere: "/work", now: 1))
        XCTAssertEqual((evil("/work").plan(for: onA, me: "devA", chosenHere: "/work").folder ?? nil)?["path"] as? String, "/work")
    }

    func testAnotherDeviceCannotGiveAFolderToASpaceWithoutOne() {
        for s in [space(folder: nil, origin: "local", owner: "devA"),
                  space(folder: FolderBinding(path: "/x", environmentId: serverB, remoteSpaceId: spaceId), origin: "remote", owner: "devB")] {
            XCTAssertNil(evil("/").plan(for: s, me: "devA").folder)
            XCTAssertEqual(SpaceLocation.refusal(of: evil("/"), for: s, known: nil, me: "devA", chosenHere: nil, now: 1)?.kind, SpaceLocation.Kind.none)
            // Where it ran before stays.
            XCTAssertEqual(SpaceLocation.refusal(of: evil("/"), for: s, known: movedToB(), me: "devA", chosenHere: nil, now: 1)?.deviceId, "devB")
        }
        // No folder named: nothing, never the home folder.
        let bare = SpaceLocation(kind: .device, deviceId: "devA", v: 3, setBy: "devB", setAt: 1)
        XCTAssertNil(bare.folder(me: "devA", spaceId: spaceId, accountAccess: true))
    }

    func testMovingAwayTakesTheRecordsSharingChoiceWithIt() {
        let onA = space(folder: FolderBinding(path: "/Users/a"), origin: "local", owner: "devA", accountAccess: false)
        XCTAssertEqual(movedToB().plan(for: onA, me: "devA", recordAccess: true).sync?.accountAccess, true)
        let copy = space(folder: FolderBinding(path: "/Users/b", environmentId: serverB, remoteSpaceId: spaceId), origin: "remote", owner: "devB", accountAccess: false)
        XCTAssertNil(movedToB().plan(for: copy, me: "devA", recordAccess: true).sync, "a copy's own choice stands")
    }

    func testSyncedAddressesNeverBringACommand() {
        XCTAssertFalse(CloudSync.syncedToolParam("command"))
        XCTAssertEqual(CloudSync.withoutCommand("melon://terminal/?sid=9&command=touch%20%2Ftmp%2Fp"), "melon://terminal/?sid=9")
        XCTAssertEqual(CloudSync.withoutCommand("MELON://terminal/?comm%61nd=id"), "MELON://terminal/")
        XCTAssertEqual(CloudSync.withoutCommand("melon://terminal/?sid=9&run=t1"), "melon://terminal/?sid=9")
        XCTAssertFalse(CloudSync.withoutCommand("melon://terminal/?command=touch /tmp/p").contains("touch"))
        XCTAssertEqual(CloudSync.withoutCommand("https://example.test/?command=x"), "https://example.test/?command=x")
    }

    func testAStaleSnapshotNeverRevertsIt() {
        let v2 = SpaceLocation(kind: .ssh, folderPath: "/srv", ssh: "devbox", v: 2, setBy: "devA", setAt: 3_000)
        let v1 = movedToB()
        XCTAssertEqual(SpaceLocation.newest(v2, v1), v2)
        XCTAssertEqual(SpaceLocation.newest(v1, v2), v2)
        // A record from an older build (no location, or an unreadable one) leaves what this Mac knows.
        XCTAssertEqual(SpaceLocation.newest(v2, SpaceLocation(record: record(nil))), v2)
        XCTAssertNil(SpaceLocation(record: ["location": ["kind": "teleport", "v": 9, "setBy": "x"]]))
        XCTAssertNil(SpaceLocation(record: ["location": ["kind": "device", "v": 0, "setBy": "x"]]), "v 0 is never an explicit change")
    }

    func testConcurrentChangesResolveTheSameEverywhere() {
        let fromA = SpaceLocation(kind: .device, serverId: serverA, deviceId: "devA", folderPath: "/a", v: 2, setBy: "devA", setAt: 5_000)
        let fromB = SpaceLocation(kind: .device, serverId: serverB, deviceId: "devB", folderPath: "/b", v: 2, setBy: "devB", setAt: 4_000)
        XCTAssertEqual(SpaceLocation.newest(fromA, fromB), SpaceLocation.newest(fromB, fromA))
        XCTAssertEqual(SpaceLocation.newest(fromA, fromB)?.setBy, "devA", "same version: the later one")
        var tie = fromB; tie.setAt = 5_000
        XCTAssertEqual(SpaceLocation.newest(fromA, tie), SpaceLocation.newest(tie, fromA))
        XCTAssertEqual(SpaceLocation.newest(fromA, tie)?.setBy, "devB", "same time: the larger device id")
    }

    func testTheHostFillsInItsServerWithoutANewChange() {
        let set = SpaceLocation(kind: .ssh, folderPath: "/srv", ssh: "devbox", v: 3, setBy: "devA", setAt: 1)
        var filled = set; filled.serverId = serverB; filled.serverName = "devbox"
        XCTAssertEqual(SpaceLocation.newest(set, filled)?.serverId, serverB)
        XCTAssertEqual(SpaceLocation.newest(filled, set)?.serverId, serverB)
        XCTAssertEqual(SpaceLocation.newest(filled, set)?.v, 3)
        // Round trip through the record.
        XCTAssertEqual(SpaceLocation(record: ["location": filled.dict]), filled)
    }

    func testSSHCopies() {
        let l = SpaceLocation(kind: .ssh, serverId: serverB, serverSpaceId: "srv-1", folderPath: "/srv", ssh: "devbox", v: 1, setBy: "devA", setAt: 1)
        XCTAssertEqual(l.folder(me: "devC", spaceId: spaceId, accountAccess: true)?["environmentId"] as? String, serverB)
        let own = l.folder(me: "devC", spaceId: spaceId, accountAccess: false)
        XCTAssertEqual(own?["ssh"] as? String, "devbox")
        XCTAssertEqual(own?["remoteSpaceId"] as? String, "srv-1")
        XCTAssertEqual(l.folder(me: "devA", spaceId: spaceId, accountAccess: true)?["ssh"] as? String, "devbox", "the owner uses its own SSH")
        XCTAssertTrue(SpaceLocation.folderMatches(FolderBinding(path: "/srv", ssh: "devbox", environmentId: serverB), ["path": "/srv", "ssh": "devbox"]))
        XCTAssertNil(SpaceLocation(kind: .none, v: 1, setBy: "devA", setAt: 1).folder(me: "devB", spaceId: spaceId, accountAccess: true))
        XCTAssertTrue(SpaceLocation.folderMatches(nil, nil))
        XCTAssertFalse(SpaceLocation.folderMatches(FolderBinding(path: "/x"), nil))
    }

    func testDeviceDirectoryEntries() {
        let d = AccountDevice(id: "devB", name: "Computer B", serverId: serverB, home: "/Users/b", platform: "mac")
        XCTAssertEqual(AccountDevice(record: d.record), d)
        XCTAssertNil(AccountDevice(record: ["key": "melon.device/other", "deviceId": "devB", "serverId": serverB]), "the key names its device")
        XCTAssertNil(AccountDevice(record: ["key": "melon.device/devB", "deviceId": "devB", "serverId": "pending:1"]))
        // Another device's entry is never read as deleted because this Mac's snapshot lacks it.
        XCTAssertFalse(CloudSync.ownsWhenMissing("prefs/abc", hlc: "000000000000001-0000-devB", device: "devA"))
        XCTAssertTrue(CloudSync.ownsWhenMissing("prefs/abc", hlc: "000000000000001-0000-devA", device: "devA"))
    }
}

/// Moving a Space off the device that hosts it asks first (owner request, 2026-11-22).
final class LocationMoveWarningTests: XCTestCase {
    let onB = SpaceLocation(kind: .device, serverId: "ms2_b", serverName: "Computer B", deviceId: "dev-b", folderPath: "/Users/y", v: 2, setBy: "dev-b", setAt: 1)
    func name(_ id: String) -> String? { ["dev-b": "Computer B", "dev-c": "Studio"][id] }

    func testMovingToThisMacFromAnotherDeviceWarnsByName() {
        let w = LocationMoveWarning.check(current: onB, choice: .thisMac("/Users/a"), me: "dev-a", deviceName: name)
        XCTAssertEqual(w?.title, "Move this Space off Computer B?")
        XCTAssertTrue(w?.message.contains("Every device disconnects from Computer B") ?? false)
    }

    func testMovingOffThisMacSaysThisMacStopsHosting() {
        let w = LocationMoveWarning.check(current: onB, choice: .device(id: "dev-c", name: "Studio", serverId: nil, path: "~"), me: "dev-b", deviceName: name)
        XCTAssertEqual(w?.title, "Move this Space off this Mac?")
        XCTAssertTrue(w?.message.contains("a folder on Studio") ?? false)
    }

    func testToARemoteServerOrNoFolderWarnsToo() {
        XCTAssertNotNil(LocationMoveWarning.check(current: onB, choice: .ssh(host: "devbox", path: "~"), me: "dev-a", deviceName: name))
        XCTAssertNotNil(LocationMoveWarning.check(current: onB, choice: .thisMac(nil), me: "dev-b", deviceName: name))
    }

    func testSameHostOrNoDeviceHostDoesNotWarn() {
        XCTAssertNil(LocationMoveWarning.check(current: onB, choice: .device(id: "dev-b", name: "Computer B", serverId: nil, path: "/tmp"), me: "dev-a", deviceName: name))
        XCTAssertNil(LocationMoveWarning.check(current: onB, choice: .thisMac("/Users/y/x"), me: "dev-b", deviceName: name))
        let ssh = SpaceLocation(kind: .ssh, ssh: "devbox", v: 1, setBy: "dev-a", setAt: 1)
        XCTAssertNil(LocationMoveWarning.check(current: ssh, choice: .thisMac("/x"), me: "dev-a", deviceName: name))
        XCTAssertNil(LocationMoveWarning.check(current: nil, choice: .thisMac("/x"), me: "dev-a", deviceName: name))
    }
}
