import Foundation
import Synchronization

/// What the phone keeps about one paired environment (a Core): its pinned identity, this device's id there, how to
/// reach it, and where its event stream was left (for `resumeFromSeq`).
struct EnvironmentRecord: Codable, Equatable, Sendable {
    var environmentId: String
    var name: String?
    /// Pinned environment key fingerprint (follows signed rotations).
    var fingerprint: String
    /// Pinned TLS certificate (DER SHA-256) when a route doesn't carry its own.
    var tlsFingerprint: String?
    var deviceId: String
    var routes: [Route]
    var lastGoodRoute: String?
    var lastSeq: Int?
    var epoch: String?
}

/// A raw stream frame for one PTY, numbered in arrival order so a re-attach can drop what its scrollback already holds.
enum StreamFrame: Sendable {
    case data(String)
    case close
}

/// Fans the link's events and stream frames out to subscribers. Frames of streams nobody claimed yet are kept briefly
/// (bounded), so output that arrives between an RPC answer and the caller registering isn't lost.
final class EventHub: Sendable {
    typealias StreamHandler = @Sendable (_ seq: Int, _ frame: StreamFrame) -> Void

    private struct State {
        var subs: [UUID: AsyncStream<RemoteEvent>.Continuation] = [:]
        var streams: [String: [UUID: StreamHandler]] = [:]
        var unclaimed: [String: [(Int, StreamFrame, Int)]] = [:]   // streamId → (seq, frame, bytes)
        var unclaimedOrder: [String] = []
        var reconnectHandlers: [UUID: @Sendable () -> Void] = [:]
        var frameSeq = 0
    }

    private let state = Mutex(State())
    private static let unclaimedStreams = 16
    private static let unclaimedBytes = 256 * 1024

    func subscribe() -> AsyncStream<RemoteEvent> {
        let (stream, cont) = AsyncStream<RemoteEvent>.makeStream(bufferingPolicy: .bufferingNewest(2048))
        let id = UUID()
        state.withLock { $0.subs[id] = cont }
        cont.onTermination = { [weak self] _ in _ = self?.state.withLock { $0.subs.removeValue(forKey: id) } }
        return stream
    }

    func emit(_ e: RemoteEvent) {
        let subs = state.withLock { Array($0.subs.values) }
        for s in subs { s.yield(e) }
    }

    /// The number of the last frame seen: a mark taken when an RPC answer arrives.
    var frameMark: Int { state.withLock { $0.frameSeq } }

    func frame(streamId: String, _ f: StreamFrame, bytes: Int) {
        let (handlers, seq): ([StreamHandler], Int) = state.withLock { s in
            s.frameSeq += 1
            let seq = s.frameSeq
            if let hs = s.streams[streamId], !hs.isEmpty { return (Array(hs.values), seq) }
            if s.unclaimed[streamId] == nil {
                s.unclaimedOrder.append(streamId)
                if s.unclaimedOrder.count > Self.unclaimedStreams { s.unclaimed[s.unclaimedOrder.removeFirst()] = nil }
            }
            var q = s.unclaimed[streamId] ?? []
            q.append((seq, f, bytes))
            var total = q.reduce(0) { $0 + $1.2 }
            while total > Self.unclaimedBytes, !q.isEmpty { total -= q.removeFirst().2 }
            s.unclaimed[streamId] = q
            return ([], seq)
        }
        for h in handlers { h(seq, f) }
    }

    /// Add a handler for a stream (several views may watch one PTY) and replay its unclaimed frames after `mark`.
    func claim(_ streamId: String, after mark: Int, handler: @escaping StreamHandler) -> UUID {
        let token = UUID()
        let replay: [(Int, StreamFrame, Int)] = state.withLock { s in
            s.streams[streamId, default: [:]][token] = handler
            s.unclaimedOrder.removeAll { $0 == streamId }
            return s.unclaimed.removeValue(forKey: streamId) ?? []
        }
        for (seq, f, _) in replay where seq > mark { handler(seq, f) }
        return token
    }

