import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import struct MelonVault.Keyring
import enum MelonVault.Vault
import Testing
@testable import MelonKit

// "Available on all my devices" (docs/ACCOUNT-ACCESS.md) on the phone, without a server: the record field and its
// defaults, the phone's write, the Space id the server knows, and which account proofs a connection offers.
// The handshake proof is checked against the Node reference in SecureSessionInteropTests, the whole flow against a real
// Core in AccountAccessEndToEndTests.

@Test func accountAccessDefaultsToOnForSSHSpacesAndFollowsTheRecord() {
    #expect(SyncMapper.accountAccess(["environment": ["kind": "ssh"]]))
    #expect(!SyncMapper.accountAccess(["environment": ["kind": "local"]]))
    #expect(!SyncMapper.accountAccess(["name": "No environment"]))
    #expect(!SyncMapper.accountAccess(["environment": ["kind": "ssh"], "access": ["account": false]]))
    #expect(SyncMapper.accountAccess(["environment": ["kind": "local"], "access": ["account": true]]))
    let share = SpaceShare(spaceId: "S", ownerDeviceId: "dev_mac", environmentId: "ms2_x", state: .active, epoch: 1)
    #expect(SyncMapper.space(id: "S", data: ["name": "S", "environment": ["kind": "ssh"]], share: share)?.availableOnAllDevices == true)
}

@Test func syncedSpaceFromAnOlderBuildStillDecodes() throws {
    let old = #"{"id":"S","name":"S","order":0,"environment":"ssh"}"#
    let s = try JSONDecoder().decode(SyncedSpace.self, from: Data(old.utf8))
    #expect(!s.availableOnAllDevices)
}

@Test func serverRecordKeepsAccountAdmission() throws {
    var r = ServerRecord(serverId: "ms2_x", edPub: nil, name: "n")
    r.accountAdmitted = true
    let back = ServerRecord.decodeAll(try JSONEncoder().encode([r]))
    #expect(back.first?.accountAdmitted == true)
}

@MainActor @Test func switchingAccountAccessWritesTheRecordAndTellsTheEnvironment() async throws {
    let host = "account-unit-\(UUID().uuidString.prefix(6).lowercased()).test"
    let rec = { (id: String, d: JSON) -> JSON in
        ["collection": "spaces", "id": .string(id), "data": d, "hlc": "001-0000-dev_mac", "deviceId": "dev_mac", "seq": 1]
    }
    let records: [JSON] = [
        rec("ssh", ["name": "Devbox", "order": 0, "environment": ["kind": "ssh"], "environmentId": "ms2_srv", "serverSpaceId": "remote-1"]),
        rec("local", ["name": "Melon", "order": 1, "environment": ["kind": "local"], "environmentId": "ms2_mac"]),
    ]
    MockCloud.routes.withLock {
        $0[host] = ["GET /v1/sync/pull": ["records": .array(records), "cursor": 1, "more": false],
                    "GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []],
                    "GET /v1/account": ["account": ["id": "acc"], "devices": []]]
    }
    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: "acc",
                                  email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let store = SyncedSpacesStore()
    let cache = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-acct-unit-\(UUID().uuidString.prefix(6)).json")
    let sync = SyncService(api: api, store: store, cacheFile: cache)
    store.impl = sync
    await sync.accountChanged()
    sync.apply(records, keyring: nil)
    defer { sync.stop(clear: true) }

    #expect(sync.accountAccess(for: "ssh") && !sync.accountAccess(for: "local"))
    #expect(sync.serverSpaceId(for: "ssh") == "remote-1" && sync.serverSpaceId(for: "local") == "local")
    #expect(sync.spaceIds(onServer: "ms2_srv") == ["ssh"])
    #expect(store.spaces.first { $0.id == "ssh" }?.availableOnAllDevices == true)

    var told: [(String, Bool)] = []
    sync.onAccountAccessChanged = { told.append(($0, $1)) }
    store.setAvailableOnAllDevices(spaceId: "ssh", false)
    #expect(!sync.accountAccess(for: "ssh"))
    #expect(store.spaces.first { $0.id == "ssh" }?.availableOnAllDevices == false)
    let written = try #require(sync.cache.outbox["spaces/ssh"]?.data)
    #expect(written["access"]?["account"]?.bool == false)
    #expect(written["serverSpaceId"]?.string == "remote-1" && written["name"]?.string == "Devbox")   // the rest is kept
    store.setAvailableOnAllDevices(spaceId: "ssh", false)                                          // no change: no write
    store.setAvailableOnAllDevices(spaceId: "local", true)
    #expect(told.map(\.0) == ["ssh", "local"] && told.map(\.1) == [false, true])
}

@MainActor @Test func connectionsOfferAccountProofsOnlyForServersWithAnAccountSpace() async throws {
    let accountId = "acc-proofs"
    let keyring = Keyring.new(accountId: accountId, recoveryKey: Vault.newRecoveryKey()).rotated()
    let secure = SecureStore(.memory)
    let tokens = CloudTokens(accessToken: "t", refreshToken: "r", expiresAt: Date().addingTimeInterval(3600), accountId: accountId,
                             email: "a@b.c", deviceId: "dev_phone")
    secure.setCodable(tokens, for: "cloud-session")
    secure.set(keyring.canonicalData, for: VaultService.keyringAccount(accountId))
    let host = "account-proofs-\(UUID().uuidString.prefix(6).lowercased()).test"
    MockCloud.routes.withLock { $0[host] = ["GET /v1/shares": ["shares": [], "grants": [], "purges": [], "pending": []]] }
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://\(host)")!, buildKey: nil, version: "ios-0.1"), store: secure,
                       configuration: conf)
    let device = DeviceIdentity.ephemeral()
    let vault = VaultService(api: api, device: device, secure: secure, facade: SyncVault())
    vault.accountChanged(tokens)
    let sync = SyncService(api: api, store: SyncedSpacesStore(),
                           cacheFile: FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-proofs-\(UUID().uuidString.prefix(6)).json"))
    sync.apply([["collection": "spaces", "id": "on", "hlc": "001-0000-dev_mac",
                 "data": ["name": "On", "environment": ["kind": "ssh"], "environmentId": "ms2_on"]],
                ["collection": "spaces", "id": "off", "hlc": "001-0000-dev_mac",
                 "data": ["name": "Off", "environment": ["kind": "ssh"], "environmentId": "ms2_off", "access": ["account": false]]]],
               keyring: nil)
    let hub = EnvironmentHub()
    let svc = EnvironmentService(device: device, secure: secure, hub: hub)
    svc.sync = sync
    svc.vault = vault

    let proofs = svc.accountProofs(serverId: "ms2_on")
    #expect(proofs.map(\.epoch) == [2, 1])                                    // newest epoch first, then the previous one
    let want = try #require(Vault.accountAccessKey(keyring, serverId: "ms2_on", epoch: 2))
    #expect(proofs.first?.key.publicKey.rawRepresentation == want.publicKey.rawRepresentation)
    #expect(svc.accountProofs(serverId: "ms2_off").isEmpty)
    #expect(svc.accountProofs(serverId: "ms2_unknown").isEmpty)
    svc.vault = nil
    #expect(svc.accountProofs(serverId: "ms2_on").isEmpty)                    // no keyring: nothing to prove
    withExtendedLifetime(vault) {}
}
