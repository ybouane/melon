import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import MelonKit
import Synchronization

// What MelonKit borrows from Android: the Keystore for secrets, OkHttp for Melon Cloud, NsdManager for finding servers,
// and the device's name. The Kotlin side of each is in surf/melon/mobile/settings.

enum PlatformSetup {
    private struct CloudValues: Decodable {
        var url: String
        var key: String
        var version: String
    }

    /// Before MelonKit is first used (`MelonServices()`).
    static func install() {
        MelonPlatform.secureValues = KeystoreValues()
        MelonPlatform.httpSender = { try await HostHTTP.send($0) }
        MelonPlatform.liveSocketOpener = { try await LiveSocket.open($0) }
        MelonPlatform.nearbySearch = NsdSearch.shared
        if let name = Bridge.sync("device.name") { MelonPlatform.deviceName = String(decoding: name, as: UTF8.self) }
        // The build's Melon Cloud (iOS's Info.plist values), unless a test switch named another one.
        if let data = Bridge.sync("cloud.config"), let cloud = try? JSONDecoder().decode(CloudValues.self, from: data), !cloud.url.isEmpty {
            setenv("MELON_CLOUD_URL", cloud.url, 0)
            setenv("MELON_CLOUD_BUILD_KEY", cloud.key, 0)
            setenv("MELON_CLOUD_VERSION", cloud.version, 0)
        }
    }

    static func register() {
        struct Online: Decodable { var online: Bool }
        Bridge.action("platform.network") { (p: Online) in MelonPlatform.networkChanged(online: p.online) }
        LiveSocket.register()
        NsdSearch.shared.register()
    }
}

/// Secrets encrypted with a key that never leaves the Android Keystore.
nonisolated struct KeystoreValues: MelonSecureValues {
    func value(for account: String) -> Data? { Bridge.sync("secure.get", Data(account.utf8)) }

    func setValue(_ data: Data?, for account: String) {
        struct Value: Encodable { var account: String; var value: String? }
        guard let params = try? JSONEncoder().encode(Value(account: account, value: data?.base64EncodedString())) else { return }
        _ = Bridge.sync("secure.set", params)
    }
}

/// Swift's own HTTP on Android has no usable certificate store; the app's OkHttp has the system's.
enum HostHTTP {
    private struct Request: Encodable {
        var method: String
        var url: String
        var headers: [String: String]
        var body: String?
        var timeoutMs: Int
    }

    private struct Response: Decodable {
        var status: Int
        var headers: [String: String]
        var body: String
        /// Where it was answered from, after redirects.
        var url: String?
    }

    static func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        guard let url = request.url?.absoluteURL else { throw URLError(.badURL) }
        let response: Response
        do {
            response = try await Bridge.ask("http.request", Request(
                method: request.httpMethod ?? "GET", url: url.absoluteString, headers: request.allHTTPHeaderFields ?? [:],
                body: request.httpBody?.base64EncodedString(), timeoutMs: Int(request.timeoutInterval * 1000)))
        } catch {
            throw URLError(.cannotConnectToHost)
        }
        guard let http = HTTPURLResponse(url: response.url.flatMap(URL.init(string:)) ?? url, statusCode: response.status, httpVersion: "HTTP/1.1", headerFields: response.headers)
        else { throw URLError(.badServerResponse) }
        return (Data(base64Encoded: response.body) ?? Data(), http)
    }
}

