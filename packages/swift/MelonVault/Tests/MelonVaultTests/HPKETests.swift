#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import XCTest
@testable import MelonVault

/// RFC 9180 vectors (core/test/fixtures/hpke-vectors.json): mode 0, X25519 / HKDF-SHA256 / ChaCha20-Poly1305.
final class HPKETests: XCTestCase {
    func testRFCVectors() throws {
        let vectors = try XCTUnwrap(try fixture("hpke-vectors.json")["vectors"]?.arrayValue)
        XCTAssertFalse(vectors.isEmpty)
        for v in vectors {
            XCTAssertEqual(try v.int("mode"), 0)
            XCTAssertEqual(try v.int("kem_id"), 0x20)
            XCTAssertEqual(try v.int("kdf_id"), 1)
            XCTAssertEqual(try v.int("aead_id"), 3)
            let info = hex(try v.str("info"))
            let skE = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hex(try v.str("skEm")))
            let skR = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hex(try v.str("skRm")))
            let pkR = hex(try v.str("pkRm"))
            XCTAssertEqual(skR.publicKey.rawRepresentation, pkR)
            XCTAssertEqual(skE.publicKey.rawRepresentation, hex(try v.str("pkEm")))

            let (shared, enc) = try MelonHPKE.encap(pkR: pkR, ephemeral: skE)
            XCTAssertEqual(enc, hex(try v.str("enc")))
            XCTAssertEqual(shared, hex(try v.str("shared_secret")))
            XCTAssertEqual(try MelonHPKE.decap(enc: enc, skR: skR), shared)

            let (key, baseNonce) = MelonHPKE.keySchedule(shared: shared, info: info)
            XCTAssertEqual(key, hex(try v.str("key")))
            XCTAssertEqual(baseNonce, hex(try v.str("base_nonce")))

            let encs = try XCTUnwrap(v["encryptions"]?.arrayValue)
            for (seq, e) in encs.enumerated() {
                let nonce = MelonHPKE.nonce(baseNonce, seq: UInt64(seq))
                XCTAssertEqual(nonce, hex(try e.str("nonce")))
                let ct = try Crypto.aeadSeal(key: key, nonce: nonce, aad: hex(try e.str("aad")), plaintext: hex(try e.str("pt")))
                XCTAssertEqual(ct, hex(try e.str("ct")), "encryption \(seq)")
            }

            // Single-shot = the first encryption of the context, prefixed with enc; the aad parameter is used.
            let first = encs[0]
            let sealed = try MelonHPKE.seal(recipient: pkR, info: info, plaintext: hex(try first.str("pt")),
                                            aad: hex(try first.str("aad")), ephemeral: skE)
            XCTAssertEqual(sealed, enc + hex(try first.str("ct")))
            let infoString = try XCTUnwrap(String(data: info, encoding: .utf8))
            XCTAssertEqual(try MelonHPKE.open(recipient: skR, info: infoString, sealed: sealed, aad: hex(try first.str("aad"))),
                           hex(try first.str("pt")))
            XCTAssertThrowsError(try MelonHPKE.open(recipient: skR, info: infoString, sealed: sealed, aad: Data()))
        }
    }

    func testRoundTripAndFailures() throws {
        let r = Curve25519.KeyAgreement.PrivateKey()
        let s = try MelonHPKE.seal(recipient: r.publicKey, info: "x", plaintext: Data("hi".utf8), aad: Data("a".utf8))
        XCTAssertEqual(s.count, 32 + 2 + 16)
        XCTAssertEqual(try MelonHPKE.open(recipient: r, info: "x", sealed: s, aad: Data("a".utf8)), Data("hi".utf8))
        XCTAssertThrowsError(try MelonHPKE.open(recipient: r, info: "y", sealed: s, aad: Data("a".utf8)))
        XCTAssertThrowsError(try MelonHPKE.open(recipient: Curve25519.KeyAgreement.PrivateKey(), info: "x", sealed: s, aad: Data("a".utf8)))
        XCTAssertThrowsError(try MelonHPKE.open(recipient: r, info: "x", sealed: s.prefix(40), aad: Data("a".utf8)))
        var t = s
        t[t.count - 1] ^= 1
        XCTAssertThrowsError(try MelonHPKE.open(recipient: r, info: "x", sealed: t, aad: Data("a".utf8)))
        // Sliced input (non-zero startIndex) works too.
        let padded = Data([0, 0]) + s
        XCTAssertEqual(try MelonHPKE.open(recipient: r, info: "x", sealed: padded.dropFirst(2), aad: Data("a".utf8)), Data("hi".utf8))
    }
}
