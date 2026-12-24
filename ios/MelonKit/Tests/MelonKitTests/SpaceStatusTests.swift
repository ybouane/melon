import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import struct MelonVault.Keyring
import enum MelonVault.Vault
import Testing
@testable import MelonKit

// What the drawer says about a synced Space: where it runs (its server, never an address, or its owner computer) and
// its status before and between connections (account access is not "not shared", and share changes don't clobber it).

@Test func placeNamesNeverShowAnAddress() {
    #expect(SpacePlace.displayName("10.0.0.5") == nil)
    #expect(SpacePlace.displayName("ybouane@192.168.1.20") == nil)
    #expect(SpacePlace.displayName("192.168.1.20:2222") == nil)
    #expect(SpacePlace.displayName("fe80::1%en0") == nil)
    #expect(SpacePlace.displayName("[2001:db8::1]:22") == nil)
    #expect(SpacePlace.displayName("  ") == nil)
    #expect(SpacePlace.displayName(nil) == nil)
    #expect(SpacePlace.displayName("ybouane@devbox") == "devbox")
    #expect(SpacePlace.displayName("devbox:2222") == "devbox")
    #expect(SpacePlace.displayName("build-1.example.com") == "build-1.example.com")
    #expect(SpacePlace.displayName("Yassine's MacBook Air (2)") == "Yassine's MacBook Air (2)")
}

@Test func aRemoteSpaceRunsOnItsServerNotOnTheMacThatSetItUp() {
    let remote = SyncedSpace(id: "S1", name: "Old S1", ownerDeviceId: "dev_mac", environment: .ssh, availableOnAllDevices: true,
                             serverId: "ms2_srv", onRemoteServer: true, hostLabel: "devbox")
    let mac = "Yassine's MacBook Air (2)"
    #expect(SpacePlace.of(remote, ownerName: mac, serverName: "sideprojects") == .server("sideprojects"))
    #expect(SpacePlace.of(remote, ownerName: mac, serverName: "sideprojects").title == "On sideprojects")
    #expect(SpacePlace.of(remote, ownerName: mac, serverName: nil).title == "On devbox")              // the SSH host's name
    #expect(SpacePlace.of(remote, ownerName: mac, serverName: "203.0.113.7").title == "On devbox")    // an address is no name
    var unnamed = remote
    unnamed.hostLabel = nil
    #expect(SpacePlace.of(unnamed, ownerName: mac, serverName: nil).title == "On a remote server")
    #expect(SpacePlace.of(unnamed, ownerName: mac, serverName: nil).subject == "the server")

    let local = SyncedSpace(id: "L", name: "Melon", ownerDeviceId: "dev_mac", environment: .local, serverId: "ms2_mac")
    #expect(SpacePlace.of(local, ownerName: mac, serverName: "Yassines-MacBook-Air.local").title == "On \(mac)")
    #expect(SpacePlace.of(local, ownerName: nil, serverName: nil).title == "On your computer")
}

@Test func theRecordSaysWhetherASpaceIsOnARemoteServer() throws {
    let ssh = try #require(SyncMapper.space(id: "a", data: ["name": "A", "environment": ["kind": "ssh"], "ssh": "me@10.1.2.3",
                                                          "environmentId": "ms2_a", "serverSpaceId": "r-a"], share: nil))
    #expect(ssh.onRemoteServer && ssh.serverId == "ms2_a" && ssh.hostLabel == nil && ssh.environment == .ssh)
    // A Melon Server environment's Space has a folder kind; its own id on the server gives it away.
    let env = try #require(SyncMapper.space(id: "b", data: ["name": "B", "environment": ["kind": "local"], "environmentId": "ms2_b",
                                                          "serverSpaceId": "r-b"], share: nil))
    #expect(env.onRemoteServer && env.environment == .local)
    let local = try #require(SyncMapper.space(id: "c", data: ["name": "C", "environment": ["kind": "local"], "environmentId": "ms2_mac",
                                                            "serverSpaceId": "c"], share: nil))
    #expect(!local.onRemoteServer)
    // No share doc, but the record names the server: reachable through account access, so it keeps its environment.
    #expect(local.environment == .local)
    let legacy = try #require(SyncMapper.space(id: "d", data: ["name": "D", "environment": ["kind": "local"]], share: nil))
    #expect(legacy.environment == .none && legacy.serverId == nil)
}

