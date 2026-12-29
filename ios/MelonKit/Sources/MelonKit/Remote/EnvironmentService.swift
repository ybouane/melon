import Foundation
import MelonVault
#if canImport(Network)
import Network
#endif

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

    /// Servers this phone is narrowing account access on right now (the account proof is offered even though the Space
    /// that was switched off no longer asks for it).
    private var narrowing = Set<String>()
    /// Account access narrowings not applied yet (server unreachable): server id → server Space ids to remove.
    private var pendingNarrow: [String: [String]] = [:]
    private var flushing = Set<String>()

    /// Look for paired servers on the local network (Bonjour) while the app is in front. Off unless the app turns it on
    /// (tests and previews never browse).
    var discoversNearby = false { didSet { updateBrowsing() } }
    private var foreground = true
    private let nearbyBrowser = NearbyBrowser()
    /// Bonjour's finds by advertised sid.
    private var nearbyFinds: [String: [Route]] = [:]

    /// How long a pending grant is waited for before giving up.
    var grantTimeout: Duration = .seconds(120)
    static let recordsAccount = "environments"
    static let narrowAccount = "account-access-narrow"

    init(device: DeviceIdentity, secure: SecureStore, hub: EnvironmentHub) {
        self.device = device
        self.secure = secure
        self.hub = hub
        identity = device.session(name: DeviceInfo.name)
        let raw = secure.data(Self.recordsAccount)
        for r in ServerRecord.decodeAll(raw) { records[r.serverId] = r }
        if raw != nil { saveRecords() } // rewrite migrated v1 records in the current shape
        pendingNarrow = secure.codable([String: [String]].self, Self.narrowAccount) ?? [:]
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
        nearbyBrowser.onChange = { [weak self] finds in self?.nearbyChanged(finds) }
    }

    var pairedServerIds: [String] { records.keys.sorted() }

    func record(_ serverId: String) -> ServerRecord? { records[serverId] }

    private func saveRecords() {
        secure.setCodable(records.values.sorted { $0.serverId < $1.serverId }, for: Self.recordsAccount)
        publishServers()
        updateBrowsing()
    }

    // MARK: Nearby servers and the foreground

    func setForeground(_ on: Bool) {
        guard on != foreground else { return }
        foreground = on
        updateBrowsing()
        for c in connections.values.map(\.core) { Task { await c.setForeground(on) } }
    }

    /// Browse only in front and only with a paired server to look for; stopping forgets what was found (addresses may
    /// differ by the time the app comes back, and browsing again finds them within a second).
    private func updateBrowsing() {
        let sids = Set(records.values.filter(\.isPinned).map { NearbyServers.sid(serverId: $0.serverId) })
        let want = discoversNearby && foreground && !sids.isEmpty
        nearbyBrowser.wanted = sids
        if want { nearbyBrowser.start() } else if nearbyBrowser.isRunning { nearbyBrowser.stop() }
    }

    private func nearbyChanged(_ finds: [String: [Route]]) {
        nearbyFinds = finds
        for (serverId, c) in connections {
            let routes = finds[NearbyServers.sid(serverId: serverId)] ?? []
            Task { await c.core.setNearby(routes) }
        }
    }

    private func publishServers() {
        hub?.servers = records.values.map { r in
            PairedServer(id: r.serverId, name: r.name ?? L("Melon Server"), fingerprint: r.isPinned ? r.edPub.flatMap(MelonSecure.displayFingerprint) : nil,
                         needsPairing: r.needsPairing, keyChanged: r.keyChanged == true, addresses: r.routes, spaceIds: r.spaceIds,
                         pairedHere: r.knownThrough == .paired)
        }.sorted { ($0.name.lowercased(), $0.id) < ($1.name.lowercased(), $1.id) }
        publishServerNames()
    }

    /// Server names from the account's server list (`GET /v1/servers`), by server id: each opened from the server's
    /// sealed lease with the keyring, never a name Melon Cloud lists in the clear (it no longer stores any).
    private var cloudServerNames: [String: String] = [:]
    private var serverNamesFetchedAt: ContinuousClock.Instant?
    private var serverNamesTask: Task<Void, Never>?

    /// A pinned server's own name (from its grant or pairing link) wins over its cloud registration's.
    private func publishServerNames() {
        var names = cloudServerNames
        for r in records.values { if let n = SpacePlace.displayName(r.name) { names[r.serverId] = n } }
        if hub?.serverNames != names { hub?.serverNames = names }
    }

    /// Fetch the account's server registrations for their names (at most every few minutes unless `force`).
    func refreshServerNames(force: Bool = false) {
        guard let cloud, serverNamesTask == nil else { return }
        if !force, let at = serverNamesFetchedAt, ContinuousClock.now - at < .seconds(300) { return }
        serverNamesTask = Task { [weak self] in
            defer { self?.serverNamesTask = nil }
            guard await cloud.tokens != nil, let list = try? await cloud.request("GET", "/v1/servers")["servers"]?.array else { return }
            self?.applyServerList(list)
        }
    }

    /// `GET /v1/servers` → names by server id, read from each server's sealed lease (only names fit to show: never an
    /// address). Without the keyring no name is known: the Space record's `serverName` and pinned servers still name them.
    func applyServerList(_ list: [JSON]) {
        var names: [String: String] = [:]
        let keyring = vault?.keyring
        for s in list {
            guard let id = s["serverId"]?.string, let lease = s["lease"], let keyring,
                  let n = SpacePlace.displayName(EndpointLease.sealedName(lease, leaseKey: Vault.leaseKey(keyring, serverId: id)))
            else { continue }
            names[id] = n
        }
        cloudServerNames = names
        serverNamesFetchedAt = .now
        publishServerNames()
    }

    /// The server a Space runs on: its record names it (the one source of truth; a share for older data).
    func serverId(forSpace spaceId: String) -> String? { sync?.environmentId(for: spaceId) }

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
                                  accountProofs: { [weak self] serverId in await self?.accountProofs(serverId: serverId) ?? [] },
                                  onState: { [weak self] s in Task { @MainActor in progress?(s); self?.linkChanged(sid, s) } },
                                  onRecord: { [weak self] r in Task { @MainActor in self?.recordChanged(r) } },
                                  onRoutes: { [weak self] r in Task { @MainActor in self?.routesChanged(sid, r) } })
        let nearby = nearbyFinds[NearbyServers.sid(serverId: sid)] ?? []
        let front = foreground
        Task {
            if !front { await core.setForeground(false) }
            if !nearby.isEmpty { await core.setNearby(nearby) }
        }
        return (core, hub)
    }

    func connection(for record: ServerRecord) -> RemoteConnection {
        if let c = connections[record.serverId] { return c }
        let (core, hub) = makeCore(record)
        let c = RemoteConnection(core: core, hub: hub, serverId: record.serverId, spaceMap: SpaceMapBox(SpaceMap(record.spaceMap)))
        connections[record.serverId] = c
        openedAt[record.serverId] = .now
        return c
    }

    private func recordChanged(_ r: ServerRecord) {
        var r = r
        r.origin = records[r.serverId]?.origin ?? r.origin   // the connection's copy doesn't track how it became known
        guard records[r.serverId] != nil, records[r.serverId] != r else { return }
        records[r.serverId] = r
        saveRecords()
    }

    private func linkChanged(_ serverId: String, _ s: LinkState) {
        linkStates[serverId] = s
        if case .connected = s, pendingNarrow[serverId] != nil { Task { await flushNarrowing(serverId) } }
        let status = Self.status(s)
        hub?.environmentStatuses[serverId] = status
        for sid in records[serverId]?.spaceIds ?? [] where hub?.statuses[sid] != nil || records[serverId] != nil {
            hub?.statuses[sid] = status
        }
    }

    private func routesChanged(_ serverId: String, _ r: LinkRoutes) {
        guard connections[serverId] != nil || records[serverId] != nil else { return }
        if hub?.linkRoutes[serverId] != r { hub?.linkRoutes[serverId] = r }
        for sid in records[serverId]?.spaceIds ?? [] where hub?.spaceLinkRoutes[sid] != r { hub?.spaceLinkRoutes[sid] = r }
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

    /// What a Space with no live status is: `.notConnected` when this phone can open it (account access with the
    /// keyring and a known server, a pinned server that lists it, an active share or a kept copy with its grant), else
    /// `.notShared`.
    func idleStatus(spaceId: String) -> EnvironmentStatus {
        let serverId = serverId(forSpace: spaceId)
        if accountAccessUsable(spaceId: spaceId, serverId: serverId) { return .notConnected }
        // Available on all the account's devices, but nobody wrote its server into the record yet: no Mac to ask, the
        // phone waits for the server id (or tries the account's one server registered under the Space's host name).
        if serverId == nil, accountAccessWanted(spaceId: spaceId) { return .waitingForServer }
        if let r = record(forSpace: spaceId, serverId: serverId) {
            if r.keyChanged == true { return .keyChanged }
            if r.isPinned, r.spaceIds.contains(spaceId) { return .notConnected }
        }
        guard let sync else { return .notShared }
        let grant = sync.grant(for: spaceId)
        switch sync.shares[spaceId]?.state {
        case .active?: return grant?.state == .revoked ? .revoked : .notConnected
        case .detached?: return grant?.state == .active ? .notConnected : .notShared
        default: return .notShared
        }
    }

    func session(for spaceId: String, hub: EnvironmentHub) async throws -> RemoteSession {
        if let t = inflight[spaceId] { return try await t.value }
        let t = Task { try await self.openSession(for: spaceId) }
        inflight[spaceId] = t
        defer { inflight[spaceId] = nil; pruneConnections() }
        return try await t.value
    }

    private func openSession(for spaceId: String) async throws -> RemoteSession {
        // "Available on all my devices": straight to the Space's server with the account proof. Never through another
        // device: no grant, no waiting for the computer that owns the Space.
        if accountAccessWanted(spaceId: spaceId) { return try await openByAccount(spaceId: spaceId) }
        let share = sync?.shares[spaceId]
        let serverId = serverId(forSpace: spaceId) ?? share?.environmentId
        let byAccount = accountAccessUsable(spaceId: spaceId, serverId: serverId)
        // A server this phone already holds a pinned key for admits it by that key (or, refused as unknown, by the
        // account proof): no cloud round trip needed.
        let known = record(forSpace: spaceId, serverId: serverId)
        // The server refused this phone although it offered the account proof: what to say if there's no one to ask.
        var accountRefusal: MelonKitError?
        if let r = known {
            if r.keyChanged == true { setStatus(spaceId, .keyChanged); throw MelonKitError.identityMismatch }
            if r.isPinned {
                if byAccount { await mapAccountSpace(spaceId, on: r.serverId) }
                do { return try await connect(r, spaceId: spaceId) } catch let e as MelonKitError {
                    // Not (or no longer) authorized there: fall through to asking the owner for access.
                    guard case .noAccess = e, sync != nil else { throw e }
                    if byAccount { accountRefusal = e }
                }
            }
        }
        // No pinned server yet: find it through Melon Cloud's sealed lease and connect with the account proof.
        if byAccount, let serverId, known?.isPinned != true {
            do { return try await connectByAccount(spaceId: spaceId, serverId: serverId) } catch let e as MelonKitError {
                // An older server (no account access) or a Space not covered there yet: ask the owner instead.
                guard case .noAccess = e else { throw e }
                accountRefusal = e
            }
        }
        guard let sync else { throw MelonKitError.cloudUnavailable }
        guard await cloud?.tokens != nil else { throw MelonKitError.notSignedIn }
        var current = share
        if current?.state != .active { try? await sync.refreshShares(); current = sync.shares[spaceId] }
        // A kept copy keeps the access it was given (stopping with "keep" revokes nothing); it just can't ask for new access.
        let keptWithAccess = current?.state == .detached && sync.grant(for: spaceId)?.state == .active
        guard let current, current.state == .active || keptWithAccess else {
            // Refused by the server and nobody to ask: say what the server said.
            if let accountRefusal { setStatus(spaceId, .revoked); throw accountRefusal }
            setStatus(spaceId, .notShared)
            throw MelonKitError.noAccess(L("This Space isn't shared from its computer."))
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
                setStatus(spaceId, .offline(L("The computer didn't answer. Open Melon on it and try again.")))
                throw MelonKitError.offline(L("The computer that owns this Space didn't answer. Open Melon on it and try again."))
            }
        }
        guard let grant, grant.state == .active else {
            setStatus(spaceId, .revoked)
            throw MelonKitError.noAccess(L("Access to this Space was revoked on its computer."))
        }
        guard let sealed = grant.sealed else {
            setStatus(spaceId, .offline(L("Update Melon on the computer that owns this Space.")))
            throw MelonKitError.noAccess(L("The computer that owns this Space needs a newer Melon to share it with this phone."))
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
        r.knownThrough(.share)
        if r.edPub == nil { r.edPub = g.edPub }
        if r.name?.isEmpty ?? true { r.name = g.name }
        var map = SpaceMap(r.spaceMap)
        map.merge(g.spaceMap)
        r.spaceMap = map.toServer
        // Statuses and lookups use the app's (synced) ids: the map's keys, and this Space.
        for s in Array(g.spaceMap.keys).sorted() + [spaceId] where !r.spaceIds.contains(s) { r.spaceIds.append(s) }
        records[g.serverId] = r
        saveRecords()
        // The grant is signed by a device of the account and names this Space's server: the Space's record gets that link
        // where it lacks it (an older build dropped it), for every device. Never overwritten.
        sync?.fillServer(spaceId: spaceId, serverId: g.serverId, serverSpaceId: g.spaceMap[spaceId], serverName: SpacePlace.displayName(g.name))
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
        if let r = hub?.linkRoutes[record.serverId], hub?.spaceLinkRoutes[spaceId] != r { hub?.spaceLinkRoutes[spaceId] = r }
        try await conn.core.ensureConnected()
        await ensureVisible(spaceId, on: conn)
        // Connected to the Space's server: its record gets the server's name if it lacks it (only next to that server).
        let r = records[record.serverId] ?? record
        if let name = SpacePlace.displayName(r.name) ?? cloudServerNames[r.serverId], sync?.environmentId(for: spaceId) == r.serverId {
            sync?.fillServer(spaceId: spaceId, serverId: r.serverId, serverSpaceId: nil, serverName: name)
        }
        return conn
    }

    /// A Space added to the device's allow-list may need a fresh session before the server shows it.
    private func ensureVisible(_ spaceId: String, on conn: RemoteConnection) async {
        if let list = try? await conn.call("spaces.list", [:]).array, list.contains(where: { $0["id"]?.string == spaceId }) { return }
        await conn.core.reconnectNow()
    }

    private func dropConnection(_ serverId: String) async {
        if let c = connections.removeValue(forKey: serverId) { await c.core.close() }
        openedAt[serverId] = nil
        linkStates[serverId] = nil
        hub?.linkRoutes[serverId] = nil
        for sid in records[serverId]?.spaceIds ?? [] { hub?.spaceLinkRoutes[sid] = nil }
    }

    func session(environmentId: String) async throws -> RemoteSession {
        guard let r = records[environmentId] ?? records.values.first(where: { $0.environmentId == environmentId }) else {
            throw MelonKitError.noAccess(L("This phone isn't paired with that server."))
        }
        let c = connection(for: r)
        try await c.core.ensureConnected()
        return c
    }

    // MARK: Account access (docs/ACCOUNT-ACCESS.md)

    /// The Space is available to every device of the account, its server is known, and this phone holds the keyring.
    private func accountAccessUsable(spaceId: String, serverId: String?) -> Bool {
        guard let sync, let serverId, !serverId.isEmpty, vault?.keyring != nil else { return false }
        if case .detached? = sync.shares[spaceId]?.state { return false }
        if case .removed? = sync.shares[spaceId]?.state { return false }
        return sync.accountAccess(for: spaceId)
    }

    /// "Available on all my devices" is on for a synced Space (its record says so) and its share wasn't stopped.
    func accountAccessWanted(spaceId: String) -> Bool {
        guard let sync else { return false }
        if case .detached? = sync.shares[spaceId]?.state { return false }
        if case .removed? = sync.shares[spaceId]?.state { return false }
        return sync.accountAccess(for: spaceId)
    }

    /// A Space available to all the account's devices: its server id (record, else a verified host-name match) → the
    /// pinned server or Melon Cloud's sealed lease → Noise over its tunnel with the account proof. Nothing else: a refusal
    /// is the server's answer, not a reason to ask another device.
    private func openByAccount(spaceId: String) async throws -> RemoteSession {
        guard vault?.keyring != nil else {
            setStatus(spaceId, .offline(L("Approve this phone for your Melon account first (Settings › Sync).")))
            throw MelonKitError.noAccess(L("This phone needs your account's key to open this Space: approve it from another device, or use your recovery words."))
        }
        // The Space's record names its server; until a device that knows it writes it there, there's nothing to reach.
        guard let serverId = serverId(forSpace: spaceId) else {
            setStatus(spaceId, .waitingForServer)
            throw MelonKitError.offline(L("This Space doesn't name its server yet. It will once a device that reaches the server syncs it."))
        }
        if let r = record(forSpace: spaceId, serverId: serverId), r.isPinned, r.serverId == serverId {
            if r.keyChanged == true { setStatus(spaceId, .keyChanged); throw MelonKitError.identityMismatch }
            await mapAccountSpace(spaceId, on: r.serverId)
            do { return try await connect(r, spaceId: spaceId) } catch let e as MelonKitError {
                if case .noAccess = e { setStatus(spaceId, .revoked) }
                throw e
            }
        }
        do { return try await connectByAccount(spaceId: spaceId, serverId: serverId) } catch let e as MelonKitError {
            if case .noAccess = e { setStatus(spaceId, .revoked) }
            throw e
        }
    }

    /// The account's access keys for `serverId`, newest epoch first (at most two: a server may not have the rotated key
    /// yet), when one of its Spaces is available to the account's devices or this phone is narrowing access there.
    func accountProofs(serverId: String) -> [SecureAccountProof] {
        guard let keyring = vault?.keyring, let sync else { return [] }
        let wanted = narrowing.contains(serverId) || sync.spaceIds(onServer: serverId).contains { sync.accountAccess(for: $0) }
        guard wanted else { return [] }
        let epochs = keyring.keys.keys.compactMap(Int.init).filter { $0 <= keyring.epoch }.sorted(by: >).prefix(2)
        return epochs.compactMap { e in Vault.accountAccessKey(keyring, serverId: serverId, epoch: e).map { SecureAccountProof(epoch: e, key: $0) } }
    }

    /// Account access names server Space ids: map the synced id to its server id (they differ for a Space on an SSH host).
    private func mapAccountSpace(_ spaceId: String, on serverId: String) async {
        guard let sync, var r = records[serverId] else { return }
        let entry = [spaceId: sync.serverSpaceId(for: spaceId)]
        var map = SpaceMap(r.spaceMap)
        map.merge(entry)
        guard map.toServer != r.spaceMap || !r.spaceIds.contains(spaceId) else { return }
        r.spaceMap = map.toServer
        if !r.spaceIds.contains(spaceId) { r.spaceIds.append(spaceId) }
        records[serverId] = r
        saveRecords()
        if let c = connections[serverId] {
            await c.core.mergeSpaceMap(entry)
            await c.core.noteSpace(spaceId)
            c.spaceMap.set(map)
        }
    }

    /// Pin a server this phone has never reached, from Melon Cloud's discovery: `GET /v1/servers/:id/endpoint` gives its
    /// identity key and newest sealed lease. The key is trusted only because the server id derives from it and the lease
    /// (opened with the keyring's lease key) verifies against it, as a grant's server is.
    private func pinFromCloud(serverId: String) async throws -> ServerRecord {
        if let r = records[serverId], r.isPinned { return r }
        guard let cloud else { throw MelonKitError.cloudUnavailable }
        guard await cloud.tokens != nil else { throw MelonKitError.notSignedIn }
        let found: JSON
        do { found = try await cloud.request("GET", "/v1/servers/\(serverId)/endpoint") } catch let e as CloudError {
            if e.status == 404 { throw MelonKitError.offline(L("This Space's server isn't published to your account yet.")) }
            throw e.kitError
        }
        guard let edPub = found["edPub"]?.string, MelonSecure.serverId(of: edPub) == serverId else {
            throw MelonKitError.protocolError(L("Melon Cloud named another server for this Space."))
        }
        guard let lease = found["lease"], lease != .null else {
            throw MelonKitError.offline(L("This Space's server hasn't said where it can be reached yet. Check that it's on and online."))
        }
        let key = vault?.keyring.flatMap { Vault.leaseKey($0, serverId: serverId) }
        guard case .success = EndpointLease.check(lease, edPub: edPub, newest: nil, leaseKey: key) else {
            throw MelonKitError.offline(L("This Space's server address couldn't be verified."))
        }
        // A connection made for an unpinned (older) record is stopped as "needs pairing": start a fresh one.
        if connections[serverId] != nil { await dropConnection(serverId) }
        var r = records[serverId] ?? ServerRecord(serverId: serverId, edPub: edPub, name: nil)
        r.edPub = edPub
        r.keyChanged = nil
        r.accountAdmitted = true
        r.knownThrough(.account)
        // Named from its sealed lease (the server's own name, which Melon Cloud can't read) when nothing else named it.
        if r.name == nil { r.name = EndpointLease.sealedName(lease, leaseKey: key) }
        records[serverId] = r
        saveRecords()
        let conn = connection(for: r)
        await conn.core.acceptLease(lease, leaseKey: key)
        return records[serverId] ?? r
    }

    private func connectByAccount(spaceId: String, serverId: String) async throws -> RemoteSession {
        setStatus(spaceId, .connecting)
        let r: ServerRecord
        do { r = try await pinFromCloud(serverId: serverId) } catch {
            if case MelonKitError.offline(let why) = error { setStatus(spaceId, .offline(why)) }
            throw error
        }
        await mapAccountSpace(spaceId, on: serverId)
        return try await connect(records[serverId] ?? r, spaceId: spaceId)
    }

    /// The phone switched a Space's "Available on all my devices". Off: narrow the server's account access (allowed to an
    /// account device, §3) so the devices let in that way are signed out; queued until the server can be reached. On:
    /// nothing to do on the server from here (only a device with credentials there may widen it).
    func accountAccessChanged(spaceId: String, on: Bool) {
        guard let sync, let serverId = sync.environmentId(for: spaceId) else { return }
        let serverSpace = sync.serverSpaceId(for: spaceId)
        var list = pendingNarrow[serverId] ?? []
        if on {
            list.removeAll { $0 == serverSpace }
        } else if !list.contains(serverSpace) {
            list.append(serverSpace)
        }
        pendingNarrow[serverId] = list.isEmpty ? nil : list
        secure.setCodable(pendingNarrow, for: Self.narrowAccount)
        if !on { Task { await flushNarrowing(serverId) } }
    }

    /// Narrowings waiting for a server (tests).
    var pendingNarrowings: [String: [String]] { pendingNarrow }

    /// Apply the queued narrowing for one server: `account.access.remove {spaces}` with exactly the Spaces switched off.
    /// Finished (or dropped) when applied, on a server without account access support, or when the server doesn't let
    /// this phone in at all any more (then there's nothing this phone could narrow).
    @discardableResult
    func flushNarrowing(_ serverId: String) async -> Bool {
        guard let remove = pendingNarrow[serverId], !remove.isEmpty, !flushing.contains(serverId) else { return pendingNarrow[serverId] == nil }
        flushing.insert(serverId)
        narrowing.insert(serverId)
        defer { flushing.remove(serverId); narrowing.remove(serverId) }
        func done() {
            // Spaces switched back on meanwhile stay queued only if still listed.
            let left = (pendingNarrow[serverId] ?? []).filter { !remove.contains($0) }
            pendingNarrow[serverId] = left.isEmpty ? nil : left
            secure.setCodable(pendingNarrow, for: Self.narrowAccount)
        }
        do {
            let r = try await pinFromCloud(serverId: serverId)
            let core = connection(for: r).core
            // Server Space ids as they are (no synced-id translation). `remove` can only narrow; removing the last Space
            // turns account access off.
            _ = try await core.call("account.access.remove", ["spaces": .array(remove.map { .string($0) })])
            done()
            return true
        } catch MelonKitError.noAccess {
            done()
            return true
        } catch MelonKitError.server(let code, _) where code == "permission_denied" || code == "not_found" {
            // Not allowed here (a grant-only device), or an older server without account access (`not_found`): drop it,
            // the owner computer applies the setting (§5).
            done()
            return true
        } catch {
            return false
        }
    }

    // MARK: Which connections are needed

    /// When each connection was opened: a fresh one is left alone (its Space may not be in its record yet).
    private var openedAt: [String: ContinuousClock.Instant] = [:]
    private var retained: Set<String>?
    /// How long a new connection is left alone by `retain` (tests shorten it).
    var freshConnectionGrace: Duration = .seconds(30)
    private var pruneLater = false

    /// The Spaces the app lists now. A connection stays only while one of them runs on its server; the others are
    /// closed and show as not connected (one opens again as soon as a Space of that server is used). Nothing is closed
    /// while a Space is being opened, nor in a connection's first half minute (`freshConnectionGrace`).
    func retain(spaceIds: Set<String>) {
        retained = spaceIds
        pruneConnections()
    }

    private func pruneConnections() {
        guard let keep = retained, inflight.isEmpty else { return }
        for (serverId, _) in connections {
            if let at = openedAt[serverId], ContinuousClock.now - at < freshConnectionGrace {
                if !pruneLater {
                    pruneLater = true
                    let wait = freshConnectionGrace - (ContinuousClock.now - at) + .milliseconds(200)
                    Task { [weak self] in
                        try? await Task.sleep(for: wait)
                        self?.pruneLater = false
                        self?.pruneConnections()
                    }
                }
                continue
            }
            let spaces = Set(records[serverId]?.spaceIds ?? [])
            guard spaces.isDisjoint(with: keep) else { continue }
            Task { [weak self] in
                await self?.dropConnection(serverId)
                self?.hub?.environmentStatuses[serverId] = nil
            }
        }
    }

    /// Signed out: the servers known only through the account (account access, shares) go with it; the ones paired
    /// with this phone by their code stay, idle until one of their Spaces is used again.
    func signedOut() async {
        cloudServerNames = [:]
        publishServerNames()
        let gone = records.values.filter { $0.knownThrough != .paired }.map(\.serverId)
        for id in gone {
            await dropConnection(id)
            let spaces = records[id]?.spaceIds ?? []
            records[id] = nil
            hub?.environmentStatuses[id] = nil
            for s in spaces { hub?.statuses[s] = nil }
        }
        pendingNarrow = pendingNarrow.filter { !gone.contains($0.key) }
        secure.setCodable(pendingNarrow, for: Self.narrowAccount)
        if !gone.isEmpty { saveRecords() }
        retained = []
        pruneConnections()
    }

    // MARK: Pairing

    func pair(url: String, progress: @escaping @MainActor (PairingProgress) -> Void) async throws -> PairedServer {
        let link = try PairLink(url)
        guard let invite = link.invite else {
            // No invitation: an address update for a server already paired.
            guard records[link.serverId]?.isPinned == true else {
                throw MelonKitError.protocolError(L("This link has no pairing code. Create a new one on the server."))
            }
            try await updateAddress(serverId: link.serverId, input: url)
            return summary(link.serverId)!
        }
        var record = records[link.serverId] ?? ServerRecord(serverId: link.serverId, edPub: link.edPub, name: link.name)
        record.edPub = link.edPub
        record.keyChanged = nil
        if let n = link.name { record.name = n }
        record.merge(link.routes)
        guard !record.routes.isEmpty else { throw MelonKitError.offline(L("The link has no address to reach the server.")) }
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
        var paired = await core.record
        paired.origin = records[paired.serverId]?.origin
        paired.knownThrough(.paired)
        records[paired.serverId] = paired
        connections[paired.serverId] = RemoteConnection(core: core, hub: hub, serverId: paired.serverId,
                                                        spaceMap: SpaceMapBox(SpaceMap(paired.spaceMap)))
        openedAt[paired.serverId] = .now
        saveRecords()
        linkChanged(paired.serverId, await core.state)
        routesChanged(paired.serverId, await core.routes)
        progress(.paired(serverName: paired.name ?? L("the server")))
        return summary(paired.serverId)!
    }

    private func summary(_ id: String) -> PairedServer? { hub?.servers.first { $0.id == id } }

    func updateAddress(serverId: String, input: String) async throws {
        guard var r = records[serverId], r.isPinned else { throw MelonKitError.noAccess(L("Pair this phone with the server first.")) }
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
        refreshServerNames()
        let cores = connections.values.map(\.core)
        let all = Concurrently<Void>()   // not a task group: see Concurrently
        for c in cores { all.add { await c.reconnectNow() } }
        _ = await all.all()
        for serverId in pendingNarrow.keys.sorted() { await flushNarrowing(serverId) }
    }

    /// The live sync socket says a server published a new lease.
    func endpointChanged(serverId: String) {
        guard let c = connections[serverId] else { return }
        Task { await c.core.leaseChanged() }
    }

    /// Shares or grants changed: Spaces reached through a share whose share stopped (a kept copy keeps an active grant)
    /// or whose grant was revoked lose their status. A Space available to all the account's devices doesn't depend on
    /// shares or grants: its link decides.
    func sharesChanged() {
        defer { refreshServerNames() }
        guard let sync, let hub else { return }
        for (sid, _) in hub.statuses {
            if accountAccessWanted(spaceId: sid) { continue }
            // Nor does one on a server this phone paired with itself: no share is involved there either.
            if let r = record(forSpace: sid, serverId: serverId(forSpace: sid)), r.knownThrough == .paired, r.spaceIds.contains(sid) { continue }
            let share = sync.shares[sid]
            let grant = sync.grant(for: sid)
            let shared = share?.state == .active || (share?.state == .detached && grant?.state == .active)
            if !shared { hub.statuses[sid] = .notShared; continue }
            if grant?.state == .revoked { hub.statuses[sid] = .revoked }
        }
    }
}