    func release(_ streamId: String, _ token: UUID) {
        state.withLock { s in
            s.streams[streamId]?[token] = nil
            if s.streams[streamId]?.isEmpty == true { s.streams[streamId] = nil }
        }
    }

    func onReconnect(_ h: @escaping @Sendable () -> Void) -> UUID {
        let id = UUID()
        state.withLock { $0.reconnectHandlers[id] = h }
        return id
    }

    func removeReconnect(_ id: UUID) { _ = state.withLock { $0.reconnectHandlers.removeValue(forKey: id) } }

    func reconnected() {
        let hs = state.withLock { Array($0.reconnectHandlers.values) }
        for h in hs { h() }
    }

    func finishAll() {
        let subs = state.withLock { s in defer { s.subs = [:] }; return Array(s.subs.values) }
        for s in subs { s.finish() }
    }
}

/// Turns a route into a usable endpoint (starting a relay bridge for relay routes).
struct EndpointResolver: Sendable {
    /// Bearer + build-signature headers for the Melon Cloud dial WebSocket; nil when there's no cloud session.
    var relayHeaders: RelayBridge.Headers?

    func endpoint(for route: Route, tlsFallback: String?) async throws -> Endpoint {
        let pin = route.tlsFingerprint ?? tlsFallback
        if route.kind == .relay {
            guard let relayHeaders else { throw MelonKitError.notSignedIn }
            guard let dial = URL(string: route.url), RelayBridge.isDialURL(route.url) else {
                throw MelonKitError.protocolError("Not a relay route: \(route.url)")
            }
            guard pin?.isEmpty == false else { throw MelonKitError.noAccess("The relay route has no pinned certificate.") }
            let bridge = try await RelayBridge.start(dialURL: dial, headers: relayHeaders)
            do {
                return try Endpoint(base: URL(string: "https://127.0.0.1:\(bridge.port)")!, pin: pin, route: route, bridge: bridge)
            } catch {
                bridge.stop()
                throw error
            }
        }
        guard let u = URL(string: route.url), u.scheme == "http" || u.scheme == "https" else {
            throw MelonKitError.protocolError("Not a route URL: \(route.url)")
        }
        return try Endpoint(base: u, pin: u.scheme == "https" ? pin : nil, route: route)
    }
}

enum LinkState: Equatable, Sendable {
    case connecting
    case connected(Route.Kind)
    case offline(String)
    case revoked
    case identityMismatch
}

