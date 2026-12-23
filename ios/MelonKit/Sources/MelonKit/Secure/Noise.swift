#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

// Noise Protocol Framework (revision 34), `Noise_XX_25519_ChaChaPoly_SHA256`: the authenticated key exchange under every
// Melon client ↔ Melon Server session (docs/REMOTE-PROTOCOL.md §3). The Swift twin of core/src/secure/noise.ts: only the
// framework's state machines live here (CipherState / SymmetricState / HandshakeState, spec §5); every primitive is
// CryptoKit's (X25519, ChaCha20-Poly1305 IETF, SHA-256, HMAC). Checked byte-for-byte against the published vectors
// (Tests/MelonKitTests/SecureNoiseTests.swift) and end to end against the Node server.

public enum NoiseError: Error, Equatable, Sendable {
    case invalidKey, invalidPublicKey, messageTooShort, messageTooLong, decryptionFailed, nonceExhausted, outOfTurn
    case incomplete
}

public enum Noise {
    public static let dhLen = 32
    static let hashLen = 32
    static let tagLen = 16
    /// Noise caps every message at 65535 bytes.
    public static let maxMessage = 65535
    /// n = 2^64-1 is reserved (rekey); we rekey far earlier (SecureSession.swift).
    static let maxNonce: UInt64 = 0xffff_ffff_ffff_fffe
    public static let protocolXX = "Noise_XX_25519_ChaChaPoly_SHA256"

    /// X25519 with a low-order-point check: an all-zero result means the peer sent a small-order key; refuse it.
    static func dh(_ priv: Curve25519.KeyAgreement.PrivateKey, _ pub: Data) throws -> Data {
        guard pub.count == dhLen, let pk = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: pub) else {
            throw NoiseError.invalidPublicKey
        }
        guard let shared = try? priv.sharedSecretFromKeyAgreement(with: pk) else { throw NoiseError.invalidPublicKey }
        let out = shared.withUnsafeBytes { Data($0) }
        if out.allSatisfy({ $0 == 0 }) { throw NoiseError.invalidPublicKey }
        return out
    }

    static func sha256(_ parts: Data...) -> Data {
        var h = SHA256()
        for p in parts { h.update(data: p) }
        return Data(h.finalize())
    }

    static func hmac(_ key: Data, _ parts: Data...) -> Data {
        var h = HMAC<SHA256>(key: SymmetricKey(data: key))
        for p in parts { h.update(data: p) }
        return Data(h.finalize())
    }

    /// §4.3 HKDF with two or three outputs.
    static func hkdf(_ chainingKey: Data, _ ikm: Data, outputs: Int) -> [Data] {
        let temp = hmac(chainingKey, ikm)
        let o1 = hmac(temp, Data([1]))
        let o2 = hmac(temp, o1, Data([2]))
        if outputs == 2 { return [o1, o2] }
        return [o1, o2, hmac(temp, o2, Data([3]))]
    }

    /// 4 zero bytes ‖ little-endian 64-bit counter.
    static func nonce(_ n: UInt64) -> ChaChaPoly.Nonce {
        var b = Data(count: 4)
        withUnsafeBytes(of: n.littleEndian) { b.append(contentsOf: $0) }
        return try! ChaChaPoly.Nonce(data: b)
    }

    static func encrypt(_ k: SymmetricKey, _ n: UInt64, _ ad: Data, _ plaintext: Data) -> Data {
        let box = try! ChaChaPoly.seal(plaintext, using: k, nonce: nonce(n), authenticating: ad)
        return Data(box.ciphertext) + Data(box.tag)
    }

    static func decrypt(_ k: SymmetricKey, _ n: UInt64, _ ad: Data, _ ciphertext: Data) throws -> Data {
        guard ciphertext.count >= tagLen else { throw NoiseError.messageTooShort }
        let c = Data(ciphertext)
        do {
            let box = try ChaChaPoly.SealedBox(nonce: nonce(n), ciphertext: c.prefix(c.count - tagLen), tag: c.suffix(tagLen))
            return try ChaChaPoly.open(box, using: k, authenticating: ad)
        } catch {
            throw NoiseError.decryptionFailed
        }
    }
}

