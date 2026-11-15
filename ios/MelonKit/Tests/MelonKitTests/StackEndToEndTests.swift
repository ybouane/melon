import Foundation
import Testing
@testable import MelonKit

// The whole stack, as the phone sees it: a real melon-cloud, a real desktop Melon (shell + Core) signed in to the same
// account with one synced Space, and this process as the phone. Run with MELON_E2E_STACK=1 plus
//   MELON_CLOUD_URL / MELON_CLOUD_BUILD_KEY / MELON_CLOUD_VERSION   the local cloud and an iOS build key
//   MELON_E2E_EMAIL           the account the desktop is signed in to
//   MELON_E2E_CLOUD_LOG       the cloud's stdout (console mail: the sign-in code is read from it)
//   MELON_E2E_SPACE           the synced Space's name;  MELON_E2E_OTHER_SPACE  a Space that is NOT synced
//   MELON_MOBILE_HOME + MELON_MOCK_KEYCHAIN=1  so nothing touches the real Keychain or Application Support
private let env = ProcessInfo.processInfo.environment
private let enabled = env["MELON_E2E_STACK"] == "1"
/// "connect" (default): the Spaces arrive and access works. "after": run once the desktop removed MELON_E2E_SPACE
/// everywhere and stopped syncing MELON_E2E_KEPT_SPACE with "keep existing copies".
private let phase = env["MELON_E2E_PHASE"] ?? "connect"

@MainActor
@Suite(.enabled(if: enabled), .serialized)
struct StackEndToEndTests {
    static let services = MelonServices()

    private func code(after offset: Int) async throws -> String {
        let log = env["MELON_E2E_CLOUD_LOG"]!
        for _ in 0..<100 {
            try await Task.sleep(for: .milliseconds(100))
            let text = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
            let tail = String(text.utf8.dropFirst(offset)) ?? ""
            if let r = tail.range(of: #"\b\d{6}\b"#, options: .regularExpression) { return String(tail[r]) }
        }
        throw MelonKitError.protocolError("no sign-in code in the cloud log")
    }

    private func signedIn() async throws -> MelonServices {
        let s = Self.services
        if case .signedIn = s.account.state { return s }
        let before = ((try? String(contentsOfFile: env["MELON_E2E_CLOUD_LOG"]!, encoding: .utf8)) ?? "").utf8.count
        try await s.account.startSignIn(email: env["MELON_E2E_EMAIL"]!)
        try await s.account.verify(code: try await code(after: before))
        return s
    }

    private func waitFor<T>(_ what: String, seconds: Double = 30, _ probe: () async throws -> T?) async throws -> T {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let v = try await probe() { return v }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw MelonKitError.protocolError("timed out waiting for \(what)")
    }

    @Test(.enabled(if: phase == "connect")) func syncedSpaceArrivesAndUnsyncedStaysHome() async throws {
        let s = try await signedIn()
        let name = env["MELON_E2E_SPACE"]!
        let space = try await waitFor("the synced Space") { () -> SyncedSpace? in
            await s.spaces.refresh()
            return s.spaces.spaces.first { $0.name == name }
        }
        #expect(space.environment == .local)
        #expect(space.ownerDeviceId != nil)
        if let other = env["MELON_E2E_OTHER_SPACE"] { #expect(!s.spaces.spaces.contains { $0.name == other }) }
        #expect(s.spaces.shares[space.id]?.state == .active)
    }

    @Test(.enabled(if: phase == "connect")) func environmentAccessIsGrantedAndScopedToTheSpace() async throws {
        let s = try await signedIn()
        let name = env["MELON_E2E_SPACE"]!
        await s.spaces.refresh()
        let space = try #require(s.spaces.spaces.first { $0.name == name })
        let session = try await s.environments.session(for: space.id)
        if case .connected(let route) = s.environments.status(for: space.id) { print("connected over", route) }

        // Only the granted Space is visible on the owner's Core.
        let listed = try await session.call("spaces.list", [:]).array ?? []
        // Only the Spaces granted to this phone (this one, and any other synced Space it opened).
        let ids = listed.compactMap { $0["id"]?.string }
        #expect(ids.contains(space.id))
        #expect(Set(ids).isSubset(of: Set(s.spaces.spaces.map(\.id))))
        if let other = env["MELON_E2E_OTHER_SPACE"] {
            #expect(!listed.contains { $0["name"]?.string == other })
        }

        // A shared terminal: the phone's input runs on the computer.
        let term = try await session.terminal(spaceId: space.id, sid: "e2e-phone", cols: 80, rows: 24, resize: true)
        var out = term.scrollback
        let reader = Task { for await chunk in term.output() { out += chunk; if out.contains("melon-e2e-42") { break } } }
        term.send("echo melon-e2e-$((40+2))\r")
        _ = try await waitFor("terminal output", seconds: 15) { out.contains("melon-e2e-42") ? true : nil }
        reader.cancel()
        term.close()

        // Git on the owner's repository.
        let status = try await session.gitStatus(spaceId: space.id)
        #expect(status.branch != nil)

        // Another Space's id is refused, not just hidden.
        await #expect(throws: (any Error).self) {
            _ = try await session.call("fs.tree", ["spaceId": "not-granted-space", "dir": ""])
        }
    }

    @Test(.enabled(if: phase == "connect" && env["MELON_E2E_KEPT_SPACE"] != nil)) func secondSpaceSharesTheSameComputer() async throws {
        let s = try await signedIn()
        let name = env["MELON_E2E_KEPT_SPACE"]!
        let space = try await waitFor("the second synced Space") { () -> SyncedSpace? in
            await s.spaces.refresh()
            return s.spaces.spaces.first { $0.name == name }
        }
        let session = try await s.environments.session(for: space.id)
        let listed = try await session.call("spaces.list", [:]).array ?? []
        #expect(Set(listed.compactMap { $0["name"]?.string }) == [env["MELON_E2E_SPACE"]!, name])
    }

    @Test(.enabled(if: phase == "after")) func removedSpaceIsGoneAndItsAccessRevoked() async throws {
        let s = try await signedIn()
        let removed = env["MELON_E2E_SPACE"]!
        _ = try await waitFor("the removed Space to leave the phone") { () -> Bool? in
            await s.spaces.refresh()
            return s.spaces.spaces.contains { $0.name == removed } ? nil : true
        }
        if let kept = env["MELON_E2E_KEPT_SPACE"] {
            // The kept copy stays, marked, and its access still works (keeping revokes nothing).
            let space = try await waitFor("the kept copy to be marked") { () -> SyncedSpace? in
                await s.spaces.refresh()
                return s.spaces.spaces.first { $0.name == kept && $0.isDetached }
            }
            let session = try await s.environments.session(for: space.id)
            let names = (try await session.call("spaces.list", [:]).array ?? []).compactMap { $0["name"]?.string }
            #expect(names == [kept])                      // the removed Space isn't reachable on its computer any more
        }
    }
}
