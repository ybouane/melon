import XCTest
@testable import Melon

/// A copy of another device's Space on an SSH server must arrive as a remote Space (its server and remote path), not as a
/// plain local Space: the path is on the server, so it never exists on this Mac.
@MainActor
final class RemoteCopyTests: XCTestCase {
    func testSSHSpaceRecordKeepsItsServerAndPath() {
        let d: [String: Any] = ["name": "Old S1", "environment": ["kind": "ssh"], "ssh": "s-1.example-OLD", "folderPath": "/var/www"]
        let b = CloudSync.sshBinding(record: d)
        XCTAssertEqual(b?.ssh, "s-1.example-OLD")
        XCTAssertEqual(b?.path, "/var/www")
    }

    func testLocalOrIncompleteRecordsAreNotSSH() {
        XCTAssertNil(CloudSync.sshBinding(record: ["environment": ["kind": "local"], "folderPath": "/Users/x/p"]))
        XCTAssertNil(CloudSync.sshBinding(record: ["environment": ["kind": "ssh"]]))
        XCTAssertEqual(CloudSync.sshBinding(record: ["environment": ["kind": "ssh"], "ssh": "h"])?.path, "~")
    }

    func testAccountBindingWinsWhenAvailable() {
        let d: [String: Any] = ["environment": ["kind": "ssh"], "ssh": "h", "folderPath": "/srv",
                                "access": ["account": true], "environmentId": "ms2_abc", "serverSpaceId": "srv-space"]
        let b = CloudSync.accountBinding("sp1", record: d)
        XCTAssertEqual(b?["environmentId"] as? String, "ms2_abc")
        XCTAssertEqual(b?["remoteSpaceId"] as? String, "srv-space")
    }

    // MARK: A Space's server, in its record (the one source of truth)

    private let sid = "ms2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private let other = "ms2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    func testTheOwnerWritesTheServerLinkAtCreationAndAMoveUpdatesIt() {
        let created = CloudSync.serverFields(owned: true, known: sid, knownSpace: "srv-1", knownName: "webyze-old", prior: nil)
        XCTAssertEqual(created.env, sid)
        XCTAssertEqual(created.space, "srv-1")
        XCTAssertEqual(created.name, "webyze-old")
        let moved = CloudSync.serverFields(owned: true, known: other, knownSpace: "srv-9", knownName: "devbox",
                                           prior: ["environmentId": sid, "serverSpaceId": "srv-1", "serverName": "webyze-old"])
        XCTAssertEqual(moved.env, other)
        XCTAssertEqual(moved.space, "srv-9")
        XCTAssertEqual(moved.name, "devbox")
        // Not connected yet this run: the link stays as it is (never dropped).
        let kept = CloudSync.serverFields(owned: true, known: nil, knownSpace: nil, prior: ["environmentId": sid, "serverSpaceId": "srv-1", "serverName": "webyze-old"])
        XCTAssertEqual(kept.env, sid)
        XCTAssertEqual(kept.space, "srv-1")
        XCTAssertEqual(kept.name, "webyze-old")
    }

    func testEveryDeviceKeepsTheLinkOnSync() {
        let f = CloudSync.serverFields(owned: false, known: nil, knownSpace: nil, prior: ["environmentId": sid, "serverSpaceId": "srv-1", "serverName": "webyze-old"])
        XCTAssertEqual(f.env, sid)
        XCTAssertEqual(f.space, "srv-1")
        XCTAssertEqual(f.name, "webyze-old")
        XCTAssertNil(f.conflict)
    }

    func testACopyThatReachedTheServerFillsWhatTheRecordLacks() {
        // A record an older build damaged: no server. This Mac reached the Space's host over its own SSH login.
        let prior: [String: Any] = ["environment": ["kind": "ssh"], "ssh": "s-1.example-OLD", "folderPath": "/home/w/www"]
        let f = CloudSync.serverFields(owned: false, known: sid, knownSpace: "srv-1", knownName: "webyze-old", prior: prior)
        XCTAssertEqual(f.env, sid)
        XCTAssertEqual(f.space, "srv-1")
        XCTAssertEqual(f.name, "webyze-old")
        XCTAssertNil(f.conflict)
        // Only what's missing, and only next to the same server.
        let partial = CloudSync.serverFields(owned: false, known: sid, knownSpace: "srv-1", knownName: "n", prior: ["environmentId": sid])
        XCTAssertEqual(partial.space, "srv-1")
        XCTAssertEqual(partial.name, "n")
        XCTAssertNil(CloudSync.serverFields(owned: false, known: other, knownSpace: "srv-9", knownName: "x", prior: ["environmentId": sid]).space)
        // A provisional (never connected) environment id is never written.
        XCTAssertNil(CloudSync.serverFields(owned: false, known: "pending:1", knownSpace: "x", prior: nil).env)
    }

    func testADifferentServerIsFlaggedNotWritten() {
        let f = CloudSync.serverFields(owned: false, known: other, knownSpace: "srv-9", knownName: "devbox",
                                       prior: ["environmentId": sid, "serverSpaceId": "srv-1", "serverName": "webyze-old"])
        XCTAssertEqual(f.env, sid)
        XCTAssertEqual(f.space, "srv-1")
        XCTAssertEqual(f.name, "webyze-old")
        XCTAssertEqual(f.conflict, other)
    }

    func testACopyOnAnSSHServerKeepsItsOwnServerSpace() {
        // Two Spaces can share one folder of one server: a copy is bound to its own Space there, not to the folder.
        let d: [String: Any] = ["environment": ["kind": "ssh"], "ssh": "h", "folderPath": "/srv", "serverSpaceId": "srv-2"]
        let f = CloudSync.sshFolder(record: d)
        XCTAssertEqual(f?["ssh"] as? String, "h")
        XCTAssertEqual(f?["path"] as? String, "/srv")
        XCTAssertEqual(f?["remoteSpaceId"] as? String, "srv-2")
        XCTAssertNil(CloudSync.sshFolder(record: ["environment": ["kind": "ssh"], "ssh": "h"])?["remoteSpaceId"])
    }
}
