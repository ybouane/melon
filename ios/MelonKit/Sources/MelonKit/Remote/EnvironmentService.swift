import Foundation
import MelonVault
import Network

/// Connections to the Melon Servers that run synced Spaces: QR / link pairing, sealed access grants through Melon Cloud,
/// one shared link per server, statuses for the UI, lease discovery, and reconnects on network changes and foregrounding.
@MainActor
final class EnvironmentService: EnvironmentImpl {
    let device: DeviceIdentity
    let secure: SecureStore
    weak var hub: EnvironmentHub?
    /// Nil in a build without Melon Cloud (QR pairing still works).
    var sync: SyncService?
    var cloud: CloudAPI?
    /// The account keyring opens server addresses Melon Cloud stores sealed (docs/SYNC-E2E.md §6).
    weak var vault: VaultService?
    let identity: SecureIdentity

    private var records: [String: ServerRecord] = [:]
    private var connections: [String: RemoteConnection] = [:]
    private var linkStates: [String: LinkState] = [:]
    private let path = NWPathMonitor()
    private var lastPath: NWPath.Status?
    /// One access/connect flow per Space at a time (several tool views open together).
    private var inflight: [String: Task<RemoteSession, Error>] = [:]
    /// Sealed grants the server refused (revoked there since): ask for access again instead of retrying them.
    private var refusedGrants = Set<String>()

    /// How long a pending grant is waited for before giving up.
    var grantTimeout: Duration = .seconds(120)
    static let recordsAccount = "environments"

