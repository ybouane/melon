import Foundation

/// Native client for the Core bridge. The native chrome (sidebar, rail) reads
/// Space/activity state through this, proving the architecture: chrome is SwiftUI, logic lives in
/// the Core. PORTLESS: talks to the Core over its unix socket via the shared framing protocol
/// (`POST /__melon/rpc` for calls, the `GET /__melon/events` downlink for Core→view events), so the
/// native shell needs no TCP port. Auto-reconnects the downlink.
@MainActor
final class MelonClient: NSObject {
    private var stream: CoreSocket.EventStream?
    private var reconnectWork: DispatchWorkItem?
    private var closed = false

    /// Called when the event downlink connects/drops.
    var onConnected: ((Bool) -> Void)?
    /// Called with (eventName, payloadData) for Core→view events.
    var onEvent: ((String, Data) -> Void)?

    override init() { super.init() }

    func connect() {
        closed = false
        openDownlink()
    }

    func close() {
        closed = true
        reconnectWork?.cancel()
        stream?.cancel()
        stream = nil
    }

    private func openDownlink() {
        stream = CoreSocket.streamEvents(
            onState: { [weak self] up in
                guard let self else { return }
                self.onConnected?(up)
                if !up { self.scheduleReconnect() }
            },
            onLine: { [weak self] data in self?.handleFrame(data) })
    }

    private func scheduleReconnect() {
        if closed { return }
        reconnectWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.openDownlink() }
        reconnectWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: work)
    }

    private func handleFrame(_ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["t"] as? String) == "evt", let event = obj["event"] as? String else { return }
        let payload = obj["payload"] ?? NSNull()
        let payloadData = SafeJSON.data(payload, options: [.fragmentsAllowed]) ?? Data()
        onEvent?(event, payloadData)
    }

    /// Methods that legitimately run long (agent turns, installs, clones, remote connects); they get a
    /// longer idle timeout than the default.
    private static let longMethodPrefixes = ["agents.", "ssh.", "remote.", "git.clone", "extensions.", "search.", "browser."]
    static func defaultTimeout(for method: String) -> TimeInterval {
        longMethodPrefixes.contains { method.hasPrefix($0) } ? 180 : 30
    }

    /// Invoke an RPC method, decoding the result into a Decodable type.
    func call<T: Decodable>(_ method: String, params: [String: Any] = [:], timeout: TimeInterval? = nil, as type: T.Type) async throws -> T {
        let data = try await callRaw(method, params: params, timeout: timeout)
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw RPCError.badResponse("\(method): \(error.localizedDescription)") }
    }

    /// Like `call` but logs a failure and returns nil (for fire-and-forget / best-effort calls).
    func tryCall<T: Decodable>(_ method: String, params: [String: Any] = [:], as type: T.Type) async -> T? {
        await Log.attemptAsync("rpc \(method)") { try await self.call(method, params: params, as: type) }
    }
    /// Like `callRaw` but logs a failure and returns nil.
    func tryRaw(_ method: String, params: [String: Any] = [:]) async -> Data? {
        await Log.attemptAsync("rpc \(method)") { try await self.callRaw(method, params: params) }
    }

    /// Invoke an RPC method, returning the raw `result` JSON bytes. Throws a typed `RPCError`.
    func callRaw(_ method: String, params: [String: Any] = [:], timeout: TimeInterval? = nil) async throws -> Data {
        guard let reqBody = SafeJSON.data(["method": method, "params": params] as [String: Any]) else {
            throw NSError(domain: "Melon.RPC", code: 2, userInfo: [NSLocalizedDescriptionKey: L10n.t("{method}: parameters aren't JSON", ["method": method])])
        }
        let t = timeout ?? Self.defaultTimeout(for: method)
        let resp: CoreSocket.Response
        switch await CoreSocket.requestResult(method: "POST", path: "/__melon/rpc", contentType: "application/json", body: reqBody, timeout: t) {
        case .success(let r): resp = r
        case .failure(.timeout): throw RPCError.timeout(method: method, seconds: t)
        case .failure(.disconnected): throw RPCError.disconnected
        case .failure(.io): throw RPCError.disconnected
        }
        guard let obj = try? JSONSerialization.jsonObject(with: resp.body) as? [String: Any] else {
            throw RPCError.badResponse(L10n.t("{method}: HTTP {status}, unparseable body", ["method": method, "status": resp.status]))
        }
        if (obj["ok"] as? Bool) == true {
            let result = obj["result"] ?? NSNull()
            return SafeJSON.data(result, options: [.fragmentsAllowed]) ?? Data("null".utf8)
        }
        let err = obj["error"] as? [String: Any]
        throw RPCError.server(code: err?["code"].map { "\($0)" } ?? "error", message: err?["message"] as? String ?? L10n.t("rpc error"))
    }
}

/// Typed failure of a Core RPC call — never a silent hang: every call is bounded by a timeout.
enum RPCError: LocalizedError {
    case timeout(method: String, seconds: TimeInterval)
    case disconnected
    case server(code: String, message: String)
    case badResponse(String)

    var errorDescription: String? {
        switch self {
        case .timeout(let m, let s): return L10n.t("Core did not answer {m} within {Int}s", ["m": m, "Int": Int(s)])
        case .disconnected: return L10n.t("Core is unreachable")
        case .server(_, let msg): return msg
        case .badResponse(let d): return L10n.t("Bad response from Core ({d})", ["d": d])
        }
    }
}
