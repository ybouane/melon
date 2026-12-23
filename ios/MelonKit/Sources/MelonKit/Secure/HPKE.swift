#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

// HPKE (RFC 9180), base mode, single-shot, suite DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20-Poly1305: seals
// access grants and other small records to a device's X25519 encryption key so Melon Cloud only stores ciphertext
// (docs/REMOTE-PROTOCOL.md §8). CryptoKit's own `HPKE` with the same suite; the box layout is core/src/secure/hpke.ts's:
// `enc (32-byte X25519 public key) ‖ ciphertext ‖ tag`.

public enum SealedBoxError: Error, Equatable, Sendable {
    case tooShort, openFailed
}

public enum MelonHPKE {
    public static let suite = HPKE.Ciphersuite.Curve25519_SHA256_ChachaPoly
    /// `info` for access grants delivered through the cloud.
    public static let grantInfo = "melon-grant/1"
    static let encLen = 32
    static let tagLen = 16

    /// Single-shot seal: `enc ‖ ciphertext`.
    public static func seal(recipient: Curve25519.KeyAgreement.PublicKey, info: String, plaintext: Data,
                            aad: Data = Data()) throws -> Data {
        var sender = try HPKE.Sender(recipientKey: recipient, ciphersuite: suite, info: Data(info.utf8))
        let ct = try sender.seal(plaintext, authenticating: aad)
        return Data(sender.encapsulatedKey) + Data(ct)
    }

    public static func open(recipient: Curve25519.KeyAgreement.PrivateKey, info: String, sealed: Data,
                            aad: Data = Data()) throws -> Data {
        let box = Data(sealed)
        guard box.count >= encLen + tagLen else { throw SealedBoxError.tooShort }
        do {
            var r = try HPKE.Recipient(privateKey: recipient, ciphersuite: suite, info: Data(info.utf8),
                                       encapsulatedKey: box.prefix(encLen))
            return try r.open(box.suffix(from: encLen), authenticating: aad)
        } catch {
            throw SealedBoxError.openFailed
        }
    }
}
