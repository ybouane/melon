import CryptoKit
import Foundation
import Security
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
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) } else { self = .number(n.doubleValue) }
        case let s as String: self = .string(s)
        case let a as [Any]: self = .array(a.map(JSON.init(any:)))
        case let d as [String: Any]: self = .object(d.mapValues(JSON.init(any:)))
        default: self = .null
        }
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
/// (`AfterFirstUnlockThisDeviceOnly`); a 0600 file under `MELON_MOCK_KEYCHAIN=1`, or memory in tests.
final class SecureStore: Sendable {
    enum Backend: Sendable { case keychain(service: String), file(URL), memory }
    let backend: Backend
    private let mem = Mutex<[String: Data]>([:])

    init(_ backend: Backend) { self.backend = backend }

    static func standard() -> SecureStore {
        if ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" {
            return SecureStore(.file(MelonPaths.support.appendingPathComponent("mock-keychain", isDirectory: true)))
        }
        return SecureStore(.keychain(service: "surf.melon.mobile"))
    }

    func data(_ account: String) -> Data? {
        switch backend {
        case .memory: return mem.withLock { $0[account] }
        case .file(let dir): return try? Data(contentsOf: dir.appendingPathComponent(account))
        case .keychain(let service):
            var q = base(service, account)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
        }
    }

    func set(_ data: Data?, for account: String) {
        switch backend {
        case .memory: mem.withLock { $0[account] = data }
        case .file(let dir):
            let f = dir.appendingPathComponent(account)
            guard let data else { try? FileManager.default.removeItem(at: f); return }
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? data.write(to: f, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: f.path)
        case .keychain(let service):
            guard let data else { SecItemDelete(base(service, account) as CFDictionary); return }
            var add = base(service, account)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
                SecItemUpdate(base(service, account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            }
        }
    }

    func codable<T: Decodable>(_ type: T.Type, _ account: String) -> T? {
        data(account).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    func setCodable<T: Encodable>(_ value: T?, for account: String) {
        set(value.flatMap { try? JSONEncoder().encode($0) }, for: account)
    }

    private func base(_ service: String, _ account: String) -> [String: Any] {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: account]
        return q
    }
}

// MARK: - Device key

/// This device's Ed25519 identity: proves possession when pairing with an environment and when opening sessions, and is
/// registered with Melon Cloud so owners can bind grants to it. The private key never leaves the secure store.
final class DeviceKey: Sendable {
    let privateKey: Curve25519.Signing.PrivateKey

    init(privateKey: Curve25519.Signing.PrivateKey) { self.privateKey = privateKey }

    static func loadOrCreate(_ store: SecureStore) -> DeviceKey {
        if let raw = store.data("device-key"), let k = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) {
            return DeviceKey(privateKey: k)
        }
        let k = Curve25519.Signing.PrivateKey()
        store.set(k.rawRepresentation, for: "device-key")
        return DeviceKey(privateKey: k)
    }

    /// Raw 32-byte public key, base64url without padding.
    var publicKey: String { B64U.encode(privateKey.publicKey.rawRepresentation) }

    /// Ed25519 over the UTF-8 message, base64url.
    func sign(_ message: String) -> String {
        B64U.encode((try? privateKey.signature(for: Data(message.utf8))) ?? Data())
    }
}

enum Proofs {
    static func pair(environmentId: String, token: String, devicePublicKey: String) -> String {
        "melon-pair|\(environmentId)|\(sha256hex(token))|\(devicePublicKey)"
    }
    static func session(environmentId: String, deviceId: String, nonce: String) -> String {
        "melon-session|\(environmentId)|\(deviceId)|\(nonce)"
    }
    static func rotation(environmentId: String, newPublicKey: String) -> String {
        "melon-rotate|\(environmentId)|\(newPublicKey)"
    }

    static func verify(publicKey: String, message: String, signature: String) -> Bool {
        guard let raw = B64U.decode(publicKey), let sig = B64U.decode(signature),
              let k = try? Curve25519.Signing.PublicKey(rawRepresentation: raw) else { return false }
        return k.isValidSignature(sig, for: Data(message.utf8))
    }

    /// Lowercase hex SHA-256 of the raw (b64u-decoded) public key.
    static func fingerprint(publicKey: String) -> String? { B64U.decode(publicKey).map(sha256hex) }
}

/// The device's display name for pairing and Melon Cloud.
@MainActor enum DeviceInfo {
    static var name: String {
        #if canImport(UIKit) && !os(macOS)
        return UIDevice.current.name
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