/// Melon Cloud's live socket over OkHttp: text frames telling the app what changed.
nonisolated final class LiveSocket: MelonSocket, Sendable {
    private struct State {
        var opening: CheckedContinuation<Void, Error>?
        var opened: Result<Void, Error>?
        var inbox: [MelonSocketMessage] = []
        var waiting: CheckedContinuation<MelonSocketMessage, Error>?
        var closed: (code: Int, reason: String)?
    }

    private static let all = Mutex<(next: Int, map: [Int: LiveSocket])>((1, [:]))
    private let state = Mutex(State())
    private let id: Int

    private init(id: Int) { self.id = id }

    @MainActor static func open(_ request: URLRequest) async throws -> any MelonSocket {
        struct Open: Encodable { var id: Int; var url: String; var headers: [String: String] }
        guard let url = request.url?.absoluteURL else { throw URLError(.badURL) }
        let socket = all.withLock { all in
            let s = LiveSocket(id: all.next)
            all.next += 1
            all.map[s.id] = s
            return s
        }
        Bridge.host("live.open", Open(id: socket.id, url: url.absoluteString, headers: request.allHTTPHeaderFields ?? [:]))
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    let ready: Result<Void, Error>? = socket.state.withLock { s in
                        if s.opened == nil { s.opening = c }
                        return s.opened
                    }
                    if let ready { c.resume(with: ready) }
                }
            } onCancel: {
                socket.shut(code: 1001, reason: nil)
            }
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw error
        }
        return socket
    }

    @MainActor static func register() {
        struct Event: Decodable { var id: Int; var kind: String; var text: String?; var code: Int? }
        Bridge.action("platform.live") { (e: Event) in
            guard let socket = all.withLock({ $0.map[e.id] }) else { return }
            switch e.kind {
            case "open": socket.finishOpening(.success(()))
            case "text": socket.received(.text(e.text ?? ""))
            default: socket.closed(code: e.code ?? 1006, reason: e.text ?? "")
            }
        }
    }

    private func finishOpening(_ result: Result<Void, Error>) {
        let waiter = state.withLock { s -> CheckedContinuation<Void, Error>? in
            guard s.opened == nil else { return nil }
            s.opened = result
            defer { s.opening = nil }
            return s.opening
        }
        waiter?.resume(with: result)
    }

    private func received(_ message: MelonSocketMessage) {
        let waiter = state.withLock { s -> CheckedContinuation<MelonSocketMessage, Error>? in
            guard let w = s.waiting else { s.inbox.append(message); return nil }
            s.waiting = nil
            return w
        }
        waiter?.resume(returning: message)
    }

    private func closed(code: Int, reason: String) {
        let waiter = state.withLock { s -> CheckedContinuation<MelonSocketMessage, Error>? in
            if s.closed == nil { s.closed = (code, reason) }
            defer { s.waiting = nil }
            return s.waiting
        }
        waiter?.resume(throwing: URLError(.networkConnectionLost))
        finishOpening(.failure(URLError(.networkConnectionLost)))
        _ = Self.all.withLock { $0.map.removeValue(forKey: id) }
    }

    /// The app only listens on this socket.
    func enqueue(_ data: Data, completion: @escaping @Sendable (Bool) -> Void) { completion(true) }

    func receiveMessage() async throws -> MelonSocketMessage {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { c in
                let now: Result<MelonSocketMessage, Error>? = state.withLock { s in
                    if !s.inbox.isEmpty { return .success(s.inbox.removeFirst()) }
                    if s.closed != nil { return .failure(URLError(.networkConnectionLost)) }
                    s.waiting = c
                    return nil
                }
                if let now { c.resume(with: now) }
            }
        } onCancel: {
            shut(code: 1001, reason: nil)
        }
    }

    func shut(code: Int, reason: String?) {
        struct Shut: Encodable, Sendable { var id: Int }
        let id = id
        Task { @MainActor in Bridge.host("live.shut", Shut(id: id)) }
        closed(code: code, reason: reason ?? "")
    }

    var closedCode: Int? { state.withLock { $0.closed?.code } }
    var closedReason: String? { state.withLock { $0.closed?.reason } }
}

/// NsdManager's finds, for MelonKit's `NearbyBrowser`.
final class NsdSearch: MelonNearbySearch {
    static let shared = NsdSearch()
    private var found: (@MainActor ([MelonNearbyService]) -> Void)?

    func start(found: @escaping @MainActor ([MelonNearbyService]) -> Void) {
        self.found = found
        Bridge.host("nearby.start")
    }

    func stop() {
        found = nil
        Bridge.host("nearby.stop")
    }

    func register() {
        struct Service: Decodable { var version: String; var sid: String; var host: String; var port: Int }
        struct Found: Decodable { var services: [Service] }
        Bridge.action("platform.nearby") { (p: Found) in
            self.found?(p.services.compactMap { s in
                UInt16(exactly: s.port).map { MelonNearbyService(version: s.version, sid: s.sid, host: s.host, port: $0) }
            })
        }
    }
}

/// iOS's RelativeDateTimeFormatter (short style), which this platform's Foundation lacks.
enum RelativeTime {
    static func string(_ date: Date) -> String {
        let interval = date.timeIntervalSinceNow
        let s = Int(abs(interval).rounded())
        let past = interval < 0
        if s < 60 { return past ? L("{count} sec. ago", ["count": s]) : L("in {count} sec.", ["count": s]) }
        if s < 3600 { return past ? L("{count} min. ago", ["count": s / 60]) : L("in {count} min.", ["count": s / 60]) }
        if s < 86400 { return past ? L("{count} hr. ago", ["count": s / 3600]) : L("in {count} hr.", ["count": s / 3600]) }
        if s < 7 * 86400 {
            return past ? LN(s / 86400, "{count} day ago", "{count} days ago") : LN(s / 86400, "in {count} day", "in {count} days")
        }
        if s < 30 * 86400 { return past ? L("{count} wk. ago", ["count": s / (7 * 86400)]) : L("in {count} wk.", ["count": s / (7 * 86400)]) }
        if s < 365 * 86400 { return past ? L("{count} mo. ago", ["count": s / (30 * 86400)]) : L("in {count} mo.", ["count": s / (30 * 86400)]) }
        return past ? L("{count} yr. ago", ["count": s / (365 * 86400)]) : L("in {count} yr.", ["count": s / (365 * 86400)])
    }
}
