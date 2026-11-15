import Foundation
import Network

/// Connections to the computers that own synced Spaces: the grant flow through Melon Cloud, pairing, one shared link per
/// environment, statuses for the UI, and reconnects on network changes and foregrounding.
@MainActor
final class EnvironmentService: EnvironmentImpl {
    let device: DeviceKey
    let secure: SecureStore
    weak var hub: EnvironmentHub?
    /// Nil in a build without Melon Cloud (direct pairing still works).
    var sync: SyncService?
    var cloud: CloudAPI?

    private var records: [String: EnvironmentRecord] = [:]
    private var connections: [String: RemoteConnection] = [:]
    private var spacesByEnv: [String: Set<String>] = [:]
    private var linkStates: [String: LinkState] = [:]
    private let path = NWPathMonitor()
    private var lastPath: NWPath.Status?
    /// One access/pair/connect flow per Space at a time (several tool views open together).
    private var inflight: [String: Task<RemoteSession, Error>] = [:]

    /// How long a pending grant is waited for before giving up.
    var grantTimeout: Duration = .seconds(120)

    init(device: DeviceKey, secure: SecureStore, hub: EnvironmentHub) {
        self.device = device
        self.secure = secure
        self.hub = hub
        for r in secure.codable([EnvironmentRecord].self, "environments") ?? [] { records[r.environmentId] = r }
        path.pathUpdateHandler = { [weak self] p in
            Task { @MainActor in
                guard let self else { return }
                let first = self.lastPath == nil
                self.lastPath = p.status
                // Any path update after the first (interface switch, Wi-Fi back) re-probes the links.
                if !first, p.status == .satisfied { await self.reconnectAll() }
            }
        }
        path.start(queue: .main)
    }

    var pairedEnvironments: [String] { records.keys.sorted() }

    func record(_ envId: String) -> EnvironmentRecord? { records[envId] }

    private func saveRecords() {
        secure.setCodable(records.values.sorted { $0.environmentId < $1.environmentId }, for: "environments")
    }

    private var resolver: EndpointResolver {
        guard let cloud else { return EndpointResolver(relayHeaders: nil) }
        return EndpointResolver(relayHeaders: { url in try await cloud.webSocketHeaders(url: url) })
    }

    // MARK: Connections

    func connection(for record: EnvironmentRecord) -> RemoteConnection {
        if let c = connections[record.environmentId] { return c }
        let envId = record.environmentId
        let hub = EventHub()
        let core = ConnectionCore(record: record, device: device, hub: hub, resolver: resolver,
                                  onState: { [weak self] s in Task { @MainActor in self?.linkChanged(envId, s) } },
                                  onRecord: { [weak self] r in Task { @MainActor in self?.recordChanged(r) } })
        let c = RemoteConnection(core: core, hub: hub, environmentId: envId)
        connections[envId] = c
        return c
    }

    private func recordChanged(_ r: EnvironmentRecord) {
        guard records[r.environmentId] != nil, records[r.environmentId] != r else { return }
        records[r.environmentId] = r
        saveRecords()
    }

    private func linkChanged(_ envId: String, _ s: LinkState) {
        linkStates[envId] = s
        let status: EnvironmentStatus = switch s {
        case .connecting: .connecting
        case .connected(let k): .connected(route: k)
        case .offline(let why): .offline(why)
        case .revoked: .revoked
        case .identityMismatch: .offline(MelonKitError.identityMismatch.errorDescription ?? "Pair again.")
        }
        hub?.environmentStatuses[envId] = status
        for sid in spacesByEnv[envId] ?? [] { hub?.statuses[sid] = status }
    }

    private func setStatus(_ spaceId: String, _ s: EnvironmentStatus) { hub?.statuses[spaceId] = s }

    // MARK: EnvironmentImpl

    func session(for spaceId: String, hub: EnvironmentHub) async throws -> RemoteSession {
        if let t = inflight[spaceId] { return try await t.value }
        let t = Task { try await self.openSession(for: spaceId) }
        inflight[spaceId] = t
        defer { inflight[spaceId] = nil }
        return try await t.value
    }