// MARK: - CipherState (§5.1)

/// Not thread-safe on its own; SecureChannel owns its two states inside an actor.
public final class CipherState: @unchecked Sendable {
    private var k: SymmetricKey?
    private var n: UInt64 = 0

    public init(key: Data? = nil) { initializeKey(key) }

    public func initializeKey(_ key: Data?) {
        k = key.map { SymmetricKey(data: $0) }
        n = 0
    }

    public var hasKey: Bool { k != nil }
    /// Messages sent/received with the current key (for rekey policy).
    public var nonce: UInt64 { n }

    public func encryptWithAd(_ ad: Data, _ plaintext: Data) throws -> Data {
        guard let k else { return plaintext }
        guard n <= Noise.maxNonce else { throw NoiseError.nonceExhausted }
        let out = Noise.encrypt(k, n, ad, plaintext)
        n += 1
        return out
    }

    /// Fails (and leaves n unchanged) on a forged, reordered or replayed message: every nonce is used exactly once, in order.
    public func decryptWithAd(_ ad: Data, _ ciphertext: Data) throws -> Data {
        guard let k else { return ciphertext }
        guard n <= Noise.maxNonce else { throw NoiseError.nonceExhausted }
        let out = try Noise.decrypt(k, n, ad, ciphertext)
        n += 1
        return out
    }

    /// §11.3 Rekey: k = ENCRYPT(k, 2^64-1, zerolen, zeros)[0:32]. The nonce continues.
    public func rekey() {
        guard let k else { return }
        let next = Noise.encrypt(k, .max, Data(), Data(count: 32)).prefix(32)
        self.k = SymmetricKey(data: next)
    }

    /// Drop the key (CryptoKit zeroizes SymmetricKey storage when released).
    public func destroy() { k = nil }
}

// MARK: - SymmetricState (§5.2)

struct SymmetricState {
    let cs = CipherState()
    var ck: Data
    var h: Data

    init(protocolName: String) {
        let name = Data(protocolName.utf8)
        h = name.count <= Noise.hashLen ? name + Data(count: Noise.hashLen - name.count) : Noise.sha256(name)
        ck = h
    }

    mutating func mixKey(_ ikm: Data) {
        let o = Noise.hkdf(ck, ikm, outputs: 2)
        ck = o[0]
        cs.initializeKey(o[1])
    }

    mutating func mixHash(_ data: Data) { h = Noise.sha256(h, data) }

    mutating func encryptAndHash(_ plaintext: Data) throws -> Data {
        let c = try cs.encryptWithAd(h, plaintext)
        mixHash(c)
        return c
    }

    mutating func decryptAndHash(_ ciphertext: Data) throws -> Data {
        let p = try cs.decryptWithAd(h, ciphertext)
        mixHash(ciphertext)
        return p
    }

    func split() -> (CipherState, CipherState) {
        let o = Noise.hkdf(ck, Data(), outputs: 2)
        return (CipherState(key: o[0]), CipherState(key: o[1]))
    }
}

// MARK: - HandshakeState for XX (§5.3, §7.5)

public struct HandshakeResult: Sendable {
    /// Cipher for messages this side sends / receives.
    public let send: CipherState
    public let recv: CipherState
    /// The final handshake hash: a unique, unpredictable id of this session (channel binding).
    public let handshakeHash: Data
    /// The peer's static X25519 public key (authenticated by the handshake).
    public let remoteStatic: Data
}

public final class XXHandshake: @unchecked Sendable {
    private enum Token { case e, s, ee, es, se, ss }
    /// XX:  -> e  /  <- e, ee, s, es  /  -> s, se
    private static let pattern: [[Token]] = [[.e], [.e, .ee, .s, .es], [.s, .se]]

    public let initiator: Bool
    private let s: Curve25519.KeyAgreement.PrivateKey
    private var e: Curve25519.KeyAgreement.PrivateKey?
    private var ss: SymmetricState
    private var re: Data?
    private var rs: Data?
    private var step = 0

