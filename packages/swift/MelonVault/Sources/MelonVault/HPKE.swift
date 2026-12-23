#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

/// HPKE (RFC 9180), base mode, single-shot, suite DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20-Poly1305
/// (kem 0x0020, kdf 0x0001, aead 0x0003), sealed as `enc ‖ ciphertext`. The Swift twin of core/src/secure/hpke.ts,
/// built from CryptoKit primitives so it runs on macOS 13 (CryptoKit's own `HPKE` needs macOS 14 / iOS 17). Checked
/// against the RFC's published vectors (core/test/fixtures/hpke-vectors.json).
public enum MelonHPKE {
    public enum Failure: Error, Sendable { case tooShort, badKey, openFailed }

    static let nk = 32, nn = 12, nt = 16, npk = 32

    private static func i2osp(_ n: Int, _ len: Int) -> Data { Data((0..<len).map { UInt8(truncatingIfNeeded: n >> (8 * (len - 1 - $0))) }) }
    private static let kemSuite = Data("KEM".utf8) + i2osp(0x0020, 2)
    private static let hpkeSuite = Data("HPKE".utf8) + i2osp(0x0020, 2) + i2osp(0x0001, 2) + i2osp(0x0003, 2)
    private static let v1 = Data("HPKE-v1".utf8)

    private static func labeledExtract(_ suite: Data, salt: Data, label: String, ikm: Data) -> Data {
        Crypto.hkdfExtract(salt: salt, ikm: v1 + suite + Data(label.utf8) + ikm)
    }
    private static func labeledExpand(_ suite: Data, prk: Data, label: String, info: Data, len: Int) -> Data {
        Crypto.hkdfExpand(prk: prk, info: i2osp(len, 2) + v1 + suite + Data(label.utf8) + info, len: len)
    }

    private static func dh(_ sk: Curve25519.KeyAgreement.PrivateKey, _ pk: Data) throws -> Data {
        guard let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: pk),
              let shared = try? sk.sharedSecretFromKeyAgreement(with: pub) else { throw Failure.badKey }
        let raw = shared.withUnsafeBytes { Data($0) }
        guard raw.contains(where: { $0 != 0 }) else { throw Failure.badKey } // RFC 9180 §7.1.4: reject all-zero
        return raw
    }

    private static func extractAndExpand(dh: Data, kemContext: Data) -> Data {
        let eaePrk = labeledExtract(kemSuite, salt: Data(), label: "eae_prk", ikm: dh)
        return labeledExpand(kemSuite, prk: eaePrk, label: "shared_secret", info: kemContext, len: 32)
    }

    /// Encap with a given ephemeral key (the vectors fix it; `seal` makes a fresh one).
    static func encap(pkR: Data, ephemeral: Curve25519.KeyAgreement.PrivateKey) throws -> (shared: Data, enc: Data) {
        let enc = ephemeral.publicKey.rawRepresentation
        return (extractAndExpand(dh: try dh(ephemeral, pkR), kemContext: enc + pkR), enc)
    }

    static func decap(enc: Data, skR: Curve25519.KeyAgreement.PrivateKey) throws -> Data {
        extractAndExpand(dh: try dh(skR, enc), kemContext: enc + skR.publicKey.rawRepresentation)
    }

    /// KeySchedule for mode_base (no PSK).
    static func keySchedule(shared: Data, info: Data) -> (key: Data, baseNonce: Data) {
        let pskIdHash = labeledExtract(hpkeSuite, salt: Data(), label: "psk_id_hash", ikm: Data())
        let infoHash = labeledExtract(hpkeSuite, salt: Data(), label: "info_hash", ikm: info)
        let ctx = Data([0x00]) + pskIdHash + infoHash
        let secret = labeledExtract(hpkeSuite, salt: shared, label: "secret", ikm: Data())
        return (labeledExpand(hpkeSuite, prk: secret, label: "key", info: ctx, len: nk),
                labeledExpand(hpkeSuite, prk: secret, label: "base_nonce", info: ctx, len: nn))
    }

    static func nonce(_ base: Data, seq: UInt64) -> Data {
        var n = [UInt8](base)
        for j in 0..<8 { n[nn - 1 - j] ^= UInt8(truncatingIfNeeded: seq >> (8 * UInt64(j))) }
        return Data(n)
    }

    /// Single-shot seal: `enc ‖ ciphertext ‖ tag` (enc is the 32-byte ephemeral X25519 public key).
    public static func seal(recipient pkR: Curve25519.KeyAgreement.PublicKey, info: String, plaintext: Data,
                            aad: Data = Data()) throws -> Data {
        try seal(recipient: pkR.rawRepresentation, info: Data(info.utf8), plaintext: plaintext, aad: aad,
                 ephemeral: Curve25519.KeyAgreement.PrivateKey())
    }

    static func seal(recipient pkR: Data, info: Data, plaintext: Data, aad: Data,
                     ephemeral: Curve25519.KeyAgreement.PrivateKey) throws -> Data {
        let (shared, enc) = try encap(pkR: pkR, ephemeral: ephemeral)
        let (key, baseNonce) = keySchedule(shared: shared, info: info)
        return enc + (try Crypto.aeadSeal(key: key, nonce: nonce(baseNonce, seq: 0), aad: aad, plaintext: plaintext))
    }

    /// Single-shot open of `enc ‖ ciphertext ‖ tag`. Throws on any failure.
    public static func open(recipient skR: Curve25519.KeyAgreement.PrivateKey, info: String, sealed: Data,
                            aad: Data = Data()) throws -> Data {
        let s = Data(sealed)
        guard s.count >= npk + nt else { throw Failure.tooShort }
        let shared = try decap(enc: s.prefix(npk), skR: skR)
        let (key, baseNonce) = keySchedule(shared: shared, info: Data(info.utf8))
        guard let pt = Crypto.aeadOpen(key: key, nonce: nonce(baseNonce, seq: 0), aad: aad, ciphertext: s.dropFirst(npk))
        else { throw Failure.openFailed }
        return pt
    }
}