    private func openSession(for spaceId: String) async throws -> RemoteSession {
        guard let sync else { throw MelonKitError.cloudUnavailable }
        guard await cloud?.tokens != nil else { throw MelonKitError.notSignedIn }
        var share = sync.shares[spaceId]
        if share?.state != .active { try? await sync.refreshShares(); share = sync.shares[spaceId] }
        // A kept copy keeps the access it was given (stopping with "keep" revokes nothing); it just can't ask for new access.
        let keptWithAccess = share?.state == .detached && sync.grant(for: spaceId)?.state == .active
        guard let share, share.state == .active || keptWithAccess else {
            setStatus(spaceId, .notShared)
            throw MelonKitError.noAccess("This Space isn't shared from its computer.")
        }

        var grant = sync.grant(for: spaceId)
        if grant == nil || grant?.state == .revoked {
            do { grant = try await sync.requestAccess(spaceId: spaceId) } catch let e as CloudError { throw e.kitError }
        }
        let clock = ContinuousClock()
        let deadline = clock.now + grantTimeout
        while var g = grant, g.state == .pending {
            setStatus(spaceId, .requestingAccess)
            await sync.waitForSharesChange(timeout: .seconds(5))     // the live "grant" message usually arrives first
            if sync.grant(for: spaceId) == nil || sync.grant(for: spaceId)?.state == .pending { try? await sync.refreshShares() }
            g = sync.grant(for: spaceId) ?? g
            grant = g
            if g.state == .pending, clock.now > deadline {
                setStatus(spaceId, .offline("The computer didn't answer. Open Melon on it and try again."))
                throw MelonKitError.offline("The computer that owns this Space didn't answer. Open Melon on it and try again.")
            }
        }
        guard let grant, grant.state == .active else {
            setStatus(spaceId, .revoked)
            throw MelonKitError.noAccess("Access to this Space was revoked on its computer.")
        }
        guard let envId = grant.environmentId ?? grant.pairing?.environmentId ?? grant.paired?.environmentId ?? share.environmentId else {
            throw MelonKitError.protocolError("The grant names no environment.")
        }
        spacesByEnv[envId, default: []].insert(spaceId)
        setStatus(spaceId, .connecting)

        // Pair when this device isn't paired with that environment yet (a `paired` grant means it already is).
        if records[envId] == nil {
            guard let pairing = grant.pairing else {
                setStatus(spaceId, .offline("Pair this phone with the computer again."))
                throw MelonKitError.noAccess("This phone isn't paired with that computer any more. Remove and re-add access on the computer.")
            }
            try await pairWithGrant(pairing, spaceId: spaceId)
        }
        let extra = (grant.routes ?? []) + (grant.paired?.routes ?? []) + (grant.pairing?.routes ?? [])
        guard let record = records[envId] else { throw MelonKitError.noAccess("Pair this phone with the computer again.") }
        let conn = connection(for: record)
        if !extra.isEmpty { await conn.core.update(routes: extra) }
        if let s = linkStates[envId] { linkChanged(envId, s) }
        do {
            try await conn.core.ensureConnected()
        } catch MelonKitError.noAccess where grant.pairing != nil && (grant.pairing!.expiresAt == 0 || grant.pairing!.expiresAt / 1000 > Date().timeIntervalSince1970) {
            // The computer forgot this device (revoked, data reset): a fresh pairing came with the grant.
            await dropConnection(envId)
            try await pairWithGrant(grant.pairing!, spaceId: spaceId)
            try await connection(for: records[envId]!).core.ensureConnected()
        }
        let live = connections[envId]!
        if grant.paired != nil { await ensureVisible(spaceId, on: live) }
        return live
    }

    private func pairWithGrant(_ pairing: GrantPairing, spaceId: String) async throws {
        let link = try PairingLink(url: pairing.url, extraRoutes: pairing.routes)
        guard link.environmentId == pairing.environmentId, link.fingerprint == pairing.fingerprint.lowercased() else {
            throw MelonKitError.identityMismatch
        }
        var r = try await Pairing.pair(link, device: device, deviceName: DeviceInfo.name, resolver: resolver)
        if r.tlsFingerprint == nil { r.tlsFingerprint = pairing.tlsFingerprint }
        records[r.environmentId] = r
        saveRecords()
    }

    /// A Space added to an existing pairing's allow-list may need a fresh session before the Core shows it.
    private func ensureVisible(_ spaceId: String, on conn: RemoteConnection) async {
        if let list = try? await conn.call("spaces.list", [:]).array, list.contains(where: { $0["id"]?.string == spaceId }) { return }
        await conn.core.reconnectNow()
        _ = try? await conn.call("spaces.list", [:])
    }

    private func dropConnection(_ envId: String) async {
        if let c = connections.removeValue(forKey: envId) { await c.core.close() }
    }

    func session(environmentId: String) async throws -> RemoteSession {
        guard let r = records[environmentId] else { throw MelonKitError.noAccess("This phone isn't paired with that computer.") }
        let c = connection(for: r)
        try await c.core.ensureConnected()
        return c
    }

    func pair(url: String, hub: EnvironmentHub) async throws {
        let link = try PairingLink(url: url)
        let r = try await Pairing.pair(link, device: device, deviceName: DeviceInfo.name, resolver: resolver)
        await dropConnection(r.environmentId)
        records[r.environmentId] = r
        saveRecords()
        try await connection(for: r).core.ensureConnected()
    }

    func forget(environmentId: String) async {
        await dropConnection(environmentId)
        records[environmentId] = nil
        saveRecords()
        hub?.environmentStatuses[environmentId] = nil
    }

    func reconnectAll(hub: EnvironmentHub) async { await reconnectAll() }

    func reconnectAll() async {
        let cores = connections.values.map(\.core)
        await withTaskGroup(of: Void.self) { g in
            for c in cores { g.addTask { await c.reconnectNow() } }
        }
    }

    /// Shares or grants changed: Spaces whose share stopped or whose grant was revoked lose their status.
    func sharesChanged() {
        guard let sync, let hub else { return }
        for (sid, _) in hub.statuses {
            let share = sync.shares[sid]
            if share == nil || share?.state != .active { hub.statuses[sid] = .notShared; continue }
            if sync.grant(for: sid)?.state == .revoked { hub.statuses[sid] = .revoked }
        }
    }
}
