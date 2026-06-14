import Foundation

/// Native client for the Core bridge (PLAN.md §2.3). The native chrome (sidebar, rail) reads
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
        let payloadData = (try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed])) ?? Data()
        onEvent?(event, payloadData)
    }

    /// Invoke an RPC method, decoding the result into a Decodable type.
    func call<T: Decodable>(_ method: String, params: [String: Any] = [:], as type: T.Type) async throws -> T {
        let data = try await callRaw(method, params: params)
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// Invoke an RPC method, returning the raw `result` JSON bytes.
    func callRaw(_ method: String, params: [String: Any] = [:]) async throws -> Data {
        let reqBody = try JSONSerialization.data(withJSONObject: ["method": method, "params": params])
        guard let resp = await CoreSocket.request(method: "POST", path: "/__melon/rpc", contentType: "application/json", body: reqBody) else {
            throw NSError(domain: "Melon", code: -1, userInfo: [NSLocalizedDescriptionKey: "core unreachable"])
        }
        guard let obj = try? JSONSerialization.jsonObject(with: resp.body) as? [String: Any] else {
            throw NSError(domain: "Melon", code: -1, userInfo: [NSLocalizedDescriptionKey: "bad rpc response"])
        }
        if (obj["ok"] as? Bool) == true {
            let result = obj["result"] ?? NSNull()
            return (try? JSONSerialization.data(withJSONObject: result, options: [.fragmentsAllowed])) ?? Data("null".utf8)
        }
        let msg = (obj["error"] as? [String: Any])?["message"] as? String ?? "rpc error"
        throw NSError(domain: "Melon", code: -1, userInfo: [NSLocalizedDescriptionKey: msg])
    }
}
