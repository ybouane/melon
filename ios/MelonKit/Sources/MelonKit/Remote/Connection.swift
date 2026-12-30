import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Synchronization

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
        var gapHandlers: [UUID: @Sendable (String) -> Void] = [:]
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
        // Per-session subscriptions (agent threads, command output) belong to the old link: views subscribe again.
        emit(RemoteEvent(name: "melon.reconnected", payload: [:], seq: 0))
    }

    /// `stream.gap {streamId}`: the server skipped a terminal's output (flow control); its watchers re-attach.
    func onGap(_ h: @escaping @Sendable (String) -> Void) -> UUID {
        let id = UUID()
        state.withLock { $0.gapHandlers[id] = h }
        return id
    }

    func removeGap(_ id: UUID) { _ = state.withLock { $0.gapHandlers.removeValue(forKey: id) } }

    func gap(_ streamId: String) {
        let hs = state.withLock { Array($0.gapHandlers.values) }
        for h in hs { h(streamId) }
    }

    func finishAll() {
        let subs = state.withLock { s in defer { s.subs = [:] }; return Array(s.subs.values) }
        for s in subs { s.finish() }
    }
}

enum LinkState: Equatable, Sendable {
    case connecting
    /// Pairing with an invitation: the server is waiting for another device to approve this one.
    case waitingForApproval(fingerprint: String, expiresAt: Double?)
    case connected(Route.Kind)
    case offline(String)
    case revoked
    /// The server presented a different identity key: stopped until it is verified (paired) again. Never re-pinned.
    case keyChanged
    /// No pinned identity (a record from an older Melon): pair again.
    case needsPairing
}

/// Why a connection attempt ended for good (not worth retrying on another route).
enum LinkFailure: Error, Equatable, Sendable {
    case keyChanged
    case needsPairing
    /// `denied {reason}`: `unknown-device`, `revoked`, `invite-invalid`, `expired`, `declined`, …
    case denied(String)
    case version(String)

    var kitError: MelonKitError {
        switch self {
        case .keyChanged: .identityMismatch
        case .needsPairing: .noAccess(L("Pair this phone with the server again."))
        case .denied(let r): .noAccess(Self.denialText(r))
        case .version(let why): .protocolError(L("This server runs an incompatible Melon ({why}). Update Melon.", ["why": why]))
        }
    }

    static func denialText(_ reason: String) -> String {
        switch reason {
        case "revoked": L("This phone's access was removed on the server.")
        case "unknown-device": L("This phone isn't authorized on that server.")
        case "invite-invalid": L("This pairing code was already used or is invalid. Create a new one.")
        case "expired": L("The pairing request expired before anyone approved it.")
        case "declined": L("The pairing request was declined.")
        default: L("Access denied ({reason}).", ["reason": reason])
        }
    }
}

