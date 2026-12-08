import CryptoKit
import XCTest
@testable import Melon

final class UpdaterTests: XCTestCase {
    func testVersionOrdering() {
        let v = ["156.0.8078.47-aa", "156.0.8078.47-b", "155.9.9999.99", "156.0.8078.47", "156.0.8078.47-a", "156.0.8078.48"]
            .compactMap(MelonVersion.init).sorted().map(\.description)
        XCTAssertEqual(v, ["155.9.9999.99", "156.0.8078.47", "156.0.8078.47-a", "156.0.8078.47-b", "156.0.8078.47-aa", "156.0.8078.48"])
    }

    func testVersionParsing() {
        XCTAssertNotNil(MelonVersion("156.0.8078.47"))
        XCTAssertNotNil(MelonVersion("156.0.8078.47-c"))
        // The per-product format: a bare MAJOR.MINOR.PATCH, and the Chromium version in front of it.
        XCTAssertNotNil(MelonVersion("0.1.0"))
        XCTAssertNotNil(MelonVersion("158.0.8127.36-0.9.48"))
        for bad in ["0.1", "158.0.8127.36-0.9", "156.0.8078.47-", "156.0.8078.47-A", "156.0.8078.47-abcd", "156.0.8078.x", "156.0.8078.47.1"] {
            XCTAssertNil(MelonVersion(bad), bad)
        }
    }

    func testBase64URLKeysDecode() throws {
        let key = Curve25519.Signing.PrivateKey()
        let raw = key.publicKey.rawRepresentation.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let decoded = try XCTUnwrap(Data(base64URL: raw))
        XCTAssertEqual(decoded, key.publicKey.rawRepresentation)
        let msg = Data("melon|156.0.8078.47-a|darwin|arm64|\(String(repeating: "a", count: 64))".utf8)
        let sig = try key.signature(for: msg)
        XCTAssertTrue(try Curve25519.Signing.PublicKey(rawRepresentation: decoded).isValidSignature(sig, for: msg))
    }
}
