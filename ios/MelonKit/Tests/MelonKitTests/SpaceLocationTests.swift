import Foundation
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