/// The primitives vault v1 and HPKE share: HKDF-SHA256 (RFC 5869) and ChaCha20-Poly1305 in the
/// `ciphertext ‖ tag` layout (what Node's `createCipheriv` + `getAuthTag` produce).
enum Crypto {
    static func hmac(key: Data, _ message: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key)))
    }

    static func hkdfExtract(salt: Data, ikm: Data) -> Data { hmac(key: salt, ikm) }

    static func hkdfExpand(prk: Data, info: Data, len: Int) -> Data {
        var out = Data(), t = Data()
        var i: UInt8 = 1
        while out.count < len {
            t = hmac(key: prk, t + info + Data([i]))
            out += t
            i &+= 1
        }
        return out.prefix(len)
    }

    static func hkdf(ikm: Data, salt: Data, info: Data, len: Int = 32) -> Data {
        hkdfExpand(prk: hkdfExtract(salt: salt, ikm: ikm), info: info, len: len)
    }

    static func aeadSeal(key: Data, nonce: Data, aad: Data, plaintext: Data) throws -> Data {
        let box = try ChaChaPoly.seal(plaintext, using: SymmetricKey(data: key), nonce: ChaChaPoly.Nonce(data: nonce),
                                      authenticating: aad)
        return box.ciphertext + box.tag
    }

    /// nil when the key/nonce is malformed, the input is shorter than a tag, or authentication fails.
    static func aeadOpen(key: Data, nonce: Data, aad: Data, ciphertext: Data) -> Data? {
        let c = Data(ciphertext)
        guard key.count == 32, nonce.count == 12, c.count >= 16,
              let n = try? ChaChaPoly.Nonce(data: nonce),
              let box = try? ChaChaPoly.SealedBox(nonce: n, ciphertext: c.prefix(c.count - 16), tag: c.suffix(16))
        else { return nil }
        return try? ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: aad)
    }
}

/// base64url without padding. Decoding also accepts padding and the standard alphabet, as Node's
/// `Buffer.from(s, "base64url")` does; it returns nil (rather than skipping characters, as Node does) on anything else.
public enum B64U {
    public static func encode(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ s: String) -> Data? {
        var t = s.replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        return Data(base64Encoded: t)
    }
}
