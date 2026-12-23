import CryptoKit
import MelonVault
import XCTest
@testable import Melon

/// What the Mac refuses to take, or to say, on the word of a sign-in or of the service alone.
final class SyncHardeningTests: XCTestCase {
    func testScrubTakesOutAddressesHostsAndVolumes() {
        XCTAssertEqual(
            Diagnostics.scrub("melon://editor/?p=a ssh root@10.0.0.7 then bob@build-box to 192.168.1.20:22 and fe80::1ff:fe23:4567 at nas.local, api.example.com /Volumes/My Disk/proj"),
            "<url> ssh <email> then <email> to <ip>:22 and <ip> at <host>, <host> /Volumes/<volume>/proj")
        let kept = "Melon 1.0.19 Chromium 159.0.7390.54 at 12:34:56 on 127.0.0.1 in base::debug::Stack() index.ts Melon.app @melon/rpc-protocol pkg@1.2.3"
        XCTAssertEqual(Diagnostics.scrub(kept), kept)
    }

    func testOnlyWebAddressesComeFromAnotherDevice() {
        for ok in ["https://example.com", "HTTP://example.com", "about:blank", "melon://start"] { XCTAssertTrue(CloudSync.isSyncableURL(ok), ok) }
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "melon://terminal/", "chrome://settings", "data:text/html,x"] {
            XCTAssertFalse(CloudSync.isSyncableURL(bad), bad)
        }
    }

    func testMassDeletion() {
        XCTAssertFalse(CloudSync.isMassDeletion(held: 20, live: 20), "a few")
        XCTAssertTrue(CloudSync.isMassDeletion(held: 21, live: 40))
        XCTAssertFalse(CloudSync.isMassDeletion(held: 25, live: 200), "a small share")
    }

    func testKeyRequestsWithABadSignatureAreDropped() throws {
        let device = Curve25519.Signing.PrivateKey()
        let publicKey = B64U.encode(device.publicKey.rawRepresentation)
        let encKey = B64U.encode(Data(repeating: 7, count: 32))
        let sig = B64U.encode(try device.signature(for: Vault.deviceKeyStatement(accountId: "acc", deviceId: "dev_b", encPublicKey: encKey)))
        func request(_ enc: String, _ sig: String?) -> VaultKeyRequest {
            VaultKeyRequest(deviceId: "dev_b", name: "B", platform: nil, publicKey: publicKey, encPublicKey: enc, requestedAt: 0, encSig: sig)
        }
        XCTAssertEqual(VaultLogic.checked([request(encKey, sig)], accountId: "acc").map(\.unsigned), [false])
        XCTAssertEqual(VaultLogic.checked([request(encKey, nil)], accountId: "acc").map(\.unsigned), [true])
        XCTAssertTrue(VaultLogic.checked([request(B64U.encode(Data(repeating: 8, count: 32)), sig)], accountId: "acc").isEmpty)

        let entry: [String: Any] = ["id": "dev_b", "publicKey": publicKey, "encPublicKey": encKey, "encSig": sig]
        XCTAssertTrue(VaultLogic.keyStillTrusted(accountId: "acc", device: entry, pin: VaultLogic.Pin(ed: publicKey, enc: encKey)))
        XCTAssertFalse(VaultLogic.keyStillTrusted(accountId: "acc", device: entry, pin: VaultLogic.Pin(ed: publicKey, enc: "other")))
        XCTAssertFalse(VaultLogic.keyStillTrusted(accountId: "other", device: entry, pin: nil))
    }

    func testASealedProfileMustMatchTheListedKeys() throws {
        let k = Keyring.new(accountId: "acc", recoveryKey: Vault.newRecoveryKey())
        let ed = B64U.encode(Data(repeating: 1, count: 32)), enc = B64U.encode(Data(repeating: 2, count: 32))
        let sealed = try Vault.sealDeviceProfile(k, deviceId: "dev_b", profile: DeviceProfile(name: "B", platform: "mac", edPub: ed, encPub: enc))
        var entry: [String: Any] = ["id": "dev_b", "publicKey": ed, "encPublicKey": enc, "profile": VaultLogic.object(sealed.jsonValue)!]
        XCTAssertEqual(VaultLogic.sealedProfile(k, device: entry)?.name, "B")
        entry["encPublicKey"] = ed
        XCTAssertNil(VaultLogic.sealedProfile(k, device: entry), "another key than the device wrote")
        entry["profile"] = NSNull()
        XCTAssertNil(VaultLogic.sealedProfile(k, device: entry))
    }
}
