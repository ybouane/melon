import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import MelonKit

// A Space whose location someone chose (docs/REMOTE-PROTOCOL.md §7.1 "location"): the phone resolves it from the
// record's location — a folder on another device (that device's own Melon Server), an SSH server, or no folder — over the
// older fields, which an older build may have left pointing at the previous host.

private let serverA = "ms2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
private let serverB = "ms2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

private func movedToB(stale: Bool = false) -> JSON {
    // An older build (computer A, still on the previous release) rewrote the top-level fields as its own.
    [
        "name": "macbook", "order": 0, "access": ["account": true],
        "environment": ["kind": "local"], "ownerDeviceId": stale ? "devA" : "devB",
        "environmentId": .string(stale ? serverA : serverB), "serverName": stale ? "Computer A" : "Computer B",
        "location": ["kind": "device", "serverId": .string(serverB), "serverSpaceId": "S", "serverName": "Computer B",
                     "deviceId": "devB", "folderPath": "/Users/b", "v": 2, "setBy": "devB", "setAt": 1000],
    ]
}

@Test func aSpaceOnAnotherDeviceResolvesToThatDevicesServer() throws {
    for stale in [false, true] {
        let s = try #require(SyncMapper.space(id: "S", data: movedToB(stale: stale), share: nil))
        #expect(s.location == .device)
        #expect(s.serverId == serverB)
        #expect(s.ownerDeviceId == "devB")
        #expect(s.environment == .local && !s.onRemoteServer)
        #expect(s.folderPath == "/Users/b")
        #expect(s.hasServer)
        #expect(SpacePlace.of(s, ownerName: nil, serverName: nil) == .computer("Computer B"))
        #expect(SpacePlace.of(s, ownerName: "Yassine's MacBook", serverName: nil).title == "On Yassine's MacBook")
    }
}

@Test func locationKindsAndTheToolsGate() throws {
    let ssh: JSON = ["name": "S", "location": ["kind": "ssh", "ssh": "devbox", "folderPath": "/srv", "v": 1, "setBy": "devA", "setAt": 1]]
    let s = try #require(SyncMapper.space(id: "S", data: ssh, share: nil))
    #expect(s.location == .ssh && s.onRemoteServer && s.hasServer)
    #expect(s.hostLabel == "devbox")
    let none: JSON = ["name": "S", "environment": ["kind": "local"], "environmentId": .string(serverA),
                      "location": ["kind": "none", "v": 3, "setBy": "devA", "setAt": 1]]
    #expect(SyncMapper.space(id: "S", data: none, share: nil)?.hasServer == false)
    // Records from before: the older fields decide, as they did.
    let legacy: JSON = ["name": "S", "environment": ["kind": "local"], "environmentId": .string(serverA)]
    #expect(SyncMapper.space(id: "S", data: legacy, share: nil)?.hasServer == true)
    #expect(SyncMapper.space(id: "S", data: ["name": "S"], share: nil)?.hasServer == false)
    // A location this build can't read (v 0, unknown kind) is ignored, never guessed.
    #expect(SyncMapper.location(["location": ["kind": "teleport", "v": 1, "setBy": "x"]]) == nil)
    #expect(SyncMapper.location(["location": ["kind": "device", "v": 0, "setBy": "x"]]) == nil)
    // A device folder without its server yet has nothing to connect to.
    let noServer: JSON = ["name": "S", "location": ["kind": "device", "deviceId": "devB", "v": 1, "setBy": "devB", "setAt": 1]]
    #expect(SyncMapper.space(id: "S", data: noServer, share: nil)?.hasServer == false)
}