    init(device: DeviceIdentity, secure: SecureStore, hub: EnvironmentHub) {
        self.device = device
        self.secure = secure
        self.hub = hub
        identity = device.session(name: DeviceInfo.name)
        let raw = secure.data(Self.recordsAccount)
        for r in ServerRecord.decodeAll(raw) { records[r.serverId] = r }
        if raw != nil { saveRecords() } // rewrite migrated v1 records in the current shape
        hub.deviceFingerprint = device.fingerprint
        hub.deviceFingerprintWords = device.fingerprintWords
        for r in records.values {
            if r.keyChanged == true { hub.environmentStatuses[r.serverId] = .keyChanged }
            else if r.needsPairing { hub.environmentStatuses[r.serverId] = .needsPairing }
        }
        publishServers()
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

    var pairedServerIds: [String] { records.keys.sorted() }

    func record(_ serverId: String) -> ServerRecord? { records[serverId] }

    private func saveRecords() {
        secure.setCodable(records.values.sorted { $0.serverId < $1.serverId }, for: Self.recordsAccount)
        publishServers()
    }

    private func publishServers() {
        hub?.servers = records.values.map { r in
            PairedServer(id: r.serverId, name: r.name ?? "Melon Server", fingerprint: r.isPinned ? r.edPub.flatMap(MelonSecure.displayFingerprint) : nil,
                         needsPairing: r.needsPairing, keyChanged: r.keyChanged == true, addresses: r.routes, spaceIds: r.spaceIds)
        }.sorted { ($0.name.lowercased(), $0.id) < ($1.name.lowercased(), $1.id) }
    }

    /// Melon Cloud discovery: the server's newest lease (`GET /v1/servers/:id/endpoint`), when signed in.
    private var leaseFetcher: (@Sendable (String) async -> CloudLease?)? {
        guard let cloud else { return nil }
        return { [weak vault] serverId in
            guard await cloud.tokens != nil,
                  let lease = try? await cloud.request("GET", "/v1/servers/\(serverId)/endpoint")["lease"] else { return nil }
            let key = await MainActor.run { vault?.keyring.flatMap { Vault.leaseKey($0, serverId: serverId) } }
            return CloudLease(lease: lease, leaseKey: key)
        }
    }

    // MARK: Connections

    private func makeCore(_ record: ServerRecord, invite: SecureInvite? = nil, progress: (@MainActor (LinkState) -> Void)? = nil)
        -> (ConnectionCore, EventHub) {
        let sid = record.serverId
        let hub = EventHub()
        let core = ConnectionCore(record: record, identity: identity, hub: hub, invite: invite, fetchLease: leaseFetcher,
                                  onState: { [weak self] s in Task { @MainActor in progress?(s); self?.linkChanged(sid, s) } },
                                  onRecord: { [weak self] r in Task { @MainActor in self?.recordChanged(r) } })
        return (core, hub)
    }

    func connection(for record: ServerRecord) -> RemoteConnection {
        if let c = connections[record.serverId] { return c }
        let (core, hub) = makeCore(record)
        let c = RemoteConnection(core: core, hub: hub, serverId: record.serverId, spaceMap: SpaceMapBox(SpaceMap(record.spaceMap)))
        connections[record.serverId] = c
        return c
    }

    private func recordChanged(_ r: ServerRecord) {
        guard records[r.serverId] != nil, records[r.serverId] != r else { return }
        records[r.serverId] = r
        saveRecords()
    }

    private func linkChanged(_ serverId: String, _ s: LinkState) {
        linkStates[serverId] = s
        let status = Self.status(s)
        hub?.environmentStatuses[serverId] = status
        for sid in records[serverId]?.spaceIds ?? [] where hub?.statuses[sid] != nil || records[serverId] != nil {
            hub?.statuses[sid] = status
        }
    }

    static func status(_ s: LinkState) -> EnvironmentStatus {
        switch s {
        case .connecting, .waitingForApproval: .connecting
        case .connected(let k): .connected(route: k)
        case .offline(let why): .offline(why)
        case .revoked: .revoked
        case .keyChanged: .keyChanged
        case .needsPairing: .needsPairing
        }
    }

    private func setStatus(_ spaceId: String, _ s: EnvironmentStatus) { hub?.statuses[spaceId] = s }

    /// The record of the server a Space runs on: the one that lists it, or the share's server id (or legacy alias).
    private func record(forSpace spaceId: String, serverId: String?) -> ServerRecord? {
        if let serverId, let r = records[serverId] { return r }
        if let serverId, let r = records.values.first(where: { $0.environmentId == serverId }) { return r }
        return records.values.first { $0.spaceIds.contains(spaceId) && $0.isPinned }
    }

    // MARK: EnvironmentImpl

    func session(for spaceId: String, hub: EnvironmentHub) async throws -> RemoteSession {
        if let t = inflight[spaceId] { return try await t.value }
        let t = Task { try await self.openSession(for: spaceId) }
        inflight[spaceId] = t
        defer { inflight[spaceId] = nil }
        return try await t.value
    }

    private func openSession(for spaceId: String) async throws -> RemoteSession {
        let share = sync?.shares[spaceId]
        // A server this phone already holds a pinned key for admits it by that key: no cloud round trip needed.
        if let r = record(forSpace: spaceId, serverId: sync?.environmentId(for: spaceId) ?? share?.environmentId) {
            if r.keyChanged == true { setStatus(spaceId, .keyChanged); throw MelonKitError.identityMismatch }
            if r.isPinned {
                do { return try await connect(r, spaceId: spaceId) } catch let e as MelonKitError {
                    // Not (or no longer) authorized there: fall through to asking the owner for access.
                    guard case .noAccess = e, sync != nil else { throw e }
                }
            }
        }
        guard let sync else { throw MelonKitError.cloudUnavailable }
        guard await cloud?.tokens != nil else { throw MelonKitError.notSignedIn }
        var current = share
        if current?.state != .active { try? await sync.refreshShares(); current = sync.shares[spaceId] }
        // A kept copy keeps the access it was given (stopping with "keep" revokes nothing); it just can't ask for new access.
        let keptWithAccess = current?.state == .detached && sync.grant(for: spaceId)?.state == .active
        guard let current, current.state == .active || keptWithAccess else {
            setStatus(spaceId, .notShared)
            throw MelonKitError.noAccess("This Space isn't shared from its computer.")
        }

        var grant = sync.grant(for: spaceId)
        if grant == nil || grant?.state == .revoked || grant.map({ refusedGrants.contains($0.id) }) == true {
            do { grant = try await sync.requestAccess(spaceId: spaceId) } catch let e as CloudError { throw e.kitError }
        }
        let clock = ContinuousClock()
        let deadline = clock.now + grantTimeout
        // An issued grant's sealed box follows its activation closely: wait a little for it before giving up.
        let sealedDeadline = clock.now + .seconds(15)
        while let g = grant, g.state == .pending || (g.state == .active && g.sealed == nil && clock.now < sealedDeadline) {
            setStatus(spaceId, .requestingAccess)
            await sync.waitForSharesChange(timeout: .seconds(5))     // the live "grant" message usually arrives first
            if sync.grant(for: spaceId)?.state != .active || sync.grant(for: spaceId)?.sealed == nil { try? await sync.refreshShares() }
            grant = sync.grant(for: spaceId) ?? g
            if grant?.state == .pending, clock.now > deadline {
                setStatus(spaceId, .offline("The computer didn't answer. Open Melon on it and try again."))
                throw MelonKitError.offline("The computer that owns this Space didn't answer. Open Melon on it and try again.")
            }
        }
        guard let grant, grant.state == .active else {
            setStatus(spaceId, .revoked)
            throw MelonKitError.noAccess("Access to this Space was revoked on its computer.")
        }
        guard let sealed = grant.sealed else {
            setStatus(spaceId, .offline("Update Melon on the computer that owns this Space."))
            throw MelonKitError.noAccess("The computer that owns this Space needs a newer Melon to share it with this phone.")
        }
        let opened: OpenedGrant
        do {
            opened = try SealedGrant.open(sealed, encryption: device.encryption, accountKeys: try await sync.accountDeviceKeys())
        } catch let e as CloudError {
            throw e.kitError
        } catch let e as GrantError {
            setStatus(spaceId, .offline(e.localizedDescription))
            throw MelonKitError.noAccess(e.localizedDescription)
        }
        let record = await pin(opened, spaceId: spaceId)
        do {
            return try await connect(record, spaceId: spaceId)
        } catch MelonKitError.noAccess(let why) {
            refusedGrants.insert(grant.id)
            setStatus(spaceId, .revoked)
            throw MelonKitError.noAccess(why)
        }
    }

    /// Pin the server a verified grant names (the owner already authorized this phone's key on it).
    private func pin(_ g: OpenedGrant, spaceId: String) async -> ServerRecord {
        var r = records[g.serverId] ?? ServerRecord(serverId: g.serverId, edPub: g.edPub, name: g.name)
        if r.edPub == nil { r.edPub = g.edPub }
        if r.name?.isEmpty ?? true { r.name = g.name }
        var map = SpaceMap(r.spaceMap)
        map.merge(g.spaceMap)
        r.spaceMap = map.toServer
        // Statuses and lookups use the app's (synced) ids: the map's keys, and this Space.
        for s in Array(g.spaceMap.keys).sorted() + [spaceId] where !r.spaceIds.contains(s) { r.spaceIds.append(s) }
        records[g.serverId] = r
        saveRecords()
        let conn = connection(for: r)
        await conn.core.mergeSpaceMap(g.spaceMap)
        conn.spaceMap.set(map)
        for s in r.spaceIds { await conn.core.noteSpace(s) }
        await conn.core.acceptLease(g.lease)
        return records[g.serverId] ?? r
    }

    private func connect(_ record: ServerRecord, spaceId: String) async throws -> RemoteSession {
        let conn = connection(for: record)
        await conn.core.noteSpace(spaceId)
        if var r = records[record.serverId], !r.spaceIds.contains(spaceId) {
            r.spaceIds.append(spaceId)
            records[record.serverId] = r
        }
        if let s = linkStates[record.serverId] { linkChanged(record.serverId, s) } else { setStatus(spaceId, .connecting) }
        try await conn.core.ensureConnected()
        await ensureVisible(spaceId, on: conn)
        return conn
    }

    /// A Space added to the device's allow-list may need a fresh session before the server shows it.
    private func ensureVisible(_ spaceId: String, on conn: RemoteConnection) async {
        if let list = try? await conn.call("spaces.list", [:]).array, list.contains(where: { $0["id"]?.string == spaceId }) { return }
        await conn.core.reconnectNow()
    }

    private func dropConnection(_ serverId: String) async {
        if let c = connections.removeValue(forKey: serverId) { await c.core.close() }
        linkStates[serverId] = nil
    }

    func session(environmentId: String) async throws -> RemoteSession {
        guard let r = records[environmentId] ?? records.values.first(where: { $0.environmentId == environmentId }) else {
            throw MelonKitError.noAccess("This phone isn't paired with that server.")
        }
        let c = connection(for: r)
        try await c.core.ensureConnected()
        return c
    }

    // MARK: Pairing

    func pair(url: String, progress: @escaping @MainActor (PairingProgress) -> Void) async throws -> PairedServer {
        let link = try PairLink(url)
        guard let invite = link.invite else {
            // No invitation: an address update for a server already paired.
            guard records[link.serverId]?.isPinned == true else {
                throw MelonKitError.protocolError("This link has no pairing code. Create a new one on the server.")
            }
            try await updateAddress(serverId: link.serverId, input: url)
            return summary(link.serverId)!
        }
        var record = records[link.serverId] ?? ServerRecord(serverId: link.serverId, edPub: link.edPub, name: link.name)
        record.edPub = link.edPub
        record.keyChanged = nil
        if let n = link.name { record.name = n }
        record.merge(link.routes)
        guard !record.routes.isEmpty else { throw MelonKitError.offline("The link has no address to reach the server.") }
        await dropConnection(link.serverId)
        progress(.connecting)
        let words = device.fingerprintWords
        let (core, hub) = makeCore(record, invite: invite) { s in
            if case .waitingForApproval(let fp, let exp) = s {
                progress(.waitingForApproval(words: words, fingerprint: fp, expiresAt: exp.map { Date(timeIntervalSince1970: $0 / 1000) }))
            }
        }
        do {
            try await withTaskCancellationHandler {
                try await core.ensureConnected()
            } onCancel: {
                Task { await core.close() }
            }
        } catch {
            await core.close()
            if case MelonKitError.noAccess(let why) = error { throw MelonKitError.noAccess(why) }
            throw error
        }
        let paired = await core.record
        records[paired.serverId] = paired
        connections[paired.serverId] = RemoteConnection(core: core, hub: hub, serverId: paired.serverId,
                                                        spaceMap: SpaceMapBox(SpaceMap(paired.spaceMap)))
        saveRecords()
        linkChanged(paired.serverId, await core.state)
        progress(.paired(serverName: paired.name ?? "the server"))
        return summary(paired.serverId)!
    }

    private func summary(_ id: String) -> PairedServer? { hub?.servers.first { $0.id == id } }

    func updateAddress(serverId: String, input: String) async throws {
        guard var r = records[serverId], r.isPinned else { throw MelonKitError.noAccess("Pair this phone with the server first.") }
        let routes = try AddressInput.routes(from: input, serverId: serverId)
        if let c = connections[serverId] {
            await c.core.addRoutes(routes)
            r = await c.core.record
            records[serverId] = r
            saveRecords()
            await c.core.reconnectNow()
        } else {
            r.merge(routes)
            records[serverId] = r
            saveRecords()
        }
    }

    func forget(environmentId: String) async {
        await dropConnection(environmentId)
        let spaces = records[environmentId]?.spaceIds ?? []
        records[environmentId] = nil
        saveRecords()
        hub?.environmentStatuses[environmentId] = nil
        for s in spaces { hub?.statuses[s] = nil }
    }

    func reconnectAll(hub: EnvironmentHub) async { await reconnectAll() }

    func reconnectAll() async {
        let cores = connections.values.map(\.core)
        await withTaskGroup(of: Void.self) { g in
            for c in cores { g.addTask { await c.reconnectNow() } }
        }
    }

    /// The live sync socket says a server published a new lease.
    func endpointChanged(serverId: String) {
        guard let c = connections[serverId] else { return }
        Task { await c.core.leaseChanged() }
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