    /// - Parameter ephemeral: a fixed ephemeral key (test vectors only); a fresh one is generated otherwise.
    public init(initiator: Bool, staticKey: Curve25519.KeyAgreement.PrivateKey, prologue: Data,
                ephemeral: Curve25519.KeyAgreement.PrivateKey? = nil) {
        self.initiator = initiator
        s = staticKey
        e = ephemeral
        ss = SymmetricState(protocolName: Noise.protocolXX)
        ss.mixHash(prologue)
    }

    /// The current handshake hash: what a party binds to this exact session so far (e.g. the invite proof's h2).
    public var hash: Data { ss.h }
    public var remoteStatic: Data? { rs }
    /// True when this side writes the next message.
    public var myTurn: Bool { (step % 2 == 0) == initiator }
    public var done: Bool { step >= Self.pattern.count }

    public func writeMessage(_ payload: Data) throws -> Data {
        guard !done, myTurn else { throw NoiseError.outOfTurn }
        var out = Data()
        for t in Self.pattern[step] {
            switch t {
            case .e:
                let eph = e ?? Curve25519.KeyAgreement.PrivateKey()
                e = eph
                let pub = eph.publicKey.rawRepresentation
                out += pub
                ss.mixHash(pub)
            case .s:
                out += try ss.encryptAndHash(s.publicKey.rawRepresentation)
            default:
                ss.mixKey(try dh(t))
            }
        }
        out += try ss.encryptAndHash(payload)
        step += 1
        guard out.count <= Noise.maxMessage else { throw NoiseError.messageTooLong }
        return out
    }

    public func readMessage(_ message: Data) throws -> Data {
        guard !done, !myTurn else { throw NoiseError.outOfTurn }
        guard message.count <= Noise.maxMessage else { throw NoiseError.messageTooLong }
        let m = Data(message)
        var off = 0
        for t in Self.pattern[step] {
            switch t {
            case .e:
                guard m.count - off >= Noise.dhLen else { throw NoiseError.messageTooShort }
                let r = m.subdata(in: off..<off + Noise.dhLen)
                re = r
                off += Noise.dhLen
                ss.mixHash(r)
            case .s:
                let len = ss.cs.hasKey ? Noise.dhLen + Noise.tagLen : Noise.dhLen
                guard m.count - off >= len else { throw NoiseError.messageTooShort }
                rs = try ss.decryptAndHash(m.subdata(in: off..<off + len))
                off += len
            default:
                ss.mixKey(try dh(t))
            }
        }
        let payload = try ss.decryptAndHash(m.subdata(in: off..<m.count))
        step += 1
        return payload
    }

    /// After the last message: the transport ciphers. The initiator sends with the first, the responder with the second.
    public func finish() throws -> HandshakeResult {
        guard done, let rs else { throw NoiseError.incomplete }
        let (c1, c2) = ss.split()
        e = nil
        return HandshakeResult(send: initiator ? c1 : c2, recv: initiator ? c2 : c1, handshakeHash: ss.h, remoteStatic: rs)
    }

    /// Per §7: "es" is DH(e, rs) for the initiator and DH(s, re) for the responder, and so on.
    private func dh(_ t: Token) throws -> Data {
        func eph() throws -> Curve25519.KeyAgreement.PrivateKey {
            guard let e else { throw NoiseError.incomplete }
            return e
        }
        func remoteE() throws -> Data {
            guard let re else { throw NoiseError.incomplete }
            return re
        }
        func remoteS() throws -> Data {
            guard let rs else { throw NoiseError.incomplete }
            return rs
        }
        switch t {
        case .ee: return try Noise.dh(eph(), remoteE())
        case .es: return initiator ? try Noise.dh(eph(), remoteS()) : try Noise.dh(s, remoteE())
        case .se: return initiator ? try Noise.dh(s, remoteE()) : try Noise.dh(eph(), remoteS())
        case .ss: return try Noise.dh(s, remoteS())
        case .e, .s: throw NoiseError.outOfTurn
        }
    }
}