@MainActor @Test func thePhoneConnectsToTheHostNamedByTheLocation() async throws {
    let host = "location-unit-\(UUID().uuidString.prefix(6).lowercased()).test"
    MockCloud.routes.withLock { $0[host] = ["GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []]] }
    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: "acc",
                                  email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store,
                           cacheFile: FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-loc-\(UUID().uuidString.prefix(6)).json"))
    store.impl = sync
    sync.apply([["collection": "spaces", "id": "S", "hlc": "002-0000-devA", "data": movedToB(stale: true)]], keyring: nil)
    // The stale top-level server (A's) never wins over the location (B's).
    #expect(sync.environmentId(for: "S") == serverB)
    #expect(sync.serverSpaceId(for: "S") == "S")
    #expect(sync.accountAccess(for: "S"))
    #expect(sync.spaceIds(onServer: serverB) == ["S"] && sync.spaceIds(onServer: serverA).isEmpty)
    // The phone never rewrites a chosen location's server.
    sync.fillServer(spaceId: "S", serverId: serverA, serverSpaceId: "x")
    #expect(sync.cache.outbox["spaces/S"] == nil)
    #expect(store.spaces.first?.ownerDeviceId == "devB")
}

// A Space with no folder (owner, 2026-11-23): it belongs to no device. Each computer runs its tools itself, in its own
// home folder, so the phone (no Core of its own) shows no owner, no connection and no tools for it.

/// What an older desktop wrote for a Space with no folder it owned: its own device id and its own Mac's server.
private let olderNoFolder: JSON = [
    "name": "Notes", "order": 0, "environment": ["kind": "none"], "ownerDeviceId": "devA",
    "environmentId": .string(serverA), "serverSpaceId": "S", "serverName": "Computer A", "access": ["account": true],
]

@Test func aSpaceWithNoFolderBelongsToNoDevice() throws {
    let explicit: JSON = ["name": "Notes", "environment": ["kind": "none"], "ownerDeviceId": "devA", "environmentId": .string(serverA),
                          "location": ["kind": "none", "serverId": .string(serverA), "deviceId": "devA", "v": 2, "setBy": "devA", "setAt": 1]]
    for d in [explicit, olderNoFolder, ["name": "Notes"] as JSON] {
        let s = try #require(SyncMapper.space(id: "S", data: d, share: SpaceShare(spaceId: "S", ownerDeviceId: "devA", environmentId: serverA, state: .active, epoch: 1)))
        #expect(s.hasNoFolder)
        #expect(s.ownerDeviceId == nil, "no owner computer")
        #expect(s.serverId == nil && s.serverName == nil, "no server, whatever an older build wrote")
        #expect(!s.hasServer)
        #expect(!s.onRemoteServer)
        // Never "On <Mac>": the drawer and Space Settings say it has no project folder.
        #expect(SpacePlace.of(s, ownerName: "Computer A", serverName: "Computer A") == .noFolder)
        #expect(SpacePlace.of(s, ownerName: "Computer A", serverName: nil).title == "No project folder")
    }
}

@Test func aFolderOrAServerIsNotNoFolder() throws {
    // A folder of its computer, an SSH host (even one an older copy wrote "none" over), a server Space of its own.
    let local: JSON = ["name": "S", "environment": ["kind": "local"], "folderPath": "/Users/a", "environmentId": .string(serverA)]
    let ssh: JSON = ["name": "S", "environment": ["kind": "none"], "ssh": "devbox"]
    let ownServerSpace: JSON = ["name": "S", "environment": ["kind": "none"], "environmentId": .string(serverB), "serverSpaceId": "srv-1"]
    let device: JSON = ["name": "S", "environment": ["kind": "none"],
                        "location": ["kind": "device", "serverId": .string(serverB), "deviceId": "devB", "v": 3, "setBy": "devB", "setAt": 1]]
    for d in [local, ssh, ownServerSpace, device] {
        #expect(!SyncMapper.hasNoFolder(id: "S", d))
        #expect(SyncMapper.space(id: "S", data: d, share: nil)?.hasNoFolder == false)
    }
    // Moved from no folder to another device's folder: the normal device rules again.
    let s = try #require(SyncMapper.space(id: "S", data: device, share: nil))
    #expect(s.hasServer && s.ownerDeviceId == "devB")
}

@Test func theToolsGateAndToolTabsOfASpaceWithNoFolder() throws {
    let records: [String: JSON] = [
        "spaces/S": olderNoFolder,
        // A terminal an older Mac synced: it ran on that Mac, the phone could only show it pointing there.
        "tooltabs/T": ["spaceId": "S", "kind": "terminal", "title": "zsh", "order": 1, "sid": "s1"],
        "tabs/W": ["spaceId": "S", "url": "https://example.com", "title": "Example", "order": 2],
    ]
    let snap = SyncMapper.build(records: records, shares: [:])
    #expect(snap.spaces.first?.hasServer == false)
    #expect(snap.tabs.map(\.id) == ["W"], "web tabs sync, tool tabs stay on the computer that opened them")
}

@MainActor @Test func thePhoneNeverConnectsToAServerForASpaceWithNoFolder() async throws {
    let host = "location-nofolder-\(UUID().uuidString.prefix(6).lowercased()).test"
    MockCloud.routes.withLock { $0[host] = ["GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []]] }
    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: "acc",
                                  email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store,
                           cacheFile: FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-nofolder-\(UUID().uuidString.prefix(6)).json"))
    store.impl = sync
    sync.apply([["collection": "spaces", "id": "S", "hlc": "002-0000-devA", "data": olderNoFolder]], keyring: nil)
    #expect(sync.environmentId(for: "S") == nil, "the older build's own server is not this Space's")
    #expect(sync.spaceIds(onServer: serverA).isEmpty)
    // Nothing writes a server into it, and no tool tab asks an owner computer to open.
    sync.fillServer(spaceId: "S", serverId: serverA, serverSpaceId: "x")
    #expect(sync.cache.outbox["spaces/S"] == nil)
    #expect(store.openToolTab(spaceId: "S", kind: .terminal, sid: "p1", title: "Terminal") == nil)
    #expect(store.spaces.first?.ownerDeviceId == nil)
}
