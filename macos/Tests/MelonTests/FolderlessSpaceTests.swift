import XCTest
@testable import Melon

/// A Space with no folder is device-neutral (owner, 2026-11-23; docs/REMOTE-PROTOCOL.md §7.1): it belongs to no device.
/// A terminal opened in it is local to whichever Mac opens it, on that Mac's own Core in its home folder: no owner, no
/// host, no tunnel, and no Mac binds it to another one's server or writes one into its record.
@MainActor
final class FolderlessSpaceTests: XCTestCase {
    private let serverA = "ms2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private let serverB = "ms2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    private let spaceId = "5f0c7a3e-2222-4a5b-9c2d-000000000002"

    private func space(folder: FolderBinding? = nil, origin: String? = "local", owner: String? = nil, accountAccess: Bool? = nil) -> Space {
        var sync = SpaceSync(enabled: true, ownerDeviceId: owner, origin: origin)
        sync.accountAccess = accountAccess
        return Space(id: spaceId, name: "Notes", folder: folder, profileId: spaceId, pinned: [], noteFolders: [],
                     createdAt: 0, updatedAt: 0, sync: sync)
    }

    private func none(v: Int = 2, by: String = "devA", at: Double = 2_000) -> SpaceLocation {
        SpaceLocation(kind: .none, v: v, setBy: by, setAt: at)
    }

    /// What an older build wrote for a Space with no folder it owned: its own device as owner, its own Mac's server.
    private var olderRecord: [String: Any] {
        ["name": "Notes", "environment": ["kind": "none"], "ownerDeviceId": "devA", "environmentId": serverA,
         "serverSpaceId": spaceId, "serverName": "Computer A", "access": ["account": true]]
    }

    // MARK: Model

    func testNoFolderHasNoOwnerAndWritesNone() {
        let l = none()
        XCTAssertNil(l.owner, "nobody hosts it")
        let f = l.legacyFields
        XCTAssertEqual((f["environment"] as? [String: Any])?["kind"] as? String, "none")
        for k in ["ownerDeviceId", "environmentId", "serverSpaceId", "serverName", "folderPath", "ssh"] {
            XCTAssertNil(f[k], "\(k) is never written for a Space with no folder")
        }
        XCTAssertEqual(Set(l.dict.keys), ["kind", "v", "setBy", "setAt"])
    }

    func testFieldsAnOlderBuildLeftInTheLocationAreIgnored() {
        let rec: [String: Any] = ["location": ["kind": "none", "serverId": serverA, "deviceId": "devA", "serverName": "Computer A",
                                               "folderPath": "/Users/a", "ssh": "devbox", "v": 3, "setBy": "devA", "setAt": 1]]
        let l = SpaceLocation(record: rec)
        XCTAssertEqual(l, SpaceLocation(kind: .none, v: 3, setBy: "devA", setAt: 1))
        XCTAssertNil(l?.folder(me: "devB", spaceId: spaceId, accountAccess: true))
        // The same change seen with fill-ins (from an older host) stays empty.
        var filled = none(); filled.serverId = serverA; filled.serverName = "Computer A"
        XCTAssertNil(SpaceLocation.newest(none(), filled)?.serverId)
    }

    func testEveryMacRunsItAsItsOwn() {
        // B had it as a copy bound to A's server (account access): it runs here now, on B's own Core, nothing bound.
        let copyOnB = space(folder: FolderBinding(path: "~", environmentId: serverA, remoteSpaceId: spaceId), origin: "remote", owner: "devA",
                            accountAccess: true)
        let pB = none().plan(for: copyOnB, me: "devB")
        XCTAssertEqual(pB.sync?.origin, "local")
        XCTAssertNil(pB.sync?.ownerDeviceId)
        XCTAssertNotNil(pB.folder, "unbound")
        XCTAssertNil(pB.folder ?? nil, "no folder, no server")
        XCTAssertFalse(pB.relinquish, "B never hosted it")
        // C, which set it, too: no owner, not even itself.
        let onC = space(origin: "local", owner: "devC")
        let pC = none(by: "devC").plan(for: onC, me: "devC")
        XCTAssertNil(pC.sync?.ownerDeviceId)
        XCTAssertNil(pC.folder)
        // Once applied, nothing more to do on any Mac (no loop), signed in or not.
        for me in ["devA", "devB", nil] as [String?] {
            let p = none().plan(for: space(origin: "local", owner: nil), me: me)
            XCTAssertNil(p.sync); XCTAssertNil(p.folder); XCTAssertFalse(p.relinquish)
        }
    }