@MainActor @Test func accountAccessSpacesAreNotConnectedNotUnsharedAndKeepTheirLinkStatus() async throws {
    let accountId = "acc-status"
    let keyring = Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey())
    let secure = SecureStore(.memory)
    let tokens = CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: accountId,
                             email: "a@b.c", deviceId: "dev_phone")
    secure.setCodable(tokens, for: "cloud-session")
    secure.set(keyring.canonicalData, for: VaultService.keyringAccount(accountId))
    let host = "space-status-\(UUID().uuidString.prefix(6).lowercased()).test"
    MockCloud.routes.withLock { $0[host] = ["GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []]] }
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let device = DeviceIdentity.ephemeral()
    let vault = VaultService(api: api, device: device, secure: secure, facade: SyncVault())
    vault.accountChanged(tokens)
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store,
                           cacheFile: FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-status-\(UUID().uuidString.prefix(6)).json"))
    sync.apply([["collection": "spaces", "id": "remote", "hlc": "001-0000-dev_mac",
                 "data": ["name": "Old S1", "environment": ["kind": "ssh"], "environmentId": "ms2_srv", "serverSpaceId": "r-1"]],
                ["collection": "spaces", "id": "local", "hlc": "001-0000-dev_mac",
                 "data": ["name": "Melon", "environment": ["kind": "local"], "environmentId": "ms2_mac", "serverSpaceId": "local",
                          "access": ["account": false]]]],
               keyring: nil)
    defer { sync.stop(clear: true) }
    let hub = EnvironmentHub()
    let svc = EnvironmentService(device: device, secure: secure, hub: hub)
    svc.sync = sync
    svc.vault = vault
    hub.impl = svc

    // Before the first connect: the account Space can be opened, the other one can't (no account access, no share).
    #expect(hub.status(for: "remote") == .notConnected)
    #expect(hub.status(for: "local") == .notShared)

    // Share changes never clobber an account Space's link status; a share-only Space without a share loses its own.
    hub.statuses["remote"] = .connected(route: .tunnel)
    hub.statuses["local"] = .connected(route: .direct)
    svc.sharesChanged()
    #expect(hub.status(for: "remote") == .connected(route: .tunnel))
    #expect(hub.status(for: "local") == .notShared)

    // A stale "not shared" (set before access was on) reads as what the Space is now.
    hub.statuses["remote"] = .notShared
    #expect(hub.status(for: "remote") == .notConnected)

    // Without the keyring the phone can't prove it belongs to the account: back to shares and grants.
    svc.vault = nil
    hub.statuses["remote"] = nil
    #expect(hub.status(for: "remote") == .notShared)
    withExtendedLifetime(vault) {}
}

@MainActor @Test func aServerPairedByItsCodeKeepsItsSpacesStatusThroughShareChanges() {
    let secure = SecureStore(.memory)
    var record = ServerRecord(serverId: "ms2_own", edPub: nil, name: "box", spaceIds: ["mine"])
    record.origin = .paired
    secure.setCodable([record], for: EnvironmentService.recordsAccount)
    let sync = SyncService(api: CloudAPI(config: CloudConfig(baseURL: URL(string: "https://paired.test")!, buildKey: nil, version: "ios-0.1"), store: secure),
                           store: SyncedSpacesStore(),
                           cacheFile: FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-status-\(UUID().uuidString.prefix(6)).json"))
    sync.apply([["collection": "spaces", "id": "mine", "hlc": "001-0000-dev_mac",
                 "data": ["name": "Mine", "environment": ["kind": "local"], "environmentId": "ms2_own", "serverSpaceId": "mine",
                          "access": ["account": false]]]],
               keyring: nil)
    defer { sync.stop(clear: true) }
    let hub = EnvironmentHub()
    let svc = EnvironmentService(device: DeviceIdentity.ephemeral(), secure: secure, hub: hub)
    svc.sync = sync
    hub.impl = svc

    // No share and no grant exist for it, and none is needed.
    hub.statuses["mine"] = .connected(route: .direct)
    svc.sharesChanged()
    #expect(hub.status(for: "mine") == .connected(route: .direct))
}

/// A lease as a Melon Server publishes it to Melon Cloud: `{urls, name}` sealed with its lease key (signature not needed
/// here: names are read from the box, which the cloud can't open or forge).
private func sealedLease(_ keyring: Keyring, serverId: String, name: String?) throws -> JSON {
    let key = try #require(Vault.leaseKey(keyring, serverId: serverId))
    let urls: JSON = [["kind": "tunnel", "url": "wss://a.trycloudflare.com"]]
    let content: JSON = name.map { n -> JSON in ["urls": urls, "name": .string(n)] } ?? urls
    let box = try Vault.sealLeaseUrls(key: key, serverId: serverId, generation: 2, urls: content.vaultValue)
    return ["v": 1, "serverId": .string(serverId), "generation": 2, "issuedAt": 1, "expiresAt": 2, "box": JSON(box.jsonValue), "sig": "x"]
}

@MainActor @Test func serverNamesComeFromTheSealedLeasesNeverTheCloudsPlaintext() throws {
    let accountId = "acc-names"
    let keyring = Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey())
    let secure = SecureStore(.memory)
    let tokens = CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: accountId,
                             email: "a@b.c", deviceId: "dev_phone")
    secure.setCodable(tokens, for: "cloud-session")
    secure.set(keyring.canonicalData, for: VaultService.keyringAccount(accountId))
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://names.test")!, buildKey: nil, version: "ios-0.1"), store: secure)
    let vault = VaultService(api: api, device: DeviceIdentity.ephemeral(), secure: secure, facade: SyncVault())
    vault.accountChanged(tokens)
    let hub = EnvironmentHub()
    let svc = EnvironmentService(device: DeviceIdentity.ephemeral(), secure: secure, hub: hub)
    hub.impl = svc
    let list: [JSON] = [
        // The name sealed in the lease is read; a `name` an older Melon Cloud still lists in the clear is ignored.
        ["serverId": "ms2_srv", "name": "cloud-says-so", "lease": try sealedLease(keyring, serverId: "ms2_srv", name: "sideprojects")],
        ["serverId": "ms2_ip", "lease": try sealedLease(keyring, serverId: "ms2_ip", name: "198.51.100.4")],   // an address: never shown
        ["serverId": "ms2_old", "lease": try sealedLease(keyring, serverId: "ms2_old", name: nil)],         // an older server: no name
        ["serverId": "ms2_plain", "name": "plaintext-only"],                                                   // no lease: nothing
        ["serverId": "ms2_other", "lease": try sealedLease(Keyring.new(accountId: "x", recoveryKey: Vault.newRecoveryKey()), serverId: "ms2_other", name: "not-ours")],
    ]
    // Without the keyring nothing is named.
    svc.applyServerList(list)
    #expect(hub.serverNames.isEmpty)
    svc.vault = vault
    svc.applyServerList(list)
    #expect(hub.serverNames == ["ms2_srv": "sideprojects"])
    let space = SyncedSpace(id: "S1", name: "Old S1", environment: .ssh, serverId: "ms2_srv", onRemoteServer: true)
    #expect(hub.place(of: space, ownerName: "Yassine's MacBook").title == "On sideprojects")
    var other = space
    other.serverId = "ms2_ip"
    #expect(hub.place(of: other, ownerName: "Yassine's MacBook").title == "On a remote server")
    withExtendedLifetime(vault) {}
}
