import CryptoKit
import Foundation
import Security

/// Where Melon Cloud lives and the key its announcements are signed with (see melon-cloud/docs/PROTOCOL.md). Both come
/// from the app's Info.plist (`MelonCloudURL`, `MelonCloudPublicKey`); `MELON_CLOUD_URL` / `MELON_CLOUD_PUBKEY` override
/// them for development. With no URL configured every cloud feature stays off.
enum CloudConfig {
    static var baseURL: URL? {
        let env = ProcessInfo.processInfo.environment["MELON_CLOUD_URL"]
        let plist = Bundle.main.object(forInfoDictionaryKey: "MelonCloudURL") as? String
        guard let s = (env ?? plist)?.trimmingCharacters(in: .whitespaces), !s.isEmpty, let u = URL(string: s),
              u.scheme == "https" || (u.scheme == "http" && ["127.0.0.1", "localhost"].contains(u.host ?? "")) else { return nil }
        return u
    }

    /// The pinned Ed25519 key for signed announcements. The app never trusts a key the server hands it.
    static var signingKey: Curve25519.Signing.PublicKey? {
        let s = ProcessInfo.processInfo.environment["MELON_CLOUD_PUBKEY"]
            ?? Bundle.main.object(forInfoDictionaryKey: "MelonCloudPublicKey") as? String
        guard let s, let raw = Data(base64Encoded: s) else { return nil }
        return try? Curve25519.Signing.PublicKey(rawRepresentation: raw)
    }

    static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0" }
    static var channel: String { Bundle.main.object(forInfoDictionaryKey: "MelonChannel") as? String ?? "stable" }
    static var deviceName: String { Host.current().localizedName ?? "Melon" }
}

struct CloudError: LocalizedError {
    var status: Int
    var code: String
    var message: String
    var errorDescription: String? { message }
    static let offline = CloudError(status: 0, code: "offline", message: "Melon Cloud can't be reached. Check your connection.")
    static let notConfigured = CloudError(status: 0, code: "not_configured", message: "Melon Cloud isn't set up in this build.")
}

/// JSON over HTTPS to Melon Cloud. Signed-in calls carry the account's access token and refresh it once on a 401.
@MainActor
final class CloudClient {
    static let shared = CloudClient()
    let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20
        c.httpShouldSetCookies = false
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()
    /// Supplies (and refreshes) the bearer token; set by `CloudAccount`.
    var tokenProvider: ((_ forceRefresh: Bool) async throws -> String)?

    func call(_ method: String, _ path: String, body: [String: Any]? = nil, auth: Bool = false) async throws -> Data {
        do { return try await send(method, path, body: body, auth: auth, refreshed: false) }
        catch let e as CloudError where e.status == 401 && auth {
            return try await send(method, path, body: body, auth: auth, refreshed: true)
        }
    }

    func json(_ method: String, _ path: String, body: [String: Any]? = nil, auth: Bool = false) async throws -> [String: Any] {
        let data = try await call(method, path, body: body, auth: auth)
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func send(_ method: String, _ path: String, body: [String: Any]?, auth: Bool, refreshed: Bool) async throws -> Data {
        guard let base = CloudConfig.baseURL, let url = URL(string: path, relativeTo: base) else { throw CloudError.notConfigured }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Melon/\(CloudConfig.appVersion) (macOS)", forHTTPHeaderField: "User-Agent")
        if let body {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if auth {
            guard let provider = tokenProvider else { throw CloudError(status: 401, code: "signed_out", message: "Sign in to Melon first.") }
            req.setValue("Bearer \(try await provider(refreshed))", forHTTPHeaderField: "Authorization")
        }
        let data: Data, resp: URLResponse
        do { (data, resp) = try await session.data(for: req) } catch { throw CloudError.offline }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let err = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? [String: Any]
            throw CloudError(status: status, code: err?["code"] as? String ?? "http_\(status)",
                             message: err?["message"] as? String ?? HTTPURLResponse.localizedString(forStatusCode: status).capitalized)
        }
        return data
    }

    /// A WebSocket to `path` authorised with the access token.
    func webSocket(_ path: String) async throws -> URLSessionWebSocketTask {
        guard let base = CloudConfig.baseURL, var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw CloudError.notConfigured
        }
        comps.scheme = comps.scheme == "https" ? "wss" : "ws"
        comps.path = path
        guard let url = comps.url, let provider = tokenProvider else { throw CloudError.notConfigured }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(try await provider(false))", forHTTPHeaderField: "Authorization")
        return session.webSocketTask(with: req)
    }
}

/// The signed-in session, kept in the Keychain (a 0600 file under `MELON_MOCK_KEYCHAIN`, for isolated test runs).
struct CloudSession: Codable, Equatable {
    var accessToken: String
    var refreshToken: String
    var expiresAt: Date
    var accountId: String
    var email: String
    var deviceId: String
}

enum CloudSessionStore {
    private static let service = "com.melon.cloud"
    private static let account = "session"
    private static var mock: Bool { ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" }
    private static var mockFile: URL { AppPaths.support.appendingPathComponent("cloud/session.json") }

    static func load() -> CloudSession? {
        let data: Data?
        if mock { data = try? Data(contentsOf: mockFile) }
        else {
            var q = base(); q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            data = SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
        }
        return data.flatMap { try? JSONDecoder().decode(CloudSession.self, from: $0) }
    }

    static func save(_ s: CloudSession?) {
        guard let s, let data = try? JSONEncoder().encode(s) else {
            if mock { try? FileManager.default.removeItem(at: mockFile) } else { SecItemDelete(base() as CFDictionary) }
            return
        }
        if mock {
            try? FileManager.default.createDirectory(at: mockFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: mockFile, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: mockFile.path)
            return
        }
        var add = base()
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
            SecItemUpdate(base() as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        }
    }

    private static func base() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }
}