    func testOlderRecordsWithNoFolder() {
        XCTAssertTrue(SpaceLocation.recordHasNoFolder(olderRecord, spaceId: spaceId), "A's own server next to it doesn't count")
        XCTAssertTrue(SpaceLocation.recordHasNoFolder(["name": "x"], spaceId: spaceId))
        XCTAssertTrue(SpaceLocation.recordHasNoFolder(["location": none().dict, "environment": ["kind": "local"], "folderPath": "/a"], spaceId: spaceId),
                      "a location speaks over the older fields")
        // A folder, an SSH host, a server Space of its own (an SSH Space an older copy wrote "none" over): not "no folder".
        XCTAssertFalse(SpaceLocation.recordHasNoFolder(["environment": ["kind": "local"], "folderPath": "/a"], spaceId: spaceId))
        XCTAssertFalse(SpaceLocation.recordHasNoFolder(["environment": ["kind": "none"], "ssh": "devbox"], spaceId: spaceId))
        XCTAssertFalse(SpaceLocation.recordHasNoFolder(["environment": ["kind": "none"], "environmentId": serverB, "serverSpaceId": "srv-1"], spaceId: spaceId))
        XCTAssertFalse(SpaceLocation.recordHasNoFolder(["environmentId": serverB], spaceId: spaceId), "linked to a server, kind lost")
        XCTAssertFalse(SpaceLocation.recordHasNoFolder(["location": SpaceLocation(kind: .device, serverId: serverB, deviceId: "devB",
                                                                                  v: 1, setBy: "devB", setAt: 1).dict], spaceId: spaceId))
    }

    func testWhichSpacesHaveNoFolder() {
        // A copy follows its record; this Mac's own Space with nothing bound has none; one with a folder or a server has one.
        XCTAssertTrue(SpaceLocation.hasNoFolder(space(origin: "remote", owner: "devA"), location: nil, record: olderRecord, me: "devB"))
        XCTAssertTrue(SpaceLocation.hasNoFolder(space(origin: "local", owner: "devA"), location: nil, record: olderRecord, me: "devA"))
        XCTAssertTrue(SpaceLocation.hasNoFolder(space(origin: "local", owner: nil), location: nil, record: nil, me: "devB"))
        XCTAssertFalse(SpaceLocation.hasNoFolder(space(folder: FolderBinding(path: "/a")), location: nil, record: nil, me: "devA"))
        XCTAssertFalse(SpaceLocation.hasNoFolder(space(folder: FolderBinding(path: "/srv", ssh: "devbox")), location: nil, record: nil, me: "devA"))
        // B took it as its own; an older build on A then gave it a folder there: it's A's again, and B a copy.
        let olderWithFolder: [String: Any] = ["environment": ["kind": "local"], "folderPath": "/Users/a", "ownerDeviceId": "devA", "environmentId": serverA]
        XCTAssertFalse(SpaceLocation.hasNoFolder(space(origin: "local", owner: nil), location: nil, record: olderWithFolder, me: "devB"))
        // An explicit location decides over everything else.
        XCTAssertTrue(SpaceLocation.hasNoFolder(space(folder: FolderBinding(path: "/a")), location: none(), record: olderWithFolder, me: "devA"))
    }

    func testDeviceNeutralSync() {
        let n = SpaceLocation.deviceNeutral(SpaceSync(enabled: true, ownerDeviceId: "devA", origin: "remote"))
        XCTAssertEqual(n?.origin, "local")
        XCTAssertNil(n?.ownerDeviceId)
        XCTAssertEqual(n?.enabled, true)
        XCTAssertNil(SpaceLocation.deviceNeutral(SpaceSync(enabled: true, origin: "local")), "already so")
        var keeps = SpaceSync(enabled: true, ownerDeviceId: "devA", origin: "remote"); keeps.accountAccess = false
        XCTAssertEqual(SpaceLocation.deviceNeutral(keeps)?.accountAccess, false, "only the ownership changes")
    }

    // MARK: Tool tabs

