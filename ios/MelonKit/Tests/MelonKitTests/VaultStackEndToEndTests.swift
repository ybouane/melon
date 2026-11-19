import Foundation
import Testing
@testable import MelonKit

// Encrypted sync against a real melon-cloud, as the phone sees it. Another process plays a Mac that created the vault,
// pushed sealed records and approves key requests (it writes `state.json` and `mail.log` to MELON_E2E_VAULT_DIR). Run
// with MELON_E2E_VAULT=1 MELON_E2E_VAULT_DIR=<dir>. The phone signs in, asks for the key, gets approved, opens the
// Mac's records and pushes a sealed tab; it writes `DONE` (and its codes) so the Mac side can inspect the database.
private let env = ProcessInfo.processInfo.environment

@MainActor
@Suite(.enabled(if: env["MELON_E2E_VAULT"] == "1"), .serialized)
struct VaultStackEndToEndTests {
    @Test func phoneIsApprovedOpensSealedRecordsAndPushesSealed() async throws {
        let dir = URL(fileURLWithPath: env["MELON_E2E_VAULT_DIR"]!)
        func file(_ n: String) -> String? { try? String(contentsOf: dir.appendingPathComponent(n), encoding: .utf8) }
        func wait<T>(_ what: String, seconds: Double = 60, _ probe: () async -> T?) async throws -> T {
            let end = Date().addingTimeInterval(seconds)
            while Date() < end {
                if let v = await probe() { return v }
                try await Task.sleep(for: .milliseconds(300))
            }
            throw MelonKitError.protocolError("timed out waiting for \(what)")
        }
        let state = try await wait("the cloud") { file("state.json").flatMap { try? JSON.parse($0) } }
        let email = state["email"]!.string!
        let secure = SecureStore(.memory)
        let api = CloudAPI(config: CloudConfig(baseURL: URL(string: state["base"]!.string!)!, buildKey: state["buildKey"]!.string!,
                                               version: "ios-0.1"), store: secure)
        let device = DeviceIdentity.ephemeral()
        let account = MelonAccount()
        let auth = AccountService(api: api, device: device, account: account, stored: nil)
        func codes() -> [String] {
            let m = file("mail.log") ?? ""
            return m.matches(of: /\b\d{6}\b/).map { String(m[$0.range]) }
        }
        let codesBefore = codes().count
        try await auth.startSignIn(email: email, account: account)
        let code = try await wait("the sign-in code") { () -> String? in
            let c = codes()
            return c.count > codesBefore ? c.last : nil
        }
        try await auth.verify(code: code, account: account)

        let home = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-vault-e2e-\(UUID().uuidString.prefix(6))")
        defer { try? FileManager.default.removeItem(at: home) }
        let store = SyncedSpacesStore(), facade = SyncVault()
        let sync = SyncService(api: api, store: store, cacheFile: home.appendingPathComponent("sync-cache.json"))
        let vault = VaultService(api: api, device: device, secure: secure, facade: facade)
        vault.sync = sync; sync.vault = vault; store.impl = sync; facade.impl = vault
        await sync.accountChanged()
        await sync.syncNow()

        // Locked: waiting for the Mac, showing this phone's codes, nothing applied.
        guard case .waitingForApproval(let words, _, false) = facade.state else { Issue.record("expected waiting, got \(facade.state)"); return }
        #expect(store.status == .locked && store.tabs.isEmpty)
        try words.write(to: dir.appendingPathComponent("phone-words.txt"), atomically: true, encoding: .utf8)

        // The Mac approves (live `vault-envelope`, or the poll).
        _ = try await wait("approval") { () -> Bool? in
            if facade.state != .ready { await vault.evaluate() }
            return facade.state == .ready ? true : nil
        }
        #expect(file("mac-saw-words.txt") == words)                     // both screens show the same codes
        _ = try await wait("the Mac's sealed tab") { () -> Bool? in
            await sync.syncNow()
            return store.tabs.contains { $0.id == "T1" } ? true : nil
        }
        #expect(store.spaces.first { $0.id == "S1" }?.name == "Vault Space")
        #expect(store.tabs.first { $0.id == "T1" }.map { $0.title } == "Secret Tab")
        #expect(sync.environmentId(for: "S1") == "ms2_e2e")
        #expect(facade.passwords.map(\.site) == ["github.com"])
        #expect(facade.passwords.first.flatMap { facade.password(for: $0.id) } == "pw-e2e-s3cret")

        let tab = try #require(store.openWebTab(spaceId: "S1", url: "https://phone-tab.example/from-phone", title: "From Phone"))
        await sync.syncNow()
        #expect(sync.cache.outbox["tabs/\(tab.id)"] == nil)               // accepted (sealed: the cloud refuses plaintext)
        // A new recovery key rotates to epoch 2, sealed only to verified holders (the cloud lists a rogue one too).
        facade.prepareNewRecoveryKey()
        try await facade.commitNewRecoveryKey()
        #expect(vault.keyring?.epoch == 2)
        try "done".write(to: dir.appendingPathComponent("DONE"), atomically: true, encoding: .utf8)
        sync.stop(clear: true)
    }
}
