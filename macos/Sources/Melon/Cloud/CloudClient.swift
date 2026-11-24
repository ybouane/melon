import CryptoKit
import Foundation
import Security

/// Where Melon Cloud lives, the key its announcements are signed with and this version's build key. An official build (`MELON_OFFICIAL=1 tooling/build-app.sh`) puts them in Info.plist
/// (`MelonCloudURL`, `MelonCloudPublicKey`, `MelonCloudBuildKey`); `MELON_CLOUD_URL` / `MELON_CLOUD_PUBKEY` /
/// `MELON_CLOUD_BUILD_KEY` override them for development. A self-build has none of them, and without a URL and a build
/// key every cloud feature stays off: `baseURL` is nil, which every caller checks before touching the network.
enum CloudConfig {
    static var enabled: Bool { baseURL != nil }

    static var baseURL: URL? {
        guard buildKey != nil else { return nil }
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

    /// Proves requests come from an official build of `appVersion` (HMAC key, never sent). One per version; it isn't
    /// secret from someone who unpacks the app, only absent from this repository.
    static var buildKey: String? {
        let s = ProcessInfo.processInfo.environment["MELON_CLOUD_BUILD_KEY"]
            ?? Bundle.main.object(forInfoDictionaryKey: "MelonCloudBuildKey") as? String
        guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), s.count >= 32 else { return nil }
        return s
    }

    static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0" }
    /// Which releases this Mac updates to: "stable" (prod releases, the default) or "dev" (dev builds too; a dev Mac is
    /// offered the newest of dev and stable). Opt in with `defaults write surf.melon.browser MelonUpdateChannel dev`
    /// (or MELON_UPDATE_CHANNEL=dev); read at every check, so no restart is needed.
    static var updateChannel: String {
        let raw = ProcessInfo.processInfo.environment["MELON_UPDATE_CHANNEL"]
            ?? UserDefaults.standard.string(forKey: "MelonUpdateChannel") ?? ""
        switch raw.trimmingCharacters(in: .whitespaces).lowercased() {
        case "dev", "beta": return "dev"
        default: return "stable"
        }
    }
    static var channel: String { updateChannel }
    /// The Melon Server version this app bundles and its Core runs as (remote hosts are pinned to it).
    static var serverVersion: String? { Bundle.main.object(forInfoDictionaryKey: "MelonServerVersion") as? String }
    /// "Melon 0.9.0" (old-format versions are shown whole).
    static var shortVersionLine: String { "Melon \(MelonVersion(appVersion)?.melonString ?? appVersion)" }
    /// "Melon 0.9.0 · Chromium 158.0.8127.36" (old-format versions are shown whole).
    static var versionLine: String {
        guard let v = MelonVersion(appVersion), v.melon != nil, let c = v.chromiumString else { return "Melon \(appVersion)" }
        return "Melon \(v.melonString) · Chromium \(c)"
    }
    static var deviceName: String { Host.current().localizedName ?? "Melon" }
}

struct CloudError: LocalizedError {
    var status: Int
    var code: String
    var message: String
    var errorDescription: String? { message }
    static let offline = CloudError(status: 0, code: "offline", message: "Melon Cloud can't be reached. Check your connection.")
    static let notConfigured = CloudError(status: 0, code: "not_configured", message: "Melon Cloud isn't set up in this build.")

    /// The cloud refused this build (unknown version, bad signature, clock off), not the account: never a reason to
    /// sign out or refresh the token.
    var isBuildRefusal: Bool { status == 426 || ["client_unverified", "clock_skew", "invalid_build_signature"].contains(code) }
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
    /// Server clock minus ours, learnt from a `clock_skew` refusal, so a Mac whose clock is off still signs acceptably.
    private var clockOffset: TimeInterval = 0