    func testToolTabsStayOnTheMacThatOpenedThem() {
        let browser = BrowserModel()
        let web = UUID(), term = UUID()
        browser.insertSyncedTab(id: web, url: "https://example.com/", title: "Example", spaceId: spaceId, pinned: false, folderId: nil)
        browser.insertSyncedToolTab(id: term, kind: "terminal", params: ["sid": "a-1"], title: "zsh", spaceId: spaceId, folderId: nil,
                                    listPinned: false, customTitle: nil)
        // A Space with a folder: its tool tabs sync (the phone opens the same shell on its host).
        let hosted = CloudSync.browserRecords(browser, space: spaceId, toolsSync: true, splitsSync: true, agreed: { _ in nil })
        XCTAssertNotNil(hosted["tooltabs/\(term.uuidString)"])
        // No folder: A's terminal is A's own. Never written, so no other device shows a terminal pointing at A.
        let local = CloudSync.browserRecords(browser, space: spaceId, toolsSync: true, splitsSync: true, toolTabsLocal: true, agreed: { _ in nil })
        XCTAssertNil(local["tooltabs/\(term.uuidString)"])
        XCTAssertNotNil(local["tabs/\(web.uuidString)"], "web tabs sync as always")
        // A terminal the phone (or an older build) asks "the owner" to open never opens on any Mac.
        let rec: [String: Any] = ["spaceId": spaceId, "kind": "terminal", "title": "Terminal", "sid": "p-1", "openOnOwner": true]
        for (s, me) in [(space(origin: "local", owner: nil), "devA"), (space(origin: "local", owner: "devA"), "devA"),
                        (space(origin: "remote", owner: "devA"), "devB")] {
            let owns = CloudSync.opensToolTabs(of: s, location: nil, record: olderRecord, me: me)
            XCTAssertFalse(owns)
            XCTAssertFalse(CloudSync.opensToolTab(rec, ownsSpace: { _ in owns }))
        }
        XCTAssertFalse(CloudSync.opensToolTabs(of: space(origin: "local", owner: "devA"), location: none(), record: nil, me: "devA"))
        // A Space hosted here still opens them.
        let hostedHere = space(folder: FolderBinding(path: "/Users/a"), origin: "local", owner: "devA")
        XCTAssertTrue(CloudSync.opensToolTabs(of: hostedHere, location: nil, record: ["environment": ["kind": "local"], "folderPath": "/Users/a"], me: "devA"))
    }

    // MARK: Transitions

    func testMovedFromAFolderToNoFolder() {
        // A hosted it: it relinquishes (its server stops letting others in) and keeps it as its own, with no folder.
        let onA = space(folder: FolderBinding(path: "/Users/a"), origin: "local", owner: "devA", accountAccess: true)
        let pA = none(by: "devB").plan(for: onA, me: "devA")
        XCTAssertTrue(pA.relinquish)
        XCTAssertNil(pA.folder ?? nil)
        XCTAssertEqual(pA.sync?.origin, "local")
        XCTAssertNil(pA.sync?.ownerDeviceId)
        // B was connected to A's server: it stops connecting there.
        let onB = space(folder: FolderBinding(path: "/Users/a", environmentId: serverA, remoteSpaceId: spaceId), origin: "remote", owner: "devA")
        let pB = none(by: "devB").plan(for: onB, me: "devB")
        XCTAssertNotNil(pB.folder)
        XCTAssertNil(pB.folder ?? nil)
        XCTAssertFalse(pB.relinquish)
        // No move warning for leaving no folder, and none needed to choose it from no folder.
        XCTAssertNil(LocationMoveWarning.check(current: none(), choice: .thisMac("/x"), me: "devA", deviceName: { _ in nil }))
    }

    func testMovedFromNoFolderToAFolder() {
        let toA = SpaceLocation(kind: .device, serverId: serverA, serverSpaceId: spaceId, serverName: "Computer A", deviceId: "devA",
                                folderPath: "/Users/a/p", v: 3, setBy: "devA", setAt: 3_000)
        XCTAssertTrue(SpaceLocation.wins(toA, over: none()))
        let neutral = space(origin: "local", owner: nil)
        // A hosts it again; B connects to A's server, as for any device's folder.
        let pA = toA.plan(for: neutral, me: "devA")
        XCTAssertEqual(pA.sync?.ownerDeviceId, "devA")
        XCTAssertEqual((pA.folder ?? nil)?["path"] as? String, "/Users/a/p")
        let pB = toA.plan(for: neutral, me: "devB")
        XCTAssertEqual(pB.sync?.origin, "remote")
        XCTAssertEqual(pB.sync?.ownerDeviceId, "devA")
        XCTAssertEqual((pB.folder ?? nil)?["environmentId"] as? String, serverA)
        XCTAssertFalse(SpaceLocation.hasNoFolder(neutral, location: toA, record: nil, me: "devB"))
        // An SSH server: its setter owns it.
        let ssh = SpaceLocation(kind: .ssh, folderPath: "/srv", ssh: "devbox", v: 3, setBy: "devB", setAt: 3_000)
        XCTAssertEqual(ssh.plan(for: neutral, me: "devB").sync?.ownerDeviceId, "devB")
        XCTAssertEqual((ssh.plan(for: neutral, me: "devB").folder ?? nil)?["ssh"] as? String, "devbox")
    }
}
