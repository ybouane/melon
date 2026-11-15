import Foundation
import Network
import Synchronization

/// The relay route, like the Core's `RelayDialer`: a loopback TCP listener whose every connection becomes one
/// `wss://<cloud>/v1/connect/dial/<environmentId>` WebSocket carrying the raw bytes both ways (binary messages ≤ 1 MB;
/// a text message ends the stream). The Core's own TLS runs end to end through it, so the relay sees only ciphertext
/// and the phone pins the Core's certificate exactly as on a direct route.
final class RelayBridge: Sendable {
    typealias Headers = @Sendable (URL) async throws -> [String: String]

    let dialURL: URL
    let port: UInt16
    private let listener: NWListener
    private let headers: Headers
    private let urlSession: URLSession
    private let queue = DispatchQueue(label: "melon.relay-bridge")
    private let live = Mutex<[ObjectIdentifier: Pipe]>([:])
    /// The last close code the relay sent (4401 revoked, 4404 environment offline, …).
    let lastClose = Mutex<Int?>(nil)

    private init(dialURL: URL, listener: NWListener, port: UInt16, headers: @escaping Headers) {
        self.dialURL = dialURL
        self.listener = listener
        self.port = port
        self.headers = headers
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        urlSession = URLSession(configuration: c)
    }

    static func isDialURL(_ s: String) -> Bool {
        guard let u = URL(string: s), u.scheme == "wss" || u.scheme == "ws" else { return false }
        return u.path.hasPrefix("/v1/connect/dial/")
    }

    static func start(dialURL: URL, headers: @escaping Headers) async throws -> RelayBridge {
        if dialURL.scheme != "wss", !Endpoint.isLoopback(dialURL) {
            throw MelonKitError.noAccess("Refusing a relay over plain ws://.")
        }
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        params.allowLocalEndpointReuse = true
        let listener = try NWListener(using: params)
        let q = DispatchQueue(label: "melon.relay-listener")
        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let once = Mutex(false)
            listener.stateUpdateHandler = { st in
                let first: Bool = once.withLock { done in
                    switch st {
                    case .ready, .failed, .cancelled: if done { return false }; done = true; return true
                    default: return false
                    }
                }
                guard first else { return }
                switch st {
                case .ready: cont.resume(returning: listener.port?.rawValue ?? 0)
                case .failed(let e): cont.resume(throwing: MelonKitError.offline("Relay bridge failed: \(e.localizedDescription)"))
                default: cont.resume(throwing: MelonKitError.offline("Relay bridge closed."))
                }
            }
            listener.newConnectionHandler = { _ in }   // replaced below once the bridge exists
            listener.start(queue: q)
        }
        let bridge = RelayBridge(dialURL: dialURL, listener: listener, port: port, headers: headers)
        listener.newConnectionHandler = { [weak bridge] conn in
            guard let bridge else { conn.cancel(); return }
            bridge.accept(conn)
        }
        return bridge
    }

    func stop() {
        listener.cancel()
        let pipes = live.withLock { p in defer { p = [:] }; return Array(p.values) }
        for p in pipes { p.close() }
        urlSession.invalidateAndCancel()
    }

    private func accept(_ conn: NWConnection) {
        let pipe = Pipe(conn: conn, bridge: self)
        live.withLock { $0[ObjectIdentifier(pipe)] = pipe }
        conn.start(queue: queue)
        Task {
            do {
                var req = URLRequest(url: dialURL)
                for (k, v) in try await headers(dialURL) { req.setValue(v, forHTTPHeaderField: k) }
                let ws = urlSession.webSocketTask(with: req)
                ws.maximumMessageSize = 4 << 20
                pipe.attach(ws)
                ws.resume()
            } catch {
                pipe.close()
            }
        }
    }

    fileprivate func ended(_ pipe: Pipe) { _ = live.withLock { $0.removeValue(forKey: ObjectIdentifier(pipe)) } }

    /// One loopback connection ⇄ one dial WebSocket. TCP reads wait for the previous WS send (backpressure).
    fileprivate final class Pipe: Sendable {
        let conn: NWConnection
        weak let bridge: RelayBridge?
        private let ws = Mutex<URLSessionWebSocketTask?>(nil)
        private let closed = Mutex(false)

        init(conn: NWConnection, bridge: RelayBridge) { self.conn = conn; self.bridge = bridge }

        func attach(_ task: URLSessionWebSocketTask) {
            ws.withLock { $0 = task }
            if closed.withLock({ $0 }) { task.cancel(); return }
            pumpUp(task)
            pumpDown(task)
        }

        /// Loopback → relay.
        private func pumpUp(_ task: URLSessionWebSocketTask) {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [self] data, _, complete, error in
                if let data, !data.isEmpty {
                    task.send(.data(data)) { [self] err in
                        if err != nil { close(); return }
                        if complete || error != nil { close() } else { pumpUp(task) }
                    }
                } else if complete || error != nil {
                    close()
                } else {
                    pumpUp(task)
                }
            }
        }

        /// Relay → loopback.
        private func pumpDown(_ task: URLSessionWebSocketTask) {
            task.receive { [self] result in
                switch result {
                case .success(.data(let d)):
                    conn.send(content: d, completion: .contentProcessed { [self] err in
                        if err != nil { close() } else { pumpDown(task) }
                    })
                case .success:
                    close()                         // a text message ends the stream
                case .failure:
                    if task.closeCode != .invalid { bridge?.lastClose.withLock { $0 = task.closeCode.rawValue } }
                    close()
                }
            }
        }

        func close() {
            let first = closed.withLock { c in defer { c = true }; return !c }
            guard first else { return }
            ws.withLock { $0 }?.cancel(with: .normalClosure, reason: nil)
            conn.cancel()
            bridge?.ended(self)
        }
    }
}
