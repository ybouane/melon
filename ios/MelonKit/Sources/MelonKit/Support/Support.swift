#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
#if canImport(Security)
import Security
#endif
import Synchronization
#if canImport(UIKit) && !os(macOS)
import UIKit
#endif

// Small shared pieces: base64url, hashing, fast JSON conversion, the app's data directory and the secure store.

enum B64U {
    static func encode(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ s: String) -> Data? {
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        return Data(base64Encoded: t)
    }
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

func sha256hex(_ d: Data) -> String { SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined() }
func sha256hex(_ s: String) -> String { sha256hex(Data(s.utf8)) }

/// `hex(HMAC-SHA256(key UTF-8, "<version>\n<unixSeconds>\n<METHOD>\n<path without query>"))`, the Melon Cloud build proof.
func cloudBuildSignature(key: String, version: String, timestamp: Int, method: String, path: String) -> String {
    let mac = HMAC<SHA256>.authenticationCode(for: Data("\(version)\n\(timestamp)\n\(method.uppercased())\n\(path)".utf8),
                                              using: SymmetricKey(data: Data(key.utf8)))
    return Data(mac).hex
}

// MARK: - JSON conversion (JSONSerialization is much faster than Codable for the dynamic frames we parse)

extension JSON {
    static func parse(_ data: Data) throws -> JSON {
        let o = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return JSON(any: o)
    }

    static func parse(_ text: String) throws -> JSON { try parse(Data(text.utf8)) }

    init(any o: Any) {
        switch o {
        case let n as NSNumber:
            if Self.isBool(n) { self = .bool(n.boolValue) } else { self = .number(n.doubleValue) }
        case let s as String: self = .string(s)
        case let a as [Any]: self = .array(a.map(JSON.init(any:)))
        case let d as [String: Any]: self = .object(d.mapValues(JSON.init(any:)))
        default: self = .null
        }
    }

    private static func isBool(_ n: NSNumber) -> Bool {
        #if canImport(Darwin)
        CFGetTypeID(n) == CFBooleanGetTypeID()
        #else
        type(of: n) == type(of: NSNumber(value: true))
        #endif
    }

    var any: Any {
        switch self {
        case .null: NSNull()
        case .bool(let b): b
        case .number(let n): n.rounded() == n && abs(n) < 9e15 ? NSNumber(value: Int64(n)) : NSNumber(value: n)
        case .string(let s): s
        case .array(let a): a.map(\.any)
        case .object(let o): o.mapValues(\.any)
        }
    }

    /// Compact UTF-8 JSON; `sorted` gives the canonical form records are compared in.
    func data(sorted: Bool = false) -> Data {
        (try? JSONSerialization.data(withJSONObject: any, options: sorted ? [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes] : [.fragmentsAllowed, .withoutEscapingSlashes])) ?? Data("null".utf8)
    }

    var text: String { String(decoding: data(), as: UTF8.self) }

    var double: Double? { number }

    /// Setting a key on an object (no-op on other values).
    subscript(set key: String) -> JSON? {
        get { self[key] }
        set {
            guard case .object(var o) = self else { return }
            o[key] = newValue
            self = .object(o)
        }
    }
}

// MARK: - Paths

enum MelonPaths {
    /// The package's data directory: `MELON_MOBILE_HOME` (tests) or Application Support/MelonKit.
    static var support: URL {
        if let h = ProcessInfo.processInfo.environment["MELON_MOBILE_HOME"], !h.isEmpty { return URL(fileURLWithPath: h, isDirectory: true) }
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return base.appendingPathComponent("MelonKit", isDirectory: true)
    }

    static func write(_ data: Data, to url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

// MARK: - Secure store

/// Small secrets (device key, cloud tokens, paired environments). The Keychain on device
/// (`AfterFirstUnlockThisDeviceOnly`); the platform's store on Android (`MelonPlatform.secureValues`); a 0600 file under
/// `MELON_MOCK_KEYCHAIN=1`, or memory in tests.
final class SecureStore: Sendable {
    enum Backend: Sendable { case keychain(service: String), custom(any MelonSecureValues), file(URL), memory }
    let backend: Backend
    private let mem = Mutex<[String: Data]>([:])

    init(_ backend: Backend) { self.backend = backend }

    static func standard() -> SecureStore {
        if ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" {
            return SecureStore(.file(MelonPaths.support.appendingPathComponent("mock-keychain", isDirectory: true)))
        }
        if let values = MelonPlatform.secureValues { return SecureStore(.custom(values)) }
        return SecureStore(.keychain(service: "surf.melon.mobile"))
    }

    func data(_ account: String) -> Data? {
        switch backend {
        case .memory: return mem.withLock { $0[account] }
        case .custom(let values): return values.value(for: account)
        case .file(let dir): return try? Data(contentsOf: dir.appendingPathComponent(account))
        case .keychain(let service):
            #if canImport(Security)
            var q = base(service, account)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
            #else
            return nil
            #endif
        }
    }

    func set(_ data: Data?, for account: String) {
        switch backend {
        case .memory: mem.withLock { $0[account] = data }
        case .custom(let values): values.setValue(data, for: account)
        case .file(let dir):
            let f = dir.appendingPathComponent(account)
            guard let data else { try? FileManager.default.removeItem(at: f); return }
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: f, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: f.path)
        case .keychain(let service):
            #if canImport(Security)
            guard let data else { SecItemDelete(base(service, account) as CFDictionary); return }
            var add = base(service, account)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
                SecItemUpdate(base(service, account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            }
            #else
            _ = service
            #endif
        }
    }

    func codable<T: Decodable>(_ type: T.Type, _ account: String) -> T? {
        data(account).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    func setCodable<T: Encodable>(_ value: T?, for account: String) {
        set(value.flatMap { try? JSONEncoder().encode($0) }, for: account)
    }

    #if canImport(Security)
    private func base(_ service: String, _ account: String) -> [String: Any] {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account]
        return q
    }
    #endif
}

// MARK: - Device identity

/// This device's long-term identity (docs/REMOTE-PROTOCOL.md §1): an Ed25519 signing key, the X25519 Noise static it
/// certifies, an X25519 encryption key (the HPKE recipient of access grants sealed through Melon Cloud) and a random
/// 16-byte device ID. Kept in the secure store (Keychain, `AfterFirstUnlockThisDeviceOnly`, never synced); the private
/// keys never leave it. The Ed25519 key of earlier builds (`device-key`) is kept as the signing key.
final class DeviceIdentity: Sendable {
    let signing: Curve25519.Signing.PrivateKey
    let noiseStatic: Curve25519.KeyAgreement.PrivateKey
    let encryption: Curve25519.KeyAgreement.PrivateKey
    /// 16 random bytes, b64u.
    let deviceId: String

