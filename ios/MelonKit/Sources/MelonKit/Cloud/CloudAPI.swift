import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A refusal or failure from Melon Cloud.
struct CloudError: Error, LocalizedError, Sendable {
    var status: Int
    var code: String
    var message: String
    var errorDescription: String? { message }

    static let offline = CloudError(status: 0, code: "offline", message: "Melon Cloud can't be reached. Check your connection.")
    static var signedOut: CloudError { CloudError(status: 401, code: "signed_out", message: L("Sign in to Melon first.")) }

    /// The cloud refused this build (unknown version, bad signature, clock off), not the account: never a reason to sign out.
    var isBuildRefusal: Bool { status == 426 || ["client_unverified", "clock_skew", "invalid_build_signature", "unsupported_version"].contains(code) }

    var kitError: MelonKitError {
        switch code {
        case "offline": .offline(message)
        case "signed_out": .notSignedIn
        default: .server(code: code, message: message)
        }
    }
}

/// The signed-in Melon Cloud session (Keychain).
struct CloudTokens: Codable, Equatable, Sendable {
    var accessToken: String
    var refreshToken: String
    var expiresAt: Date
    var accountId: String
    var email: String
    var deviceId: String
}

/// JSON over HTTPS to Melon Cloud: build-signed requests, Bearer auth with one shared refresh, clock-skew retry.
actor CloudAPI {
    let config: CloudConfig
    let urlSession: URLSession
    private let store: SecureStore
    private(set) var tokens: CloudTokens?
    private var clockOffset: TimeInterval = 0
    private var refreshing: Task<String, Error>?
    /// Told when the session ends on its own (revoked elsewhere, reused refresh token).
    private var signedOutHandler: (@Sendable () -> Void)?

    init(config: CloudConfig, store: SecureStore, configuration: URLSessionConfiguration? = nil) {
        self.config = config
        self.store = store
        let c = configuration ?? URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20
        c.httpShouldSetCookies = false
        #if canImport(Darwin)
        c.waitsForConnectivity = false
        #endif
        urlSession = URLSession(configuration: c)
        tokens = store.codable(CloudTokens.self, "cloud-session")
    }

    func setSignedOutHandler(_ h: @escaping @Sendable () -> Void) { signedOutHandler = h }

    // MARK: Requests

    func request(_ method: String, _ path: String, body: JSON? = nil, auth: Bool = true) async throws -> JSON {
        do { return try await send(method, path, body: body, auth: auth, forceRefresh: false) }
        catch let e as CloudError where e.status == 401 && auth && e.code != "signed_out" {
            return try await send(method, path, body: body, auth: auth, forceRefresh: true)
        } catch let e as CloudError where e.code == "clock_skew" {
            return try await send(method, path, body: body, auth: auth, forceRefresh: false)   // clockOffset is now set
        }
    }

    private func send(_ method: String, _ path: String, body: JSON?, auth: Bool, forceRefresh: Bool) async throws -> JSON {
        guard let url = URL(string: path, relativeTo: config.baseURL) else { throw CloudError(status: 0, code: "bad_path", message: path) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Melon/\(config.version) (\(MelonPlatform.name == "ios" ? "iOS" : "Android"))", forHTTPHeaderField: "User-Agent")
        for (k, v) in buildHeaders(method: method, url: url) { req.setValue(v, forHTTPHeaderField: k) }
        if let body {
            req.httpBody = body.data()
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if auth { req.setValue("Bearer \(try await accessToken(forceRefresh: forceRefresh))", forHTTPHeaderField: "Authorization") }
        let data: Data, resp: URLResponse
        do {
            if let send = MelonPlatform.httpSender {
                req.timeoutInterval = 20
                (data, resp) = try await send(req)
            } else {
                (data, resp) = try await urlSession.data(for: req)
            }
        } catch { throw CloudError.offline }
        let http = resp as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        let json = data.isEmpty ? JSON.null : ((try? JSON.parse(data)) ?? .null)
        guard (200..<300).contains(status) else {
            let code = json["error"]?["code"]?.string ?? "http_\(status)"
            if code == "clock_skew", let d = http?.value(forHTTPHeaderField: "Date"), let server = Self.httpDate(d) {
                clockOffset = server.timeIntervalSinceNow
            }
            throw CloudError(status: status, code: code,
                             message: json["error"]?["message"]?.string ?? HTTPURLResponse.localizedString(forStatusCode: status).capitalized)
        }
        return json
    }

    /// The build proof headers for `method` + `url` (path without the query).
    func buildHeaders(method: String, url: URL) -> [String: String] {
        guard let key = config.buildKey, !key.isEmpty else { return [:] }
        let ts = Int((Date().timeIntervalSince1970 + clockOffset).rounded(.down))
        let path = URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedPath ?? url.path
        return ["X-Melon-Version": config.version, "X-Melon-Timestamp": String(ts),
                "X-Melon-Signature": cloudBuildSignature(key: key, version: config.version, timestamp: ts, method: method, path: path)]
    }

    /// Headers for a signed-in WebSocket upgrade (`/v1/sync/live`).
    func webSocketHeaders(url: URL) async throws -> [String: String] {
        var h = buildHeaders(method: "GET", url: url)
        h["Authorization"] = "Bearer \(try await accessToken(forceRefresh: false))"
        return h
    }

    func webSocketURL(_ path: String) -> URL? {
        guard var c = URLComponents(url: config.baseURL, resolvingAgainstBaseURL: false) else { return nil }
        c.scheme = c.scheme == "https" ? "wss" : "ws"
        c.path = path
        return c.url
    }

    func webSocket(_ path: String) async throws -> any MelonSocket {
        guard let url = webSocketURL(path) else { throw CloudError(status: 0, code: "bad_path", message: path) }
        var req = URLRequest(url: url)
        for (k, v) in try await webSocketHeaders(url: url) { req.setValue(v, forHTTPHeaderField: k) }
        if let open = MelonPlatform.liveSocketOpener { return try await open(req) }
        return urlSession.webSocketTask(with: req)
    }

    // MARK: Tokens

    func accessToken(forceRefresh: Bool) async throws -> String {
        guard let t = tokens else { throw CloudError.signedOut }
        if !forceRefresh, t.expiresAt.timeIntervalSinceNow > 60 { return t.accessToken }
        if let r = refreshing { return try await r.value }
        let task = Task<String, Error> { try await self.performRefresh(t) }
        refreshing = task
        defer { refreshing = nil }
        return try await task.value
    }

    private func performRefresh(_ t: CloudTokens) async throws -> String {
        do {
            let r = try await send("POST", "/v1/auth/refresh", body: ["refreshToken": .string(t.refreshToken)], auth: false, forceRefresh: false)
            try adopt(r)
            return tokens!.accessToken
        } catch let e as CloudError where (e.status == 401 || e.status == 403) && !e.isBuildRefusal {
            clear()       // revoked elsewhere or a reused refresh token (`token_reused`): this device is signed out
            signedOutHandler?()
            throw CloudError.signedOut
        }
    }

    /// Take a `Session` answer (`/v1/auth/verify`, `/v1/auth/refresh`).
    func adopt(_ r: JSON) throws {
        guard let access = r["accessToken"]?.string, let refresh = r["refreshToken"]?.string,
              let accountId = r["account"]?["id"]?.string, let deviceId = r["deviceId"]?.string else {
            throw CloudError(status: 0, code: "bad_response", message: L("Melon Cloud sent an unexpected answer."))
        }
        let t = CloudTokens(accessToken: access, refreshToken: refresh,
                            expiresAt: Date().addingTimeInterval(r["expiresIn"]?.number ?? 3600),
                            accountId: accountId, email: r["account"]?["email"]?.string ?? tokens?.email ?? "", deviceId: deviceId)
        tokens = t
        store.setCodable(t, for: "cloud-session")
    }

    func clear() {
        tokens = nil
        store.set(nil, for: "cloud-session")
    }

    static func httpDate(_ s: String) -> Date? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f.date(from: s)
    }
}