/// One environment's link: route selection, identity pinning, device-key session, the `/v1/ws` socket with RPC,
/// sequenced events, stream frames, heartbeats, session renewal and reconnect with backoff.
actor ConnectionCore {
    private(set) var record: EnvironmentRecord
    let device: DeviceKey
    let hub: EventHub
    let resolver: EndpointResolver
    let clientName: String
    private let onState: @Sendable (LinkState) -> Void
    private let onRecord: @Sendable (EnvironmentRecord) -> Void

    private struct Link {
        let ws: URLSessionWebSocketTask
        let endpoint: Endpoint
        var token: String
        var expiresAt: Double
        let generation: Int
        var tasks: [Task<Void, Never>] = []
    }

    private var link: Link?
    private var connecting: Task<Void, Error>?
    private var retry: Task<Void, Never>?
    private var attempt = 0
    private var closed = false
    private var revoked = false
    private var generation = 0
    private var everConnected = false
    private var lastHeard = Date()
    private var denied = Set<String>()
    private var pending: [Int: CheckedContinuation<(JSON, Int), Error>] = [:]
    private var timers: [Int: Task<Void, Never>] = [:]
    private var nextId = 1
    private(set) var state: LinkState = .offline("Not connected")

    /// Direct routes get this long to answer before the next route is tried.
    static let directTimeout: TimeInterval = 2.5
    static let relayTimeout: TimeInterval = 12

    init(record: EnvironmentRecord, device: DeviceKey, hub: EventHub, resolver: EndpointResolver, clientName: String = "Melon iOS",
         onState: @escaping @Sendable (LinkState) -> Void, onRecord: @escaping @Sendable (EnvironmentRecord) -> Void) {
        self.record = record
        self.device = device
        self.hub = hub
        self.resolver = resolver
        self.clientName = clientName
        self.onState = onState
        self.onRecord = onRecord
    }

    var isConnected: Bool { link != nil }
    var connectedRoute: Route? { link?.endpoint.route }

    func update(routes: [Route]) {
        var seen = Set<String>()
        record.routes = (routes + record.routes).filter { seen.insert($0.url).inserted }
        onRecord(record)
    }

    private func setState(_ s: LinkState) {
        guard s != state else { return }
        state = s
        onState(s)
    }

    // MARK: Connect

    func ensureConnected() async throws {
        if closed { throw MelonKitError.offline("Disconnected.") }
        if link != nil { return }
        if let c = connecting { try await c.value; return }
        retry?.cancel()
        retry = nil
        let t = Task { try await self.establish() }
        connecting = t
        do {
            try await t.value
            connecting = nil
            attempt = 0
        } catch {
            connecting = nil
            if case MelonKitError.identityMismatch = error { setState(.identityMismatch) }
            else if revoked { setState(.revoked) }
            else { setState(.offline((error as? LocalizedError)?.errorDescription ?? "Can't reach this computer.")); scheduleRetry() }
            throw error
        }
    }

    private func orderedRoutes() -> [Route] {
        let usable = record.routes.filter { !denied.contains($0.url) }
        let direct = usable.filter { $0.kind != .relay }.sorted { a, b in
            (a.url == record.lastGoodRoute ? 0 : 1, a.kind == .lan ? 0 : 1) < (b.url == record.lastGoodRoute ? 0 : 1, b.kind == .lan ? 0 : 1)
        }
        return direct + usable.filter { $0.kind == .relay }
    }

    private func establish() async throws {
        setState(.connecting)
        let routes = orderedRoutes()
        guard !routes.isEmpty else { throw MelonKitError.offline("No way to reach this computer.") }
        var lastError: Error = MelonKitError.offline("Can't reach this computer.")
        for route in routes {
            do {
                try await connect(via: route)
                return
            } catch MelonKitError.identityMismatch {
                denied.insert(route.url)          // that route reaches some other machine: never use it again
                lastError = MelonKitError.identityMismatch
            } catch MelonKitError.server(let code, let message) where ["unauthenticated", "permission_denied", "not_found", "revoked"].contains(code) {
                revoked = true
                throw MelonKitError.noAccess(message)
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func connect(via route: Route) async throws {
        let ep = try await resolver.endpoint(for: route, tlsFallback: record.tlsFingerprint)
        do {
            let timeout = route.kind == .relay ? Self.relayTimeout : Self.directTimeout
            let doc = try await ep.identity(timeout: timeout)
            let fp = try doc.check(environmentId: record.environmentId, fingerprint: record.fingerprint)
            let ch = try await ep.call("/v1/session/challenge", body: ["deviceId": .string(record.deviceId)])
            guard let nonce = ch["nonce"]?.string else { throw MelonKitError.protocolError("No session challenge.") }
            let sig = device.sign(Proofs.session(environmentId: record.environmentId, deviceId: record.deviceId, nonce: nonce))
            let sess = try await ep.call("/v1/session", body: ["deviceId": .string(record.deviceId), "nonce": .string(nonce),
                                                                "signature": .string(sig)])
            guard let token = sess["token"]?.string else { throw MelonKitError.protocolError("No session token.") }

            var req = URLRequest(url: ep.wsURL("/v1/ws"), timeoutInterval: 15)
            req.setValue("melon.v1, bearer.\(token)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            let ws = ep.session.webSocketTask(with: req)
            ws.maximumMessageSize = 16 << 20
            ws.resume()
            var hello: JSON = ["t": "hello", "protocol": .number(Double(IdentityDoc.clientProtocol)), "clientName": .string(clientName)]
            if let s = record.lastSeq, s > 0 { hello[set: "resumeFromSeq"] = .number(Double(s)) }
            if let e = record.epoch { hello[set: "epoch"] = .string(e) }
            try await ws.send(.string(hello.text))
            let welcome = try await Self.awaitWelcome(ws, timeout: route.kind == .relay ? 15 : 8)
            guard welcome["environmentId"]?.string == record.environmentId else { ws.cancel(); throw MelonKitError.identityMismatch }

            let epoch = welcome["epoch"]?.string
            var gap = welcome["gap"]?.bool == true
            if let old = record.epoch, let epoch, old != epoch { record.lastSeq = 0; gap = true }
            let head = welcome["headSeq"]?.int ?? 0
            if !gap, head < (record.lastSeq ?? 0) { record.lastSeq = head }
            record.epoch = epoch
            record.fingerprint = fp
            if record.tlsFingerprint == nil { record.tlsFingerprint = doc.tlsFingerprint }
            record.lastGoodRoute = route.url
            if record.name == nil { record.name = doc.name }
            onRecord(record)

            generation += 1
            var l = Link(ws: ws, endpoint: ep, token: token, expiresAt: sess["expiresAt"]?.number ?? Date().timeIntervalSince1970 * 1000 + 3_600_000,
                         generation: generation)
            lastHeard = Date()
            l.tasks = [startReceive(ws, generation), startHeartbeat(generation), startRenew(generation)]
            link = l
            setState(.connected(route.kind))
            let reconnect = everConnected
            everConnected = true
            if reconnect { hub.reconnected() }
            if gap { hub.emit(RemoteEvent(name: "melon.resync", payload: ["environmentId": .string(record.environmentId)], seq: 0)) }
        } catch {
            ep.invalidate()
            throw error
        }
    }

    private static func awaitWelcome(_ ws: URLSessionWebSocketTask, timeout: TimeInterval) async throws -> JSON {
        let timer = Task {
            try? await Task.sleep(for: .seconds(timeout))
            if !Task.isCancelled { ws.cancel(with: .goingAway, reason: nil) }
        }
        defer { timer.cancel() }
        while true {
            let msg: URLSessionWebSocketTask.Message
            do { msg = try await ws.receive() } catch {
                throw MelonKitError.offline("The connection closed during the handshake (\(ws.closeCode.rawValue)).")
            }
            guard case .string(let s) = msg, let f = try? JSON.parse(s) else { continue }
            switch f["t"]?.string {
            case "welcome": return f
            case "error":
                ws.cancel()
                throw MelonKitError.server(code: f["error"]?["code"]?.string ?? "internal", message: f["error"]?["message"]?.string ?? "error")
            default: continue
            }
        }
    }

    // MARK: Link tasks

    private func startReceive(_ ws: URLSessionWebSocketTask, _ gen: Int) -> Task<Void, Never> {
        Task { [weak self] in
            while true {
                do {
                    let msg = try await ws.receive()
                    guard let self else { return }
                    await self.handle(msg, gen)
                } catch {
                    await self?.lost(gen, reason: "closed (\(ws.closeCode.rawValue))")
                    return
                }
            }
        }
    }

    private func startHeartbeat(_ gen: Int) -> Task<Void, Never> {
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled, let self else { return }
                await self.heartbeat(gen)
            }
        }
    }

    private func heartbeat(_ gen: Int) async {
        guard let l = link, l.generation == gen else { return }
        if Date().timeIntervalSince(lastHeard) > 45 { l.ws.cancel(with: .goingAway, reason: nil); return }
        try? await l.ws.send(.string(#"{"t":"ping"}"#))
    }

    private func startRenew(_ gen: Int) -> Task<Void, Never> {
        Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let expires = await self.expiry(gen) else { return }
                let wait = max(5, expires / 1000 - Date().timeIntervalSince1970 - 120)
                try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled else { return }
                if await !self.renew(gen) { try? await Task.sleep(for: .seconds(10)) }
            }
        }
    }

    private func expiry(_ gen: Int) -> Double? { link?.generation == gen ? link?.expiresAt : nil }

    /// Renew the session 2 minutes before it expires and hand the new token to the open socket.
    private func renew(_ gen: Int) async -> Bool {
        guard let l = link, l.generation == gen else { return false }
        do {
            let next = try await l.endpoint.call("/v1/session/renew", body: [:], bearer: l.token)
            guard let token = next["token"]?.string, link?.generation == gen else { return false }
            link?.token = token
            link?.expiresAt = next["expiresAt"]?.number ?? (Date().timeIntervalSince1970 * 1000 + 3_600_000)
            try await l.ws.send(.string(JSON.object(["t": "auth", "token": .string(token)]).text))
            return true
        } catch {
            return false
        }
    }

    // MARK: Frames

    private func handle(_ msg: URLSessionWebSocketTask.Message, _ gen: Int) {
        guard gen == generation else { return }
        lastHeard = Date()
        guard case .string(let s) = msg, let f = try? JSON.parse(s) else { return }
        switch f["t"]?.string {
        case "res":
            guard let id = f["id"]?.int, let cont = pending.removeValue(forKey: id) else { return }
            timers.removeValue(forKey: id)?.cancel()
            if f["ok"]?.bool == true {
                cont.resume(returning: (f["result"] ?? .null, hub.frameMark))
            } else {
                let e = f["error"]
                cont.resume(throwing: MelonKitError.server(code: e?["code"]?.string ?? "internal", message: e?["message"]?.string ?? "error"))
            }
        case "evt":
            let seq = f["seq"]?.int ?? 0
            if seq > (record.lastSeq ?? 0) { record.lastSeq = seq }
            hub.emit(RemoteEvent(name: f["event"]?.string ?? "", payload: f["payload"] ?? .null, seq: seq))
        case "stream.data":
            guard let id = f["streamId"]?.string, let d = f["data"]?.string else { return }
            hub.frame(streamId: id, .data(d), bytes: d.utf8.count)
        case "stream.close":
            if let id = f["streamId"]?.string { hub.frame(streamId: id, .close, bytes: 0) }
        case "revoked":
            revoked = true
            link?.ws.cancel(with: .goingAway, reason: nil)
        default:
            break     // pong, auth.ok, stream.open
        }
    }

    private func lost(_ gen: Int, reason: String) {
        guard gen == generation, let l = link else { return }
        link = nil
        for t in l.tasks { t.cancel() }
        l.endpoint.invalidate()
        failPending(MelonKitError.offline("The connection to this computer was lost."))
        onRecord(record)
        if closed { return }
        if revoked { setState(.revoked); return }
        setState(.connecting)
        scheduleRetry(immediate: attempt == 0)
    }

    private func failPending(_ e: Error) {
        let p = pending
        pending = [:]
        for (_, t) in timers { t.cancel() }
        timers = [:]
        for (_, c) in p { c.resume(throwing: e) }
    }

    private func scheduleRetry(immediate: Bool = false) {
        guard retry == nil, !closed, !revoked else { return }
        let base = min(30, pow(2, Double(attempt)))
        let delay = immediate ? 0.2 : base * Double.random(in: 0.5...1)
        attempt += 1
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.fireRetry()
        }
    }

    private func fireRetry() async {
        retry = nil
        try? await ensureConnected()
    }

    /// Network changed or the app came back: retry now, and make sure an open socket is still alive.
    func reconnectNow() async {
        revoked = false
        attempt = 0
        retry?.cancel()
        retry = nil
        if let l = link {
            let probeStart = Date()
            try? await l.ws.send(.string(#"{"t":"ping"}"#))
            try? await Task.sleep(for: .seconds(4))
            if link?.generation == l.generation, lastHeard < probeStart { l.ws.cancel(with: .goingAway, reason: nil) }
        } else {
            try? await ensureConnected()
        }
    }

    /// Tests: drop the socket as a network failure would.
    func dropLinkForTesting() { link?.ws.cancel(with: .abnormalClosure, reason: nil) }

    func close() {
        closed = true
        retry?.cancel()
        retry = nil
        if let l = link {
            for t in l.tasks { t.cancel() }
            l.ws.cancel(with: .normalClosure, reason: nil)
            l.endpoint.invalidate()
        }
        link = nil
        failPending(MelonKitError.offline("Disconnected."))
        onRecord(record)
        hub.finishAll()
    }

    // MARK: RPC

    /// Call a method; also returns the stream-frame mark taken when the answer arrived.
    func callMarked(_ method: String, _ params: JSON, deadline: TimeInterval = 60) async throws -> (JSON, Int) {
        try await ensureConnected()
        guard let l = link else { throw MelonKitError.offline("Not connected.") }
        let id = nextId
        nextId += 1
        let frame: JSON = ["t": "req", "id": .number(Double(id)), "method": .string(method), "params": params,
                           "dl": .number(deadline * 1000)]
        let text = frame.text
        return try await withCheckedThrowingContinuation { cont in
            pending[id] = cont
            timers[id] = Task { [weak self] in
                try? await Task.sleep(for: .seconds(deadline + 1.5))
                guard !Task.isCancelled else { return }
                await self?.expire(id, method: method)
            }
            Task { [weak self] in
                do { try await l.ws.send(.string(text)) } catch {
                    await self?.fail(id, MelonKitError.offline("The connection to this computer was lost."))
                }
            }
        }
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON { try await callMarked(method, params).0 }

    private func fail(_ id: Int, _ e: Error) {
        timers.removeValue(forKey: id)?.cancel()
        pending.removeValue(forKey: id)?.resume(throwing: e)
    }

    private func expire(_ id: Int, method: String) async {
        guard let c = pending.removeValue(forKey: id) else { return }
        timers[id] = nil
        c.resume(throwing: MelonKitError.server(code: "deadline_exceeded", message: "\(method) took too long."))
        try? await link?.ws.send(.string(JSON.object(["t": "cancel", "id": .number(Double(id))]).text))
    }

    /// Send a raw client frame (stream input). Dropped while disconnected.
    func send(_ frame: JSON) async {
        guard let l = link else { return }
        try? await l.ws.send(.string(frame.text))
    }
}

// MARK: - The public session

/// `RemoteSession` over one environment link.
final class RemoteConnection: RemoteSession {
    let environmentId: String
    let core: ConnectionCore
    let hub: EventHub

    init(core: ConnectionCore, hub: EventHub, environmentId: String) {
        self.core = core
        self.hub = hub
        self.environmentId = environmentId
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON { try await core.call(method, params) }

    func events() -> AsyncStream<RemoteEvent> { hub.subscribe() }

    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        // A terminal the phone made itself is the phone's to size, even though it has a stable sid.
        try await PtyStream.open(conn: self, spaceId: spaceId, sid: sid, cols: cols, rows: rows,
                                 resize: resize || (sid?.hasPrefix(phoneTerminalSidPrefix) ?? false))
    }
}

// MARK: - Pairing

/// The fields of a `melon-pair://<host:port>?e=&t=&fp=&tls=&s=&n=[&r=<relay dial url>]` link.
struct PairingLink: Equatable, Sendable {
    var environmentId: String
    var token: String
    var fingerprint: String
    var tlsFingerprint: String?
    var name: String?
    var routes: [Route]

    init(url: String, extraRoutes: [Route] = []) throws {
        guard let c = URLComponents(string: url), c.scheme == "melon-pair" else { throw MelonKitError.protocolError("Not a Melon pairing link.") }
        let q = Dictionary((c.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        guard let e = q["e"], !e.isEmpty, let t = q["t"], !t.isEmpty, let fp = q["fp"], !fp.isEmpty else {
            throw MelonKitError.protocolError("The pairing link is missing its computer, fingerprint or token.")
        }
        environmentId = e
        token = t
        fingerprint = fp.lowercased()
        tlsFingerprint = q["tls"].flatMap { $0.isEmpty ? nil : $0.lowercased() }
        name = q["n"].flatMap { $0.isEmpty ? nil : $0 }
        var rs: [Route] = []
        if let r = q["r"], !r.isEmpty {
            rs.append(Route(kind: .relay, url: r, tlsFingerprint: tlsFingerprint))
        } else if let host = c.host, !host.isEmpty, host != "relay" {
            let scheme = q["s"] == "http" ? "http" : "https"
            let hostPart = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
            let base = "\(scheme)://\(hostPart)\(c.port.map { ":\($0)" } ?? "")"
            rs.append(Route(kind: Self.classify(host), url: base, tlsFingerprint: scheme == "https" ? tlsFingerprint : nil))
        }
        var seen = Set(rs.map(\.url))
        for r in extraRoutes where seen.insert(r.url).inserted { rs.append(r) }
        routes = rs
    }

    /// Tailscale (100.64.0.0/10, *.ts.net) vs everything else direct.
    static func classify(_ host: String) -> Route.Kind {
        if host.hasSuffix(".ts.net") { return .tailscale }
        let p = host.split(separator: ".").compactMap { Int($0) }
        if p.count == 4, p[0] == 100, (64...127).contains(p[1]) { return .tailscale }
        return .lan
    }
}

enum Pairing {
    /// Pair this device's key with the environment through the first route that proves the pinned identity.
    static func pair(_ link: PairingLink, device: DeviceKey, deviceName: String, resolver: EndpointResolver) async throws -> EnvironmentRecord {
        let ordered = link.routes.filter { $0.kind != .relay } + link.routes.filter { $0.kind == .relay }
        guard !ordered.isEmpty else { throw MelonKitError.offline("The pairing link has no way to reach the computer.") }
        var lastError: Error = MelonKitError.offline("Can't reach this computer.")
        for route in ordered {
            let ep: Endpoint
            do { ep = try await resolver.endpoint(for: route, tlsFallback: link.tlsFingerprint) } catch { lastError = error; continue }
            defer { ep.invalidate() }
            let doc: IdentityDoc
            let fp: String
            do {
                doc = try await ep.identity(timeout: route.kind == .relay ? ConnectionCore.relayTimeout : ConnectionCore.directTimeout)
                fp = try doc.check(environmentId: link.environmentId, fingerprint: link.fingerprint)
            } catch { lastError = error; continue }
            // The token is single use: once a route proved the identity, its answer is final.
            let proof = device.sign(Proofs.pair(environmentId: link.environmentId, token: link.token, devicePublicKey: device.publicKey))
            let r = try await ep.call("/v1/pair", body: [
                "token": .string(link.token), "devicePublicKey": .string(device.publicKey), "deviceName": .string(deviceName),
                "environmentId": .string(link.environmentId), "proof": .string(proof),
            ])
            guard let deviceId = r["device"]?["deviceId"]?.string else { throw MelonKitError.protocolError("The computer sent an unexpected pairing answer.") }
            if let id = r["identity"].flatMap(IdentityDoc.init) { _ = try id.check(environmentId: link.environmentId, fingerprint: link.fingerprint) }
            return EnvironmentRecord(environmentId: link.environmentId, name: link.name ?? doc.name, fingerprint: fp,
                                     tlsFingerprint: doc.tlsFingerprint ?? link.tlsFingerprint, deviceId: deviceId, routes: link.routes,
                                     lastGoodRoute: route.url, lastSeq: nil, epoch: nil)
        }
        throw lastError
    }
}