    static let signingAccount = "device-key"
    static let noiseAccount = "device-noise-key"
    static let encryptionAccount = "device-enc-key"
    static let idAccount = "device-id"

    init(signing: Curve25519.Signing.PrivateKey, noiseStatic: Curve25519.KeyAgreement.PrivateKey,
         encryption: Curve25519.KeyAgreement.PrivateKey, deviceId: String) {
        self.signing = signing
        self.noiseStatic = noiseStatic
        self.encryption = encryption
        self.deviceId = deviceId
    }

    /// A throwaway identity (tests).
    static func ephemeral() -> DeviceIdentity {
        DeviceIdentity(signing: .init(), noiseStatic: .init(), encryption: .init(), deviceId: randomId())
    }

    /// Loads the identity, creating whatever part is missing (a v1 install has only `device-key`: it stays the signing
    /// key and the rest is added).
    static func loadOrCreate(_ store: SecureStore) -> DeviceIdentity {
        let signing: Curve25519.Signing.PrivateKey
        if let raw = store.data(signingAccount), let k = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) {
            signing = k
        } else {
            signing = .init()
            store.set(signing.rawRepresentation, for: signingAccount)
        }
        func agreement(_ account: String) -> Curve25519.KeyAgreement.PrivateKey {
            if let raw = store.data(account), let k = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw) { return k }
            let k = Curve25519.KeyAgreement.PrivateKey()
            store.set(k.rawRepresentation, for: account)
            return k
        }
        let noise = agreement(noiseAccount)
        let enc = agreement(encryptionAccount)
        let id: String
        if let d = store.data(idAccount), let s = String(data: d, encoding: .utf8), B64U.decode(s)?.count == 16 {
            id = s
        } else {
            id = randomId()
            store.set(Data(id.utf8), for: idAccount)
        }
        return DeviceIdentity(signing: signing, noiseStatic: noise, encryption: enc, deviceId: id)
    }

    private static func randomId() -> String {
        var random = SystemRandomNumberGenerator()   // cryptographically secure on every platform we build for
        return B64U.encode(Data((0..<16).map { _ in UInt8.random(in: .min ... .max, using: &random) }))
    }

    /// Raw Ed25519 public key, b64u.
    var publicKey: String { B64U.encode(signing.publicKey.rawRepresentation) }
    /// Raw X25519 encryption public key, b64u.
    var encPublicKey: String { B64U.encode(encryption.publicKey.rawRepresentation) }

    /// `abcd-efgh-…` (8 groups), what the server's approval prompt shows as the fingerprint.
    var fingerprint: String { MelonSecure.displayFingerprint(publicKey) ?? "" }
    /// The first three groups, the short words an approver compares (`pairing.request.words`).
    /// Upper case on every device, so the codes compared on two screens look identical.
    var fingerprintWords: String { fingerprint.split(separator: "-").prefix(3).joined(separator: " ").uppercased() }

    /// The session identity for a handshake.
    func session(name: String, platform: String = MelonPlatform.name) -> SecureIdentity {
        SecureIdentity(role: .device, id: deviceId, signing: signing, noiseStatic: noiseStatic, encryption: encryption,
                       name: name, platform: platform)
    }

    /// Ed25519 over the UTF-8 message, b64u.
    func sign(_ message: String) -> String {
        B64U.encode((try? signing.signature(for: Data(message.utf8))) ?? Data())
    }
}

enum Ed25519 {
    static func verify(publicKey: String, message: String, signature: String) -> Bool {
        guard let raw = B64U.decode(publicKey), let sig = B64U.decode(signature),
              let k = try? Curve25519.Signing.PublicKey(rawRepresentation: raw) else { return false }
        return k.isValidSignature(sig, for: Data(message.utf8))
    }
}

/// The device's display name for pairing and Melon Cloud.
@MainActor enum DeviceInfo {
    static var name: String {
        #if canImport(UIKit) && !os(macOS)
        return UIDevice.current.name
        #elseif os(Android)
        return MelonPlatform.deviceName ?? "Android"
        #else
        return Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        #endif
    }
}

public extension MelonKitError {
    /// Worth retrying as is (the link dropped, the environment is waking up); not a refusal.
    var isRetryable: Bool {
        switch self {
        case .offline: true
        case .server(let code, _): ["unavailable", "deadline_exceeded", "offline", "rate_limited"].contains(code)
        default: false
        }
    }
}

extension JSON: ExpressibleByFloatLiteral {
    public init(floatLiteral value: Double) { self = .number(value) }
}
