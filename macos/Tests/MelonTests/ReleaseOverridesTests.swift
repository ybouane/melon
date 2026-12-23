import XCTest
@testable import Melon

final class ReleaseOverridesTests: XCTestCase {
    func testOnlyReleaseBuildsAreLocked() {
        XCTAssertFalse(ReleaseOverrides.isLocked([:])) // a self-build
        XCTAssertFalse(ReleaseOverrides.isLocked(["MelonCloudBuildKey": ""]))
        XCTAssertTrue(ReleaseOverrides.isLocked(["MelonCloudBuildKey": "k"]))
        XCTAssertTrue(ReleaseOverrides.isLocked(["MelonReleasePublicKey": "k"]))
        XCTAssertFalse(ReleaseOverrides.isLocked(["MelonReleasePublicKey": "k", "MelonTestOverrides": true]))
    }

    func testScrubDropsOverridesAndKeepsTheRest() {
        let given = ["MELON_RELEASE_PUBKEY": "x", "NODE_OPTIONS": "--require /tmp/x.js", "MELON_HOME": "/tmp/h", "PATH": "/bin"]
        var env = given
        ReleaseOverrides.scrub(&env, locked: true)
        XCTAssertEqual(env, ["MELON_HOME": "/tmp/h", "PATH": "/bin"])
        env = given
        ReleaseOverrides.scrub(&env, locked: false)
        XCTAssertEqual(env, given)
    }
}

/// The helper that swaps a staged update in once Melon has quit.
final class UpdateInstallScriptTests: XCTestCase {
    private let fm = FileManager.default

    private func run(app: URL, new: URL, requirement: String) throws -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        // No such process: it doesn't wait. Never relaunches.
        p.arguments = ["-c", Updater.installScript, "melon-update", "999999", app.path, new.path, "0", requirement]
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()
        return p.terminationStatus
    }

    private func staged() throws -> (root: URL, app: URL, new: URL) {
        let root = fm.temporaryDirectory.appendingPathComponent("melon-swap-\(UUID().uuidString)")
        let stage = root.appendingPathComponent(".Melon-update-x")
        try fm.createDirectory(at: stage, withIntermediateDirectories: true)
        let app = root.appendingPathComponent("installed")
        try Data("old".utf8).write(to: app)
        let new = stage.appendingPathComponent("new")
        try fm.copyItem(atPath: "/usr/bin/true", toPath: new.path) // signed by Apple
        return (root, app, new)
    }

    func testInstallsWhatStillPassesTheRequirement() throws {
        let t = try staged()
        defer { try? fm.removeItem(at: t.root) }
        XCTAssertEqual(try run(app: t.app, new: t.new, requirement: "identifier \"com.apple.true\" and anchor apple"), 0)
        XCTAssertEqual(try Data(contentsOf: t.app), try Data(contentsOf: URL(fileURLWithPath: "/usr/bin/true")))
    }

    func testKeepsTheRunningVersionWhenTheStagedOneNoLongerPasses() throws {
        let t = try staged()
        defer { try? fm.removeItem(at: t.root) }
        XCTAssertEqual(try run(app: t.app, new: t.new, requirement: "identifier \"surf.melon.browser\""), 1)
        XCTAssertEqual(try String(contentsOf: t.app, encoding: .utf8), "old")
        XCTAssertFalse(fm.fileExists(atPath: t.new.path))
    }
}
