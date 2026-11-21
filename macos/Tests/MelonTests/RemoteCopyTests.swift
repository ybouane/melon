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
}