/// One server's link: route racing, lease resolution, the Noise session (pinned identity), app messages (hello/welcome
/// with event resume, req/res with deadlines and cancel, sequenced events, terminal streams, stream.gap, revoked), and
/// reconnect with backoff. The Swift twin of core/src/remote/connection.ts `EnvironmentClient` plus its supervisor.
actor ConnectionCore {
    private(set) var record: ServerRecord
    let identity: SecureIdentity
    let hub: EventHub
    let app: String
    let clientName: String
    /// A lease from Melon Cloud (`GET /v1/servers/:id/endpoint`), when signed in.
    private let fetchLease: (@Sendable (String) async -> CloudLease?)?
    private let onState: @Sendable (LinkState) -> Void
    private let onRecord: @Sendable (ServerRecord) -> Void
    /// The live route, its latency and the other routes' last check, whenever any of them changes.
    private let onRoutes: (@Sendable (LinkRoutes) -> Void)?
    /// First contact through an invitation: used once.
    private var invite: SecureInvite?
    /// The account's access keys for a server, newest epoch first (docs/ACCOUNT-ACCESS.md §2), or none when no Space of
    /// that server is available to the account's devices (or this phone has no keyring).
    private let accountProofs: (@Sendable (String) async -> [SecureAccountProof])?

    private struct Link {
        let channel: SecureChannel
        let socket: Transport.Socket
        let generation: Int
        var tasks: [Task<Void, Never>] = []
    }

    private var link: Link?
    private var opening: Link?
    private var connecting: Task<Void, Error>?
    private var retry: Task<Void, Never>?
    private var attempt = 0
    private var closed = false
    private var revoked = false
    private var stopped: LinkFailure?
    private var generation = 0
    private var everConnected = false
    /// When the current link came up: a link that drops soon after does not earn an immediate retry (a server that
    /// admits and then closes again must not be hammered).
    private var connectedAt: ContinuousClock.Instant?
    private var lastCloudLease = ContinuousClock.now - .seconds(3600)
    private var appWelcome: (gen: Int, cont: CheckedContinuation<JSON, Error>)?
    private var pending: [Int: CheckedContinuation<(JSON, Int), Error>] = [:]
    /// Pending calls that can't simply be sent again on another link: a route switch waits for them to finish.
    private var unsafePending = Set<Int>()
    private var timers: [Int: Task<Void, Never>] = [:]
    private var nextId = 1
    private(set) var state: LinkState = .offline(L("Not connected"))
    /// The last refusal's reason (`unknown-device`, `revoked`, …), for the grant flow.
    private(set) var lastDenial: String?

    init(record: ServerRecord, identity: SecureIdentity, hub: EventHub, app: String = "melon-\(MelonPlatform.name)/1",
         clientName: String = MelonPlatform.name == "android" ? "Melon Android" : "Melon iOS",
         invite: SecureInvite? = nil, fetchLease: (@Sendable (String) async -> CloudLease?)? = nil,
         accountProofs: (@Sendable (String) async -> [SecureAccountProof])? = nil,
         onState: @escaping @Sendable (LinkState) -> Void, onRecord: @escaping @Sendable (ServerRecord) -> Void,
         onRoutes: (@Sendable (LinkRoutes) -> Void)? = nil) {
        self.record = record
        self.identity = identity
        self.hub = hub
        self.app = app
        self.clientName = clientName
        self.invite = invite
        self.fetchLease = fetchLease
        self.accountProofs = accountProofs
        self.onState = onState
        self.onRecord = onRecord
        self.onRoutes = onRoutes
        if record.keyChanged == true { stopped = .keyChanged; state = .keyChanged }
        else if record.needsPairing { stopped = .needsPairing; state = .needsPairing }
    }

    var isConnected: Bool { link != nil }
    var connectedRoute: Route? { link?.socket.route }
    var serverId: String { record.serverId }

    private func setState(_ s: LinkState) {
        guard s != state else { return }
        state = s
        onState(s)
    }

    private func save() { onRecord(record) }

    // MARK: Routes and leases

    /// Add addresses (pairing link, "Update server address").
    func addRoutes(_ routes: [Route]) {
        record.merge(routes)
        save()
        routesChanged()
    }

    /// Merge a grant's synced → server Space ids.
    func mergeSpaceMap(_ map: [String: String]) {
        var m = SpaceMap(record.spaceMap)
        m.merge(map)
        guard m.toServer != record.spaceMap else { return }
        record.spaceMap = m.toServer
        save()
    }

    func noteSpace(_ spaceId: String) {
        guard !record.spaceIds.contains(spaceId) else { return }
        record.spaceIds.append(spaceId)
        save()
    }

    /// Accept a lease if it verifies against the pinned key and isn't older than the newest seen; its URLs replace the
    /// previous lease's. Returns whether it was accepted.
    @discardableResult
    func acceptLease(_ lease: JSON, leaseKey: Data? = nil) -> Bool {
        guard let edPub = record.edPub, record.isPinned else { return false }
        guard case .success(let ok) = EndpointLease.check(lease, edPub: edPub, newest: record.leaseMark, leaseKey: leaseKey) else { return false }
        record.lease = lease
        record.leaseMark = ok.mark
        record.merge(ok.routes, replacingSource: .lease)
        save()
        routesChanged()
        return true
    }

    /// Ask Melon Cloud for the newest lease (at most every 20 s). True when a newer one was accepted.
    private func refreshLeaseFromCloud(force: Bool = false) async -> Bool {
        guard let fetchLease else { return false }
        guard force || ContinuousClock.now - lastCloudLease > .seconds(20) else { return false }
        lastCloudLease = .now
        guard let got = await fetchLease(record.serverId), got.lease != .null else { return false }
        return acceptLease(got.lease, leaseKey: got.leaseKey)
    }

    /// The cached lease is missing or no longer fresh (servers re-sign every 30 minutes).
    private var leaseIsStale: Bool {
        guard let m = record.leaseMark else { return true }
        return Date().timeIntervalSince1970 * 1000 - m.issuedAt > 30 * 60_000
    }

    /// A new lease is available (live `endpoint` message): take it and, if offline, try again now.
    func leaseChanged() async {
        if await refreshLeaseFromCloud(force: true), link == nil, stopped == nil, !closed { await reconnectNow() }
    }

    // MARK: Connect

    func ensureConnected() async throws {
        if closed { throw MelonKitError.offline(L("Disconnected.")) }
        if let stopped { throw stopped.kitError }
        if link != nil { return }
        if let c = connecting { try await c.value; return }
        retry?.cancel()
        retry = nil
        try await run(Task { try await self.establish() })
    }

    /// Wait for a connection attempt (a fresh one, or a route switch finishing its new link) and take its outcome:
    /// a refusal stops the link, any other failure schedules a retry.
    private func run(_ t: Task<Void, Error>) async throws {
        connecting = t
        do {
            try await t.value
            connecting = nil
        } catch {
            connecting = nil
            if closed { throw MelonKitError.offline(L("Disconnected.")) }
            switch error {
            case let f as LinkFailure:
                switch f {
                case .keyChanged:
                    stopped = .keyChanged
                    record.keyChanged = true
                    save()
                    setState(.keyChanged)
                case .needsPairing:
                    stopped = .needsPairing
                    setState(.needsPairing)
                case .denied(let reason):
                    lastDenial = reason
                    revoked = true
                    invite = nil
                    setState(.revoked)
                case .version(let why):
                    setState(.offline(L("This server runs an incompatible Melon ({why}).", ["why": why])))
                }
                throw f.kitError
            default:
                let why = (error as? LocalizedError)?.errorDescription ?? L("Can't reach {name}.", ["name": record.name ?? L("this server")])
                setState(.offline(why))
                scheduleRetry()
                throw MelonKitError.offline(why)
            }
        }
    }

    private func establish() async throws {
        guard let edPub = record.edPub, record.isPinned else { throw LinkFailure.needsPairing }
        if record.keyChanged == true { throw LinkFailure.keyChanged }
        setState(.connecting)
        // Resolve the newest lease alongside the first attempt (and before it, when there's no address at all).
        var leaseTask: Task<Bool, Never>? = fetchLease != nil && leaseIsStale ? Task { await self.refreshLeaseFromCloud() } : nil
        defer { leaseTask?.cancel() }
        if record.routes.isEmpty, let t = leaseTask { _ = await t.value; leaseTask = nil }
        var tried = Set<String>()
        var cloudTried = leaseTask != nil
        var lastError: Error = MelonKitError.offline(L("No address for {name} yet.", ["name": record.name ?? L("this server")]))
        while true {
            try Task.checkCancellation()
            let candidates = allRoutes.filter { !tried.contains($0.url) }
            if candidates.isEmpty {
                // After failures: a newer lease may name a new tunnel.
                if let t = leaseTask {
                    leaseTask = nil
                    if await t.value { continue }
                }
                if !cloudTried {
                    cloudTried = true
                    if await refreshLeaseFromCloud(force: true) { continue }
                }
                throw lastError
            }
            let socket: Transport.Socket
            do {
                socket = try await Transport.race(candidates, lastGood: record.lastGoodRoute)
            } catch let f as Transport.RaceFailure {
                for e in f.errors {
                    tried.insert(e.url)
                    noteProbe(e.url, .unreachable(Self.probeText(e.error)))
                }
                for c in candidates { tried.insert(c.url) }
                lastError = MelonKitError.offline(Self.describe(f, name: record.name))
                continue
            }
            tried.insert(socket.route.url)
            do {
                try await session(on: socket, edPub: edPub)
                return
            } catch let f as LinkFailure {
                throw f
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                lastError = error
            }
        }
    }

    private static func describe(_ f: Transport.RaceFailure, name: String?) -> String {
        let who = name ?? L("this server")
        if f.errors.contains(where: { Transport.isDNSFailure($0.error) }) { return L("Can't find {who} on the network yet.", ["who": who]) }
        return L("Can't reach {who}. Check that it's on and online.", ["who": who])
    }

    /// The secure session over one opened socket, then the app hello/welcome.
    /// Account access (docs/ACCOUNT-ACCESS.md §5): a device admitted that way proves it on every handshake; any other
    /// device first tries its own row and, refused as unknown (or revoked), retries with the account's proof — newest
    /// epoch first, then the previous one (a server that hasn't been given the rotated key yet).
    private func session(on first: Transport.Socket, edPub: String) async throws {
        try await finish(handshake(on: first, edPub: edPub))
    }

    /// A socket with a finished Noise handshake, before the app hello: what a route switch prepares on the new route
    /// while the old link still serves.
    private struct Handshaken {
        var session: ClientSession
        var socket: Transport.Socket
        var used: SecureAccountProof?
    }

    private func handshake(on first: Transport.Socket, edPub: String) async throws -> Handshaken {
        var socket = first
        let direct = socket.route.kind == .direct
        let proofs = invite == nil ? (await accountProofs?(record.serverId) ?? []) : []
        var next = record.accountAdmitted == true ? 0 : -1
        var used: SecureAccountProof?
        let s: ClientSession
        while true {
            used = next >= 0 && next < proofs.count ? proofs[next] : nil
            do {
                s = try await MelonSecure.clientHandshake(task: socket.task, identity: identity, serverId: record.serverId, pinnedEdPub: edPub,
                                                          app: app, invite: invite, account: used, timeout: .seconds(direct ? 8 : 15))
                break
            } catch SecureSessionError.denied(let reason) where (reason == "unknown-device" || reason == "revoked") && next + 1 < proofs.count {
                socket.discard()
                next += 1
                socket = try await Transport.race([socket.route], lastGood: socket.route.url)
            } catch let e as SecureSessionError {
                socket.discard()
                throw Self.map(e, route: socket.route)
            } catch {
                socket.discard()
                throw error
            }
        }
        return Handshaken(session: s, socket: socket, used: used)
    }

    /// The app hello on a handshaken socket, then it becomes the link.
    private func finish(_ h: Handshaken) async throws {
        let s = h.session, socket = h.socket, used = h.used
        let direct = socket.route.kind == .direct
        generation += 1
        let gen = generation
        var l = Link(channel: s.channel, socket: socket, generation: gen)
        l.tasks = [startReceive(s.channel, gen)]
        opening = l
        do {
            if s.status == .pending, let approval = s.approval {
                let fp = s.statusMessage["fingerprint"]?.string ?? MelonSecure.displayFingerprint(identity.edPub) ?? ""
                setState(.waitingForApproval(fingerprint: fp, expiresAt: s.statusMessage["expiresAt"]?.number))
                do {
                    _ = try await withTaskCancellationHandler {
                        try await approval.value
                    } onCancel: {
                        approval.cancel()
                        Task { await s.channel.close(code: 1000, reason: "cancelled") }
                    }
                } catch let e as SecureSessionError {
                    throw Self.map(e, route: socket.route)
                }
                setState(.connecting)
            }
            invite = nil // consumed: from now on the server admits this device by its key
            let helloAt = ContinuousClock.now
            let welcome = try await hello(on: s.channel, gen, timeout: .seconds(direct ? 8 : 15))
            linkHandshakeMs = Self.ms(ContinuousClock.now - helloAt)
            guard welcome["serverId"]?.string.map({ $0 == record.serverId }) ?? true else {
                throw MelonKitError.protocolError(L("Welcome from a different server."))
            }
            adopt(welcome: welcome, hello: s.serverHello, route: socket.route)
            if used != nil, record.accountAdmitted != true {
                record.accountAdmitted = true
                save()
            }
        } catch {
            opening = nil
            for t in l.tasks { t.cancel() }
            await s.channel.close(code: 1000, reason: "handshake")
            socket.discard()
            throw error
        }
        opening = nil
        l.tasks.append(watchRtt(s.channel, gen))
        link = l
        revoked = false
        lastDenial = nil
        connectedAt = .now
        linkRttMs = nil
        noteProbe(socket.route.url, .reachable(ms: linkHandshakeMs ?? 0))
        setState(.connected(socket.route.kind))
        armChecker()
        publishRoutes()
        let reconnect = everConnected
        everConnected = true
        if reconnect { hub.reconnected() }
        // Peer discovery: the server's own lease keeps the cached addresses fresh without any cloud.
        Task { [weak self] in
            guard let self, let lease = try? await self.call("remote.endpoint", [:]) else { return }
            await self.acceptLease(lease)
        }
    }

    private static func map(_ e: SecureSessionError, route: Route) -> Error {
        switch e {
        case .keyChanged: return LinkFailure.keyChanged
        case .denied(let reason) where reason == "rate-limited":
            return MelonKitError.offline(L("The server is limiting connection attempts. Try again in a minute."))
        case .denied(let reason) where reason == "version":
            return LinkFailure.version(L("it refused this phone's protocol version"))
        case .denied(let reason): return LinkFailure.denied(reason)
        case .version(let why): return LinkFailure.version(why)
        case .wrongServer, .badCertificate:
            // Some other machine answers at this address (a reused LAN address, a stale tunnel): try the next route.
            return MelonKitError.offline(L("{url} reaches a different Melon Server.", ["url": route.url]))
        case .timeout: return MelonKitError.offline(L("The server didn't answer in time."))
        case .closed, .protocolError: return MelonKitError.offline(L("The connection closed during the handshake."))
        }
    }

    /// `hello {protocol, resumeFromSeq?, epoch?}` → `welcome`.
    private func hello(on channel: SecureChannel, _ gen: Int, timeout: Duration) async throws -> JSON {
        var h: [String: JSON] = ["t": "hello", "protocol": .number(Double(MelonSecure.protocolVersion)), "clientName": .string(clientName)]
        if let s = record.lastSeq, s > 0 { h["resumeFromSeq"] = .number(Double(s)) }
        if let e = record.epoch { h["epoch"] = .string(e) }
        await channel.send(type: .rpc, json: .object(h))
        return try await withCheckedThrowingContinuation { cont in
            appWelcome = (gen, cont)
            Task { [weak self] in
                try? await Task.sleep(for: timeout)
                await self?.failWelcome(gen, MelonKitError.offline(L("The server didn't answer.")))
            }
        }
    }

    private func failWelcome(_ gen: Int, _ e: Error) {
        guard let w = appWelcome, w.gen == gen else { return }
        appWelcome = nil
        w.cont.resume(throwing: e)
    }

    private func adopt(welcome: JSON, hello: ServerHello, route: Route) {
        let epoch = welcome["epoch"]?.string
        var gap = welcome["gap"]?.bool == true
        if let old = record.epoch, let epoch, old != epoch {
            record.lastSeq = 0
            gap = true
        }
        let head = welcome["headSeq"]?.int ?? 0
        if !gap, head < (record.lastSeq ?? 0) { record.lastSeq = head }
        record.epoch = epoch
        record.lastGoodRoute = route.url
        record.keyChanged = nil
        if let env = welcome["environmentId"]?.string, !env.isEmpty { record.environmentId = env }
        if record.name?.isEmpty ?? true { record.name = hello.name }
        save()
        if gap { hub.emit(RemoteEvent(name: "melon.resync", payload: ["environmentId": .string(record.serverId)], seq: 0)) }
    }

    // MARK: Frames

    private func startReceive(_ channel: SecureChannel, _ gen: Int) -> Task<Void, Never> {
        Task { [weak self] in
            for await f in channel.frames {
                guard let self else { return }
                await self.handle(f, gen)
            }
            await self?.lost(gen, channel)
        }
    }

    private func handle(_ fr: Frame, _ gen: Int) {
        guard gen == generation, fr.type == .rpc, let f = fr.json else { return }
        switch f["t"]?.string {
        case "welcome":
            if let w = appWelcome, w.gen == gen {
                appWelcome = nil
                w.cont.resume(returning: f)
            }
        case "res":
            guard let id = f["id"]?.int, let cont = pending.removeValue(forKey: id) else { return }
            unsafePending.remove(id)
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
        case "stream.gap":
            if let id = f["streamId"]?.string { hub.gap(id) }
        case "revoked":
            revoked = true
            lastDenial = "revoked"
            let ch = (link ?? opening)?.channel
            Task { await ch?.close(code: 1000, reason: "revoked") }
        default:
            break // pong, stream.open
        }
    }

    private func lost(_ gen: Int, _ channel: SecureChannel) async {
        guard gen == generation else { return }
        let code = (await channel.closeInfo)?.code
        if code == 4401 {
            revoked = true
            lastDenial = "revoked"
        }
        failWelcome(gen, MelonKitError.offline(L("The connection closed.")))
        guard let l = link, l.generation == gen else { return }
        link = nil
        for t in l.tasks { t.cancel() }
        l.socket.discard()
        failPending(LinkLost())
        save()
        checker?.cancel()
        checker = nil
        publishRoutes()
        if closed { return }
        if revoked { setState(.revoked); return }
        setState(.connecting)
        // A link that stayed up a while (or that the server closed because this device's access changed) comes back
        // at once; one that keeps dropping right after connecting backs off like a failed attempt.
        let upFor = connectedAt.map { ContinuousClock.now - $0 } ?? .zero
        connectedAt = nil
        if upFor >= Self.stableLink || code == 4012 { attempt = 0 }
        scheduleRetry(immediate: attempt == 0)
    }

    /// How long a link must stay up before its drop counts as fresh (the backoff starts over).
    static let stableLink: Duration = .seconds(10)

    /// Seconds before retry number `attempt` (0-based): 1 s, 2 s, 4 s … capped at 30 s, scaled by `jitter` (0.7…1);
    /// `immediate` (the first retry after a stable link dropped) is 0.2 s.
    static func retryDelay(attempt: Int, immediate: Bool, jitter: Double) -> Double {
        if immediate { return 0.2 }
        return min(30, pow(2, Double(min(attempt, 16)))) * jitter
    }

    private func failPending(_ e: Error) {
        let p = pending
        pending = [:]
        unsafePending = []
        for (_, t) in timers { t.cancel() }
        timers = [:]
        for (_, c) in p { c.resume(throwing: e) }
    }

    /// 1 s, 2 s, 4 s … 30 s (with jitter); the first retry after a stable link drops is immediate.
    private func scheduleRetry(immediate: Bool = false) {
        guard retry == nil, !closed, !revoked, stopped == nil else { return }
        let delay = Self.retryDelay(attempt: attempt, immediate: immediate, jitter: Double.random(in: 0.7...1))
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

    /// Network changed or the app came back: retry now, and make sure an open session is still alive.
    func reconnectNow() async {
        guard !closed, stopped == nil else { return }
        revoked = false
        attempt = 0
        retry?.cancel()
        retry = nil
        if let l = link {
            // Back in the foreground or on another network: a better route may answer now.
            checkFailures = 0
            Task { await self.checkBetterRoutes() }
            let before = await l.channel.pongsReceived
            await l.channel.control(["t": "ping", "at": .number((Date().timeIntervalSince1970 * 1000).rounded())])
            try? await Task.sleep(for: .seconds(4))
            if link?.generation == l.generation, await l.channel.pongsReceived == before { await l.channel.close(code: 4408, reason: "stale") }
        } else {
            try? await ensureConnected()
        }
    }

    // MARK: Better routes

    /// Routes found on the local network by Bonjour (never stored: looked for again each time the app is in front).
    private var nearby: [Route] = []
    /// The last check of each route, by url.
    private var probes: [String: (state: LinkRoutes.State, at: Date)] = [:]
    private var linkHandshakeMs: Int?
    private var linkRttMs: Int?
    private var checker: Task<Void, Never>?
    private var checkRunning = false
    /// Checks in a row that found no better route answering: the next one waits longer (`checkDelay`).
    private var checkFailures = 0
    private var foreground = true

    /// Every known route: the stored ones, then the nearby ones (one per url).
    var allRoutes: [Route] {
        var seen = Set<String>()
        return (record.routes + nearby).filter { seen.insert($0.url).inserted }
    }

    /// The routes that beat the one the live session runs over.
    private func betterRoutes(than current: Route) -> [Route] {
        allRoutes.filter { $0.url != current.url && $0.preference < current.preference }
    }

    /// Seconds before the next better-route check after `failures` checks that found nothing: 30 s, 1, 2, 4 min, then
    /// every 5 min. A network change or the app coming back checks at once and starts over.
    static func checkDelay(failures: Int) -> Duration {
        .seconds(min(300, 30 * Int(pow(2, Double(min(failures, 8))))))
    }

    /// Bonjour's finds for this server changed.
    func setNearby(_ routes: [Route]) {
        guard routes != nearby else { return }
        let added = routes.contains { r in !nearby.contains { $0.url == r.url } }
        nearby = routes
        publishRoutes()
        guard added, !closed, stopped == nil else { return }
        if let current = link?.socket.route {
            // Found on this network while on a worse route: try it now rather than at the next check.
            if !betterRoutes(than: current).isEmpty {
                checkFailures = 0
                Task { await self.checkBetterRoutes() }
            }
        } else if retry != nil {
            // Waiting to retry: a server that just showed up nearby is worth trying at once.
            attempt = 0
            retry?.cancel()
            retry = nil
            Task { try? await self.ensureConnected() }
        }
    }

    /// The app is in front (true) or in the background: the periodic checks only run in front.
    func setForeground(_ on: Bool) {
        foreground = on
        if on { armChecker() } else {
            checker?.cancel()
            checker = nil
        }
    }

    /// Addresses changed (a lease, a manual address): a better route may be known now.
    private func routesChanged() {
        publishRoutes()
        guard let current = link?.socket.route, checker == nil, !betterRoutes(than: current).isEmpty else { return }
        armChecker()
    }

    /// Schedule the next check while the session runs over a route that isn't the best known one.
    private func armChecker() {
        checker?.cancel()
        checker = nil
        guard foreground, !closed, let current = link?.socket.route, !betterRoutes(than: current).isEmpty else { return }
        let delay = Self.checkDelay(failures: checkFailures)
        checker = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.checkBetterRoutes()
        }
    }

    /// Probe the better routes (`GET /v2/hello`, a couple of seconds at most); when one answers, move the session to the
    /// best of them (make-before-break, `switchRoute`). The check runs in its own task, so cancelling the timer that
    /// started it (or the caller) never cuts a route switch in half.
    func checkBetterRoutes() async {
        guard !checkRunning, foreground, !closed, stopped == nil, connecting == nil, let l = link else { return }
        guard !betterRoutes(than: l.socket.route).isEmpty else { return }
        checkRunning = true
        checker?.cancel()
        checker = nil
        let t = Task { await self.runCheck() }
        await t.value
    }

    private func runCheck() async {
        defer { checkRunning = false }
        guard let l = link else { return }
        let better = betterRoutes(than: l.socket.route)
        let serverId = record.serverId
        let probes = Concurrently<(Route, Result<Duration, Error>)>()   // not a task group: see Concurrently
        for r in better {
            probes.add {
                do { return (r, .success(try await Transport.probeHello(r, serverId: serverId))) }
                catch { return (r, .failure(error)) }
            }
        }
        let results = await probes.all()
        var answered: [(route: Route, ms: Int)] = []
        for (r, res) in results {
            switch res {
            case .success(let d):
                let ms = Self.ms(d)
                noteProbe(r.url, .reachable(ms: ms))
                answered.append((r, ms))
            case .failure(let e):
                noteProbe(r.url, .unreachable(Self.probeText(e)))
            }
        }
        publishRoutes()
        var moved = false
        // Best route first; among equals the quickest to answer.
        for c in answered.sorted(by: { ($0.route.preference, $0.ms) < ($1.route.preference, $1.ms) }) {
            guard link?.generation == l.generation else { break }
            if await switchRoute(to: c.route) { moved = true; break }
        }
        checkFailures = moved ? 0 : checkFailures + 1
        armChecker()
    }

    /// Move the live session to `route` without dropping it first: open and authenticate the new link (the Noise
    /// handshake against the pinned key, as on every route), wait for the calls in flight that can't be sent again,
    /// then retire the old link and finish the new one with the usual hello (event resume), so terminals, agents and
    /// calls carry on as after any reconnect. Gives up (keeping the old link) if anything fails before the swap.
    private func switchRoute(to route: Route) async -> Bool {
        guard let old = link, connecting == nil, let edPub = record.edPub, record.isPinned, !closed else { return false }
        let h: Handshaken
        do {
            let socket = try await Transport.open(route, timeout: .seconds(route.kind == .direct ? 3 : 10))
            h = try await handshake(on: socket, edPub: edPub)
        } catch {
            noteProbe(route.url, .unreachable(Self.probeText(error)))
            publishRoutes()
            return false
        }
        // Calls that would have to fail rather than be sent again: give them a moment to answer on the old link.
        let until = ContinuousClock.now + .seconds(5)
        while !unsafePending.isEmpty, ContinuousClock.now < until, link?.generation == old.generation {
            try? await Task.sleep(for: .milliseconds(100))
        }
        guard link?.generation == old.generation, connecting == nil, !closed, unsafePending.isEmpty else {
            await h.session.channel.close(code: 1000, reason: "not needed")
            h.socket.discard()
            return false
        }
        // The swap, in one actor turn: the old link is gone, the new one is "connecting" (calls wait for it), and the
        // calls still pending on the old link are sent again on the new one (all of them safe to resend).
        link = nil
        for t in old.tasks { t.cancel() }
        let t = Task {
            do {
                try await self.finish(h)
            } catch let f as LinkFailure {
                throw f
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // The new link failed after the old one was retired: the usual connect (every route) takes over.
                try await self.establish()
            }
        }
        connecting = t
        failPending(LinkLost())
        Task {
            await old.channel.close(code: 1000, reason: "moved to a better route")
            old.socket.discard()
        }
        do {
            try await run(t)
            return link?.socket.route.url == route.url
        } catch {
            return false
        }
    }

    /// The session's ping round trip, read every few seconds (the channel pings every 15 s).
    private func watchRtt(_ channel: SecureChannel, _ gen: Int) -> Task<Void, Never> {
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let rtt = await channel.smoothedRttMs else { continue }
                await self?.noteRtt(Int(rtt.rounded()), gen)
            }
        }
    }

    private func noteRtt(_ ms: Int, _ gen: Int) {
        guard link?.generation == gen, ms != linkRttMs else { return }
        linkRttMs = ms
        publishRoutes()
    }

    private func noteProbe(_ url: String, _ state: LinkRoutes.State) { probes[url] = (state, Date()) }

    /// The live route, its latency and every route's last check, for the UI.
    var routes: LinkRoutes {
        let active = link?.socket.route
        let entries = allRoutes.sorted { $0.preference < $1.preference }.map { r in
            let p = probes[r.url]
            return LinkRoutes.Entry(route: r, state: r.url == active?.url ? .active : p?.state ?? .notChecked, checkedAt: p?.at)
        }
        return LinkRoutes(active: active, handshakeMs: active == nil ? nil : linkHandshakeMs, rttMs: active == nil ? nil : linkRttMs,
                          entries: entries)
    }

    private func publishRoutes() { onRoutes?(routes) }

    static func ms(_ d: Duration) -> Int {
        Int((Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15).rounded())
    }

    /// A short reason a route didn't answer.
    static func probeText(_ e: Error) -> String {
        if let u = e as? URLError {
            switch u.code {
            case .timedOut: return L("No answer")
            case .cannotFindHost, .dnsLookupFailed: return L("Name not found")
            case .cannotConnectToHost: return L("Refused")
            case .notConnectedToInternet, .networkConnectionLost: return L("No network")
            default: return L("Unreachable")
            }
        }
        if let k = e as? MelonKitError, case .offline(let why) = k { return why }
        return L("Unreachable")
    }

    /// Tests: how many links this connection opened.
    var generationForTesting: Int { generation }

    /// Tests: drop the socket as a network failure would.
    func dropLinkForTesting() { link?.socket.task.shut(code: 1006, reason: nil) }

    func close() async {
        closed = true
        retry?.cancel()
        retry = nil
        checker?.cancel()
        checker = nil
        connecting?.cancel()
        for l in [link, opening].compactMap({ $0 }) {
            for t in l.tasks { t.cancel() }
            await l.channel.close(code: 1000, reason: "client closed")
            l.socket.discard()
        }
        link = nil
        opening = nil
        failWelcome(generation, MelonKitError.offline(L("Disconnected.")))
        failPending(MelonKitError.offline(L("Disconnected.")))
        save()
        hub.finishAll()
    }

    // MARK: RPC

    /// A call was on a link that went away before its answer came: whether the server acted on it is unknown.
    struct LinkLost: Error {}
    static var lostText: String { L("The connection to the server was lost.") }

    /// Calls that may simply be sent again on the next link when the one they were on drops: reads and subscriptions,
    /// and commands carrying a `commandId` (the Core's receipt answers a repeat with the first result).
    static func safeToResend(_ method: String, _ params: JSON) -> Bool {
        if params["commandId"]?.string != nil { return true }
        if resendable.contains(method) { return true }
        guard let verb = method.split(separator: ".").last else { return false }
        return ["list", "get", "read", "stat", "status", "search", "log", "show", "diff"].contains(String(verb))
    }

    private static let resendable: Set<String> = [
        "agents.subscribe", "agents.unsubscribe", "agents.follow", "agents.unfollow", "agents.historyPage", "agents.items",
        "agents.thread", "agents.threads", "agents.events", "agents.commandOutput", "agents.platforms", "agents.detectModels",
        "agents.draft", "agents.defaults", "agents.subscribeSpace", "agents.unsubscribeSpace", "remote.endpoint",
        // Browsing files: listing, going to a folder, searching and reading parts of a file.
        "fs.tree", "fs.resolve", "fs.readRange", "fs.readBase64", "search.find", "search.grep", "search.types",
    ]

    /// Call a method; also returns the stream-frame mark taken when the answer arrived. A call the link dropped under is
    /// sent again on the next link when that is safe (`safeToResend`), so a link replaced after the app comes back, or
    /// after the network changed, doesn't surface as "connection lost" in whatever view asked.
    func callMarked(_ method: String, _ params: JSON, deadline: TimeInterval? = nil) async throws -> (JSON, Int) {
        // Removing or copying a big folder takes far longer than any other call.
        let deadline = deadline ?? (method == "fs.delete" || method == "fs.copy" ? 30 * 60 : 60)
        let resend = Self.safeToResend(method, params)
        var lost = 0
        while true {
            do {
                return try await callOnce(method, params, deadline: deadline)
            } catch is LinkLost {
                lost += 1
                guard resend, lost <= 2, !closed else { throw MelonKitError.offline(Self.lostText) }
            }
        }
    }

    private func callOnce(_ method: String, _ params: JSON, deadline: TimeInterval) async throws -> (JSON, Int) {
        try await ensureConnected()
        guard let l = link else { throw MelonKitError.offline(L("Not connected.")) }
        let id = nextId
        nextId += 1
        let frame: JSON = ["t": "req", "id": .number(Double(id)), "method": .string(method), "params": params,
                           "dl": .number((deadline * 1000).rounded())]
        let gen = l.generation
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                pending[id] = cont
                if !Self.safeToResend(method, params) { unsafePending.insert(id) }
                timers[id] = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(deadline + 1.5))
                    guard !Task.isCancelled else { return }
                    await self?.expire(id, method: method)
                }
                Task { await l.channel.send(type: .rpc, json: frame) }
            }
        } onCancel: {
            Task { await self.cancelCall(id, gen) }
        }
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON { try await callMarked(method, params).0 }

    private func cancelCall(_ id: Int, _ gen: Int) async {
        guard let c = pending.removeValue(forKey: id) else { return }
        unsafePending.remove(id)
        timers.removeValue(forKey: id)?.cancel()
        c.resume(throwing: CancellationError())
        if let l = link, l.generation == gen { await l.channel.send(type: .rpc, json: ["t": "cancel", "id": .number(Double(id))]) }
    }

    private func expire(_ id: Int, method: String) async {
        guard let c = pending.removeValue(forKey: id) else { return }
        unsafePending.remove(id)
        timers[id] = nil
        c.resume(throwing: MelonKitError.server(code: "deadline_exceeded", message: L("{method} took too long.", ["method": method])))
        await link?.channel.send(type: .rpc, json: ["t": "cancel", "id": .number(Double(id))])
    }

    /// Send a raw app message (terminal input). Dropped while disconnected.
    func send(_ frame: JSON) async {
        guard let l = link else { return }
        await l.channel.send(type: .rpc, json: frame)
    }
}

