import Foundation

/// Native WebSocket client for the Core bridge (PLAN.md §2.3). The native chrome (sidebar,
/// rail) reads Space/activity state through this, proving the architecture: chrome is SwiftUI,
/// logic lives in the Core. Request/response correlation by id; events delivered to a handler.
@MainActor
final class MelonClient: NSObject {
    private let url: URL
    private var task: URLSessionWebSocketTask?
    private var session: URLSession!
    private var nextId = 1
    private var pending: [Int: CheckedContinuation<Data, Error>] = [:]
    private var reconnectWork: DispatchWorkItem?

    /// Called when connection state changes.
    var onConnected: ((Bool) -> Void)?
    /// Called with (eventName, payloadData) for Core→view events.
    var onEvent: ((String, Data) -> Void)?

    init(port: Int? = nil) {
        // Match the Core's port (CoreProcess passes MELON_PORT, default 8787) so the client and server
        // always agree — overriding MELON_PORT (e.g. for an isolated dev instance) moves both.
        let resolved = port ?? Int(ProcessInfo.processInfo.environment["MELON_PORT"] ?? "") ?? 8787
        self.url = URL(string: "ws://127.0.0.1:\(resolved)")!
        super.init()
        self.session = URLSession(configuration: .default)
    }

    func connect() {
        let task = session.webSocketTask(with: url)
        self.task = task
        task.resume()
        receiveLoop()
        // Probe connectivity with a cheap call; success flips connected on.
        Task { [weak self] in
            do {
                _ = try await self?.callRaw("spaces.list", params: [:])
                self?.onConnected?(true)
            } catch {
                self?.scheduleReconnect()
            }
        }
    }

    private func scheduleReconnect() {
        onConnected?(false)
        reconnectWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.connect() }
        reconnectWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: work)
    }

    /// Invoke an RPC method, decoding the result into a Decodable type.
    func call<T: Decodable>(_ method: String, params: [String: Any] = [:], as type: T.Type) async throws -> T {
        let data = try await callRaw(method, params: params)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func callRaw(_ method: String, params: [String: Any]) async throws -> Data {
        guard let task else { throw URLError(.notConnectedToInternet) }
        let id = nextId; nextId += 1
        let frame: [String: Any] = ["t": "req", "id": id, "method": method, "params": params]
        let payload = try JSONSerialization.data(withJSONObject: frame)
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            pending[id] = cont
            task.send(.data(payload)) { [weak self] error in
                if let error {
                    Task { @MainActor in self?.pending[id]?.resume(throwing: error); self?.pending[id] = nil }
                }
            }
        }
    }

    private func receiveLoop() {
        task?.receive { [weak self] result in
            Task { @MainActor in
                guard let self else { return }
                switch result {
                case .failure:
                    self.scheduleReconnect()
                    return
                case .success(let message):
                    self.handle(message)
                    self.receiveLoop()
                }
            }
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        let data: Data
        switch message {
        case .string(let s): data = Data(s.utf8)
        case .data(let d): data = d
        @unknown default: return
        }
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let t = obj["t"] as? String else { return }
        switch t {
        case "res":
            guard let id = obj["id"] as? Int, let cont = pending[id] else { return }
            pending[id] = nil
            if (obj["ok"] as? Bool) == true {
                let result = obj["result"] ?? NSNull()
                let resultData = (try? JSONSerialization.data(withJSONObject: result, options: [.fragmentsAllowed])) ?? Data("null".utf8)
                cont.resume(returning: resultData)
            } else {
                let msg = (obj["error"] as? [String: Any])?["message"] as? String ?? "rpc error"
                cont.resume(throwing: NSError(domain: "Melon", code: -1, userInfo: [NSLocalizedDescriptionKey: msg]))
            }
        case "evt":
            if let event = obj["event"] as? String {
                let payload = obj["payload"] ?? NSNull()
                let payloadData = (try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed])) ?? Data()
                onEvent?(event, payloadData)
            }
        default:
            break
        }
    }
}