    /// `progress` hears how much of the body has gone up (0…1), for uploads worth showing.
    func call(_ method: String, _ path: String, body: [String: Any]? = nil, auth: Bool = false,
              progress: (@MainActor (Double) -> Void)? = nil) async throws -> Data {
        do { return try await send(method, path, body: body, auth: auth, refreshed: false, progress: progress) }
        catch let e as CloudError where e.status == 401 && auth {
            return try await send(method, path, body: body, auth: auth, refreshed: true, progress: progress)
        } catch let e as CloudError where e.code == "clock_skew" {
            return try await send(method, path, body: body, auth: auth, refreshed: false, progress: progress)   // clockOffset is now set
        }
    }

    func json(_ method: String, _ path: String, body: [String: Any]? = nil, auth: Bool = false,
              progress: (@MainActor (Double) -> Void)? = nil) async throws -> [String: Any] {
        let data = try await call(method, path, body: body, auth: auth, progress: progress)
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func send(_ method: String, _ path: String, body: [String: Any]?, auth: Bool, refreshed: Bool,
                      progress: (@MainActor (Double) -> Void)? = nil) async throws -> Data {
        guard let base = CloudConfig.baseURL, let url = URL(string: path, relativeTo: base) else { throw CloudError.notConfigured }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Melon/\(CloudConfig.appVersion) (macOS)", forHTTPHeaderField: "User-Agent")
        sign(&req, method: method)
        let payload = try body.map { b -> Data in
            guard let d = SafeJSON.data(b) else { throw CloudError(status: 0, code: "bad_body", message: "\(path): the request body isn't JSON") }
            return d
        }
        if payload != nil { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if progress == nil { req.httpBody = payload }
        if auth {
            guard let provider = tokenProvider else { throw CloudError(status: 401, code: "signed_out", message: "Sign in to Melon first.") }
            req.setValue("Bearer \(try await provider(refreshed))", forHTTPHeaderField: "Authorization")
        }
        let data: Data, resp: URLResponse
        do {
            if let progress, let payload {
                (data, resp) = try await session.upload(for: req, from: payload, delegate: UploadProgress(progress))
            } else {
                (data, resp) = try await session.data(for: req)
            }
        } catch { throw CloudError.offline }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let err = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? [String: Any]
            if err?["code"] as? String == "clock_skew", let d = (resp as? HTTPURLResponse)?.value(forHTTPHeaderField: "Date"),
               let server = Self.httpDate.date(from: d) {
                clockOffset = server.timeIntervalSinceNow
            }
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
        sign(&req, method: "GET")
        return session.webSocketTask(with: req)
    }

    /// The build proof on every request and WebSocket upgrade:
    /// hex HMAC-SHA256(buildKey, "<version>\n<unix seconds>\n<METHOD>\n<path without query>").
    private func sign(_ req: inout URLRequest, method: String) {
        guard let key = CloudConfig.buildKey, let url = req.url else { return }
        let version = CloudConfig.appVersion
        let ts = String(Int((Date().timeIntervalSince1970 + clockOffset).rounded(.down)))
        let path = URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedPath ?? url.path
        let mac = HMAC<SHA256>.authenticationCode(for: Data("\(version)\n\(ts)\n\(method.uppercased())\n\(path)".utf8),
                                                  using: SymmetricKey(data: Data(key.utf8)))
        req.setValue(version, forHTTPHeaderField: "X-Melon-Version")
        req.setValue(ts, forHTTPHeaderField: "X-Melon-Timestamp")
        req.setValue(mac.map { String(format: "%02x", $0) }.joined(), forHTTPHeaderField: "X-Melon-Signature")
    }

    private static let httpDate: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f
    }()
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
    private static let service = "surf.melon.cloud"
    private static var renamed = false
    private static let account = "session"
    private static var mock: Bool { ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" }
    private static var mockFile: URL { AppPaths.support.appendingPathComponent("cloud/session.json") }

    static func load() -> CloudSession? {
        let data: Data?
        if mock { data = try? Data(contentsOf: mockFile) }
        else {
            if !renamed { renamed = true; KeychainRename.move(from: "com.melon.cloud", to: service) }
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

/// Passes on how much of a request body has been sent.
private final class UploadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @MainActor (Double) -> Void
    init(_ report: @escaping @MainActor (Double) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64,
                    totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        let f = min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend))
        Task { @MainActor [report] in report(f) }
    }
}
