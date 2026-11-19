import CryptoKit
import Foundation
import MelonVault

/// Test-only control of the vault in an isolated test instance (`MELON_TEST_VAULT_CTL=<file>`), so an end-to-end run
/// needs no clicks: the recovery key is taken as saved, key requests are approved, and commands appended to the control
/// file run once each (`newtab <url>`, `signout <deviceId>`, `reopen`, `sync`). A status file (`MELON_TEST_VAULT_STATUS`)
/// reports the vault and what this Mac has (passwords only as a hash). Inert unless the variable is set.
@MainActor
enum VaultTestHook {
    /// Never in an official build (its build key is in Info.plist): there, nothing can approve a key request but a click.
    static var enabled: Bool {
        ProcessInfo.processInfo.environment["MELON_TEST_VAULT_CTL"] != nil
            && Bundle.main.object(forInfoDictionaryKey: "MelonCloudBuildKey") == nil
    }
    private static var done = 0
    private static var timer: Timer?
    private static var passwords: [[String: String]] = []

    static func start() {
        guard enabled, timer == nil else { return }
        NSLog("[Melon] vault test hook on")
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in Task { @MainActor in tick() } }
    }

    private static func tick() {
        let env = ProcessInfo.processInfo.environment
        if let ctl = env["MELON_TEST_VAULT_CTL"], let text = try? String(contentsOfFile: ctl, encoding: .utf8) {
            let lines = text.split(separator: "\n").map(String.init)
            while done < lines.count {
                run(lines[done])
                done += 1
            }
        }
        guard let out = env["MELON_TEST_VAULT_STATUS"] else { return }
        let v = CloudVault.shared, b = SyncExtras.shared.browser, m = SyncExtras.shared.model
        EngineBridge.shared.engine?.exportPasswords?(forProfileId: "default") { list in
            let rows = list.map { d in
                ["origin": d["origin"] as? String ?? "", "username": d["username"] as? String ?? "",
                 "passwordSha256": B64U.encode(Data(SHA256.hash(data: Data((d["password"] as? String ?? "").utf8))))]
            }
            DispatchQueue.main.async { passwords = rows }
        }
        let status: [String: Any] = [
            "phase": "\(v.phase)", "epoch": v.keyring?.epoch ?? 0, "sync": "\(CloudSync.shared.status)",
            "spaces": (m?.spaces ?? []).map { ["id": $0.id, "name": $0.name] },
            "tabs": (b?.tabs ?? []).filter { $0.kind == .web }.map { ["url": $0.url, "spaceId": $0.spaceId ?? ""] },
            "history": (b?.history?.items ?? []).prefix(200).map(\.url),
            "passwords": passwords,
        ]
        if let d = try? JSONSerialization.data(withJSONObject: status, options: [.prettyPrinted, .sortedKeys]) {
            try? d.write(to: URL(fileURLWithPath: out), options: .atomic)
        }
    }

    private static func run(_ line: String) {
        NSLog("%@", "[Melon] vault test hook: \(line)")
        let parts = line.split(separator: " ", maxSplits: 1).map(String.init)
        switch parts.first {
        case "newtab": if parts.count == 2 { _ = SyncExtras.shared.browser?.newTab(url: URL(string: parts[1])) }
        case "signout": if parts.count == 2 { CloudAccount.shared.signOutDevice(parts[1]) }
        case "reopen": CloudVault.shared.testReopenEnvelope()
        case "sync": CloudSync.shared.syncSoon()
        default: break
        }
    }
}