// MARK: - The public session

/// `RemoteSession` over one server link.
/// Translates Space ids between the app's synced ids and the server's (`SpaceMap`) on everything it sends and receives.
final class RemoteConnection: RemoteSession {
    let environmentId: String
    let core: ConnectionCore
    let hub: EventHub
    let spaceMap: SpaceMapBox

    init(core: ConnectionCore, hub: EventHub, serverId: String, spaceMap: SpaceMapBox = SpaceMapBox()) {
        self.core = core
        self.hub = hub
        self.spaceMap = spaceMap
        environmentId = serverId
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON { try await callMarked(method, params).0 }

    /// `call`, plus the stream-frame mark taken when the answer arrived (terminals).
    func callMarked(_ method: String, _ params: JSON) async throws -> (JSON, Int) {
        let map = spaceMap.value
        let (r, mark) = try await core.callMarked(method, map.translate(params, method: method, .toServer))
        return (map.translate(r, method: method, .toSynced), mark)
    }

    func events() -> AsyncStream<RemoteEvent> {
        let source = hub.subscribe()
        let box = spaceMap
        return AsyncStream(bufferingPolicy: .bufferingNewest(2048)) { cont in
            let t = Task {
                for await e in source {
                    cont.yield(RemoteEvent(name: e.name, payload: box.value.translate(e.payload, method: e.name, .toSynced), seq: e.seq))
                }
                cont.finish()
            }
            cont.onTermination = { _ in t.cancel() }
        }
    }

    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        // A terminal the phone made itself is the phone's to size, even though it has a stable sid.
        try await PtyStream.open(conn: self, spaceId: spaceId, sid: sid, cols: cols, rows: rows,
                                 resize: resize || (sid?.hasPrefix(phoneTerminalSidPrefix) ?? false))
    }
}
