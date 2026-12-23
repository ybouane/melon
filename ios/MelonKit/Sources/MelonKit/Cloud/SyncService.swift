import Foundation
import OSLog
import MelonVault
import Network

/// The phone's side of Melon Cloud sync: pulls the synced Spaces' records (kept on disk so the drawer works offline),
/// pushes the web-tab edits made on the phone, follows shares/grants/purges, and listens on `/v1/sync/live`.
/// With encrypted sync (docs/SYNC-E2E.md) records travel sealed with the account keyring (VaultService): pushes are
/// sealed, pulls opened, a record that doesn't open is ignored, and nothing is pushed or applied while the phone doesn't
/// have the key. Passwords go to the Keychain (PasswordVault), never the cache file.
@MainActor
final class SyncService: SyncImpl {
    struct Rec: Codable, Equatable, Sendable {
        var data: JSON?
        var hlc: String
        /// The epoch it was sealed under (nil: not sealed yet, or from before encrypted sync).
        var e: Int? = nil
    }

    struct Cache: Codable, Sendable {
        var accountId: String?
        var cursor = 0
        var records: [String: Rec] = [:]     // live records only (tombstones remove the key)
        var outbox: [String: Rec] = [:]      // the phone's writes not yet acknowledged (data nil = tombstone)
        var clock = HybridClock()
        var shares: [SpaceShare] = []
        var grants: [SpaceGrant] = []
        var deviceNames: [String: String] = [:]
    }

    let api: CloudAPI
    weak var store: SyncedSpacesStore?
    /// The account key (nil in tests of the legacy protocol: plain records, as before).
    weak var vault: VaultService?
    /// How many older-epoch records one sync round re-encrypts (after a rotation).
    var reencryptBatch = 100
    private(set) var cache = Cache()
    private var deviceId = "local"
    private var active = false
    private var running = false
    private var again = false
    private var liveTask: Task<Void, Never>?
    private var pollTask: Task<Void, Never>?
    private var pushSoon: Task<Void, Never>?
    private var saveSoon: Task<Void, Never>?
    private var lastDevicesFetch = Date.distantPast
    private let path = NWPathMonitor()
    private var shareWaiters: [CheckedContinuation<Void, Never>] = []
    /// Told after every shares refresh (the environment hub reacts to revocations and new grants).
    var onSharesChanged: (() -> Void)?
    /// Told when a server published a new endpoint lease (live `{"type":"endpoint","serverId"}`).
    var onEndpoint: ((String) -> Void)?
    /// Told on every live `changed` frame (notes keep their own cursor and pull then too, docs/NOTES.md §7.1).
    var onCloudChanged: (() -> Void)?
    /// Told after each round that had the account key (notes catch up once the key arrives).
    var onKeyedRound: (() -> Void)?
    /// Told when the vault was reset (every synced record is gone, notes included).
    var onVaultReset: (() -> Void)?

    private let cacheFile: URL

    init(api: CloudAPI, store: SyncedSpacesStore, cacheFile: URL? = nil) {
        self.api = api
        self.store = store
        self.cacheFile = cacheFile ?? MelonPaths.support.appendingPathComponent("sync-cache.json")
        path.pathUpdateHandler = { [weak self] p in
            Task { @MainActor in
                guard let self, self.active else { return }
                if p.status == .satisfied { self.syncSoon() } else { self.store?.status = .offline }
            }
        }
        path.start(queue: .main)
    }

    // MARK: Lifecycle

    /// Sign-in or sign-out happened.
    func accountChanged() async {
        let tokens = await api.tokens
        vault?.accountChanged(tokens)
        guard let t = tokens else { stop(clear: true); return }
        deviceId = t.deviceId
        if !active {
            load()
            if cache.accountId != t.accountId { cache = Cache(); cache.accountId = t.accountId; save() }
            active = true
            rebuild()
            startLive()
            startPoll()
        }
        syncSoon()
    }

    func stop(clear: Bool) {
        active = false
        liveTask?.cancel(); liveTask = nil
        pollTask?.cancel(); pollTask = nil
        if clear {
            cache = Cache()
            try? FileManager.default.removeItem(at: cacheFile)
            rebuild()
        }
        store?.status = .off
        for w in shareWaiters { w.resume() }
        shareWaiters = []
    }

    private func load() {
        if let d = try? Data(contentsOf: cacheFile), let c = try? JSONDecoder().decode(Cache.self, from: d) { cache = c }
    }

    private func save() {
        saveSoon?.cancel()
        saveSoon = nil
        if let d = try? JSONEncoder().encode(cache) { MelonPaths.write(d, to: cacheFile) }
    }

    private func scheduleSave() {
        guard saveSoon == nil else { return }
        saveSoon = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            self?.save()
        }
    }

    // MARK: SyncImpl

    func refresh(store: SyncedSpacesStore) async { await syncNow() }

    func syncSoon() { Task { await syncNow() } }

    func syncNow() async {
        guard active else { return }
        if running { again = true; return }
        running = true
        defer {
            running = false
            if again { again = false; syncSoon() }
        }
        store?.status = .syncing
        do {
            var keyring: Keyring?
            var sends = true
            if let vault {
                await vault.evaluate()       // confirms the key (rotation, reset, approval) before anything is sent
                switch vault.mode {
                case .ready(let k): keyring = k
                // Nothing leaves this phone in the clear, whatever the server says about itself (as on the Mac).
                case .legacy: keyring = nil; sends = false
                case .unknown, .locked:
                    try? await refreshShares()
                    store?.status = .locked
                    return
                }
            }
            if sends { try await push(keyring) }
            try await pull(keyring)
            if let keyring { reencrypt(keyring) }
            if sends, !cache.outbox.isEmpty { try await push(keyring) }
            do { try await refreshShares() } catch let e as CloudError where e.status == 404 || e.status == 405 {
                // A server without Space sharing yet: every Space is legacy (shown, no environment).
            }
            if Date().timeIntervalSince(lastDevicesFetch) > 600 { await fetchDeviceNames() }
            store?.status = .upToDate(at: Date())
            if keyring != nil { onKeyedRound?() }
        } catch let e as CloudError where e.code == "offline" {
            store?.status = .offline
        } catch let e as CloudError where e.code == "signed_out" {
            store?.status = .off
        } catch let e as CloudError where e.code == "encryption_required" {
            // The account got a vault since the last check: stop, and let the vault decide (then sync sealed).
            store?.status = .locked
            again = true
        } catch {
            store?.status = .failed(error.localizedDescription)
        }
    }

    private func push(_ keyring: Keyring?) async throws {
        while !cache.outbox.isEmpty {
            let batch = Array(cache.outbox.prefix(500))
            let ops: [JSON] = try batch.map { key, rec in
                let (col, id) = SyncMapper.split(key)
                let data = try keyring.map { try VaultSync.seal($0, collection: col, id: id, data: rec.data) } ?? rec.data ?? .null
                return ["collection": .string(col), "id": .string(id), "hlc": .string(rec.hlc), "data": data]
            }
            let r = try await api.request("POST", "/v1/sync/push", body: ["ops": .array(ops)])
            var incoming: [JSON] = []
            for res in r["results"]?.array ?? [] {
                guard let col = res["collection"]?.string, let id = res["id"]?.string else { continue }
                let key = "\(col)/\(id)"
                let sent = batch.first { $0.key == key }?.value
                if cache.outbox[key] == sent {
                    cache.outbox[key] = nil
                    if let keyring, res["accepted"]?.bool != false, cache.records[key]?.hlc == sent?.hlc { cache.records[key]?.e = keyring.epoch }
                }
                if res["accepted"]?.bool == false, let cur = res["current"] { incoming.append(cur) }   // a later write won
            }
            if !incoming.isEmpty { apply(incoming, keyring: keyring) }
            save()
            if batch.allSatisfy({ cache.outbox[$0.key] == $0.value }) { break }   // nothing acknowledged: don't spin
        }
    }

    private func pull(_ keyring: Keyring?) async throws {
        var full = false
        var seen = Set<String>()
        while true {
            let r = try await api.request("GET", "/v1/sync/pull?cursor=\(cache.cursor)&limit=1000")
            if r["reset"]?.bool == true {
                cache.cursor = 0; full = true; seen = []
                continue
            }
            let records = r["records"]?.array ?? []
            for rec in records { if let c = rec["collection"]?.string, let i = rec["id"]?.string { seen.insert("\(c)/\(i)") } }
            apply(records, keyring: keyring)
            cache.cursor = r["cursor"]?.int ?? cache.cursor
            if r["more"]?.bool != true { break }
        }
        if full {
            // A kept copy (owner stopped syncing, "keep existing copies") was forgotten on the server on purpose: keep it.
            let kept = Set(cache.shares.filter { $0.state == .detached }.map(\.spaceId))
            for (key, rec) in cache.records where !seen.contains(key) && cache.outbox[key] == nil {
                let sid = key.hasPrefix("spaces/") ? String(key.dropFirst("spaces/".count)) : rec.data?["spaceId"]?.string
                if let sid, kept.contains(sid) { continue }
                cache.records[key] = nil
            }
            if let vault, keyring != nil {
                vault.passwords.keepOnly(Set(seen.filter { $0.hasPrefix("passwords/") }.map { String($0.dropFirst("passwords/".count)) }))
                vault.passwords.save()
                vault.publishPasswords()
            }
            rebuild()
        }
        save()
    }

    /// Apply server records (pull results, or the winning record of a refused push). Later clock wins per record.
    /// With a keyring, record data is opened (a record that doesn't open is ignored, never applied); without one (a
    /// Melon Cloud without encrypted sync) it is plain, and a sealed record is ignored.
    func apply(_ records: [JSON], keyring: Keyring?) {
        var changed = false
        var passwordsChanged = false
        for r in records {
            guard let col = r["collection"]?.string, let id = r["id"]?.string, let hlc = r["hlc"]?.string else { continue }
            let key = "\(col)/\(id)"
            let raw: JSON? = {
                guard let d = r["data"] else { return nil }
                if case .null = d { return nil }
                if let s = d.string { return try? JSON.parse(s) }       // tolerate a stringified payload
                return d
            }()
            if col == "passwords" {
                // Passwords only ever travel sealed; they live in the Keychain, never in the cache.
                guard let keyring, let vault, vault.passwords.isNewer(id: id, hlc: hlc) else { continue }
                var data: JSON?
                if let raw {
                    guard let opened = VaultSync.open(keyring, collection: col, id: id, data: raw) else {
                        vault.reportUnopened(key, epoch: raw["e"]?.int)
                        continue
                    }
                    data = opened.data
                }
                passwordsChanged = vault.passwords.apply(id: id, hlc: hlc, data: data) || passwordsChanged
                continue
            }
            guard SyncMapper.collections.contains(col) else { continue }
            cache.clock.observe(hlc)
            if let b = cache.records[key], b.hlc >= hlc { continue }
            if let o = cache.outbox[key], o.hlc >= hlc { continue }
            var data = raw
            var epoch: Int?
            if let raw {
                if let keyring {
                    guard let opened = VaultSync.open(keyring, collection: col, id: id, data: raw) else {
                        vault?.reportUnopened(key, epoch: raw["e"]?.int)
                        continue
                    }
                    data = opened.data
                    epoch = opened.epoch
                } else if VaultSync.isSealed(raw) {
                    continue
                }
            }
            cache.records[key] = data.map { Rec(data: $0, hlc: hlc, e: epoch) }
            cache.outbox[key] = nil
            changed = true
        }
        if changed { rebuild(); scheduleSave() }
        if passwordsChanged, let vault { vault.passwords.save(); vault.publishPasswords() }
    }

    /// `apply` with the current key (or plain records when sync isn't encrypted).
    func apply(_ records: [JSON]) { apply(records, keyring: vault?.keyring) }

    // MARK: Encrypted sync

    /// First device, before `init`: pull the whole account as it is (readable records from before encrypted sync), keep
    /// what the phone shows, and return the rest (history, extensions, prefs) so it can be re-uploaded sealed.
    func pullEverythingReadable() async throws -> [(collection: String, id: String, data: JSON, hlc: String)] {
        var cursor = 0
        var extras: [(collection: String, id: String, data: JSON, hlc: String)] = []
        var all: [JSON] = []
        while true {
            let r = try await api.request("GET", "/v1/sync/pull?cursor=\(cursor)&limit=1000")
            if r["reset"]?.bool == true { guard cursor != 0 else { break }; cursor = 0; all = []; extras = []; continue }
            for rec in r["records"]?.array ?? [] {
                all.append(rec)
                guard let c = rec["collection"]?.string, !SyncMapper.collections.contains(c), let id = rec["id"]?.string,
                      let hlc = rec["hlc"]?.string, let d = rec["data"], d.object != nil, !VaultSync.isSealed(d) else { continue }
                extras.append((c, id, d, hlc))
            }
            guard r["more"]?.bool == true, let next = r["cursor"]?.int, next > cursor else { break }
            cursor = next
        }
        apply(all, keyring: nil)
        save()
        return extras
    }

    /// `init` deleted every record on the server: upload this phone's whole state sealed (same clocks), plus the
    /// records it read but doesn't keep, under their opaque ids.
    func reuploadAfterInit(_ keyring: Keyring, extras: [(collection: String, id: String, data: JSON, hlc: String)]) {
        cache.cursor = 0
        for (key, rec) in cache.records { cache.outbox[key] = Rec(data: rec.data, hlc: rec.hlc) }
        for x in VaultSync.reupload(keyring, records: extras) {
            cache.outbox["\(x.collection)/\(x.id)"] = Rec(data: x.data, hlc: x.hlc)
        }
        save()
        syncSoon()
    }

    /// The vault was reset (here or on another device): every synced record is gone; start from nothing.
    func vaultWasReset() {
        cache.records = [:]
        cache.outbox = [:]
        cache.cursor = 0
        rebuild()
        save()
        onVaultReset?()
    }

    /// Re-upload a batch of records the phone writes (web tabs) that are still sealed under an older epoch.
    private func reencrypt(_ keyring: Keyring) {
        let stale = cache.records.filter { key, rec in
            key.hasPrefix("tabs/") && rec.data != nil && (rec.e ?? keyring.epoch) < keyring.epoch && cache.outbox[key] == nil
        }.prefix(reencryptBatch)
        for (key, rec) in stale {
            let r = Rec(data: rec.data, hlc: cache.clock.tick(deviceId: deviceId))
            cache.records[key] = r
            cache.outbox[key] = r
        }
    }

    /// The server a Space runs on: from the (encrypted) Space record, or the share for data written before it moved there.
    func environmentId(for spaceId: String) -> String? {
        // A location someone chose names its host's server (docs/REMOTE-PROTOCOL.md §7.1); the older field may lag.
        if let d = cache.records["spaces/\(spaceId)"]?.data {
            // No folder: no server, whatever an older build wrote next to it.
            if SyncMapper.hasNoFolder(id: spaceId, d) { return nil }
            if let l = SyncMapper.location(d), let e = l.serverId { return e }
        }
        if let e = cache.records["spaces/\(spaceId)"]?.data?["environmentId"]?.string, !e.isEmpty { return e }
        return shares[spaceId]?.environmentId
    }


    // MARK: Account access (docs/ACCOUNT-ACCESS.md)

    /// "Available on all my devices" for a synced Space: its record's `access.account`, else the default (on for a Space
    /// on an SSH host, off for one in a folder of its computer).
    func accountAccess(for spaceId: String) -> Bool {
        guard let d = cache.records["spaces/\(spaceId)"]?.data else { return false }
        return SyncMapper.accountAccess(d)
    }

    /// The Space's id on its server: the record's `serverSpaceId` (a Space on an SSH host has its own id there), else the
    /// synced id (a Space on its computer's own server).
    func serverSpaceId(for spaceId: String) -> String {
        let d = cache.records["spaces/\(spaceId)"]?.data
        if let d, let l = SyncMapper.location(d), let sid = l.serverSpaceId { return sid }
        return SyncMapper.nonEmpty(d?["serverSpaceId"]) ?? spaceId
    }

    /// The SSH host the Space's owner reaches its server by, as a display name (never an address).
    func hostLabel(for spaceId: String) -> String? {
        SpacePlace.displayName(SyncMapper.nonEmpty(cache.records["spaces/\(spaceId)"]?.data?["ssh"]))
    }

    /// The Space's folder on its server, as its record gives it.
    func folderPath(for spaceId: String) -> String? {
        SyncMapper.nonEmpty(cache.records["spaces/\(spaceId)"]?.data?["folderPath"])
    }

    /// The Space's link to its server (server id, its id there, the server's name), known to this phone because it
    /// connected to that server for this Space (a signed grant naming it, or the pinned key): written into a record that
    /// lacks it (an older build dropped it) so every device of the account has it. Never replaces a link that's there:
    /// a different server there is reported, and the record's is kept.
    func fillServer(spaceId: String, serverId: String, serverSpaceId: String?, serverName: String? = nil) {
        let key = "spaces/\(spaceId)"
        guard active, serverId.hasPrefix("ms2_"), var d = cache.records[key]?.data, d.object != nil else { return }
        // A chosen location names its server itself (its host fills in the rest); the phone never edits it.
        if SyncMapper.location(d) != nil { return }
        // No folder: runs on no server, so none is ever written into it (a grant naming one is from before).
        if SyncMapper.hasNoFolder(id: spaceId, d) { return }
        let env = SyncMapper.nonEmpty(d["environmentId"])
        if let env, env != serverId {
            Self.log.warning("Space \(spaceId, privacy: .public): its record names server \(env, privacy: .public), this phone reached \(serverId, privacy: .public); keeping the record's")
            return
        }
        var changed = false
        if env == nil { d[set: "environmentId"] = .string(serverId); changed = true }
        if let sp = serverSpaceId, !sp.isEmpty, SyncMapper.nonEmpty(d["serverSpaceId"]) == nil { d[set: "serverSpaceId"] = .string(sp); changed = true }
        if let n = serverName, !n.isEmpty, SyncMapper.nonEmpty(d["serverName"]) == nil { d[set: "serverName"] = .string(n); changed = true }
        if changed { write(key, d) }
    }
    private static let log = Logger(subsystem: "surf.melon.mobile", category: "sync")

    /// The synced Spaces whose record names `serverId` as their server.
    func spaceIds(onServer serverId: String) -> [String] {
        cache.records.compactMap { key, rec in
            guard key.hasPrefix("spaces/"), rec.data != nil else { return nil }
            let id = String(key.dropFirst("spaces/".count))
            return environmentId(for: id) == serverId ? id : nil
        }.sorted()
    }

    /// Told when this phone switched a Space's account access (the environment service narrows the server's access).
    var onAccountAccessChanged: ((_ spaceId: String, _ on: Bool) -> Void)?

    /// Turn "Available on all my devices" on or off: written into the Space's (encrypted) record, so every device and
    /// the owner computer see it.
    func setAccountAccess(spaceId: String, on: Bool) {
        let key = "spaces/\(spaceId)"
        guard active, var d = cache.records[key]?.data, d.object != nil else { return }
        if d["access"]?["account"]?.bool == on { return }
        var access = d["access"]?.object ?? [:]
        access["account"] = .bool(on)
        d[set: "access"] = .object(access)
        write(key, d)
        onAccountAccessChanged?(spaceId, on)
    }

    // MARK: Shares, grants, purges

    func refreshShares() async throws {
        let r = try await api.request("GET", "/v1/shares")
        cache.shares = (r["shares"]?.array ?? []).compactMap(SyncMapper.share)
        cache.grants = (r["grants"]?.array ?? []).compactMap(SyncMapper.grant)
        for p in r["purges"]?.array ?? [] {
            guard let sid = p["spaceId"]?.string else { continue }
            purge(spaceId: sid)
            _ = try? await api.request("POST", "/v1/purges/\(sid)/ack")
        }
        rebuild()
        save()
        for w in shareWaiters { w.resume() }
        shareWaiters = []
        onSharesChanged?()
    }

    /// Drop every cached record of a Space whose owner removed it (closing its tabs here; never files or processes).
    func purge(spaceId: String) {
        for (key, rec) in cache.records where key == "spaces/\(spaceId)" || rec.data?["spaceId"]?.string == spaceId {
            cache.records[key] = nil
        }
        for (key, rec) in cache.outbox where rec.data?["spaceId"]?.string == spaceId { cache.outbox[key] = nil }
        rebuild()
    }

    var shares: [String: SpaceShare] { Dictionary(cache.shares.map { ($0.spaceId, $0) }, uniquingKeysWith: { $1 }) }

    func grant(for spaceId: String) -> SpaceGrant? {
        cache.grants.filter { $0.spaceId == spaceId }.max { rank($0.state) < rank($1.state) }
    }

    private func rank(_ s: SpaceGrant.State) -> Int { s == .active ? 2 : s == .pending ? 1 : 0 }

    /// Ask the owner for access to a Space's environment (pending until the owner issues it, or the active grant).
    func requestAccess(spaceId: String) async throws -> SpaceGrant {
        let r = try await api.request("POST", "/v1/shares/\(spaceId)/access", body: [:])
        guard let g = SyncMapper.grant(r["grant"] ?? r) else { throw MelonKitError.protocolError("Melon Cloud sent an unexpected grant.") }
        cache.grants.removeAll { $0.id == g.id }
        cache.grants.append(g)
        return g
    }

    /// Returns after the next shares refresh or `timeout`.
    func waitForSharesChange(timeout: Duration) async {
        let waiter = Task { @MainActor [weak self] in
            try? await Task.sleep(for: timeout)
            guard let self else { return }
            for w in self.shareWaiters { w.resume() }
            self.shareWaiters = []
        }
        await withCheckedContinuation { shareWaiters.append($0) }
        waiter.cancel()
    }

    /// The Ed25519 keys of this account's devices (`GET /v1/account`): who may issue access grants.
    func accountDeviceKeys() async throws -> Set<String> {
        let r = try await api.request("GET", "/v1/account")
        return Set((r["devices"]?.array ?? []).compactMap { $0["publicKey"]?.string }.filter { !$0.isEmpty })
    }

    private func fetchDeviceNames() async {
        guard let r = try? await api.request("GET", "/v1/account") else { return }
        lastDevicesFetch = Date()
        var names: [String: String] = [:]
        // From each device's sealed profile (older builds: the plaintext name Melon Cloud still has for them).
        for d in r["devices"]?.array ?? [] { if let id = d["id"]?.string { names[id] = vault?.profile(of: d)?.name ?? d["name"]?.string ?? "Device" } }
        cache.deviceNames = names
        store?.deviceNames = names
        scheduleSave()
    }

    // MARK: Phone-side web-tab edits

    func openWebTab(spaceId: String, url: String, title: String, listPinned: Bool, store: SyncedSpacesStore) -> SyncedTab? {
        guard canWriteTabs(in: spaceId, store: store) else { return nil }
        let id = UUID().uuidString
        var data: JSON = ["spaceId": .string(spaceId), "url": .string(url), "title": .string(title), "pinned": false,
                          "order": .number(nextTodayOrder(in: spaceId))]
        if listPinned {
            data[set: "listPinned"] = .bool(true)
            data[set: "pinnedURL"] = .string(url)
            data[set: "pinnedTitle"] = .string(title)
        }
        write("tabs/\(id)", data)
        return SyncMapper.webTab(id: id, data: data)
    }

    /// A tool tab opened on the phone, as the desktop writes its own (`tooltabs/<id>`: kind, title, order and the live
    /// session it shows), plus `openOnOwner`: the Space's owner computer opens it as a tab of its own (asleep, on the same
    /// session) and from then on writes the record itself. Other computers keep it as they keep any device's tool tab.
    func openToolTab(spaceId: String, kind: ToolKind, sid: String?, runId: String?, path: String?, title: String,
                     store: SyncedSpacesStore) -> SyncedTab? {
        guard canWriteTabs(in: spaceId, store: store) else { return nil }
        // No folder: no owner computer to open it (tools there are each computer's own).
        if store.spaces.first(where: { $0.id == spaceId })?.hasNoFolder == true { return nil }
        let id = UUID().uuidString
        var d: [String: JSON] = ["spaceId": .string(spaceId), "kind": .string(kind.rawValue), "title": .string(title),
                                 "order": .number(nextTodayOrder(in: spaceId)), "openOnOwner": true]
        if let sid, !sid.isEmpty { d["sid"] = .string(sid) }
        if let runId, !runId.isEmpty { d["runId"] = .string(runId) }
        if let path, !path.isEmpty { d["path"] = .string(path) }
        let data = JSON.object(d)
        write("tooltabs/\(id)", data)
        return SyncMapper.toolTab(id: id, data: data)
    }

    /// A synced Space this phone can add tabs to: listed, still synced (not a kept copy) and sync running.
    private func canWriteTabs(in spaceId: String, store: SyncedSpacesStore) -> Bool {
        guard active, let space = store.spaces.first(where: { $0.id == spaceId }) else { return false }
        return !space.isDetached
    }

    /// A new tab's `order`: after everything in the Space's Today (and, to never tie, after any row of the Space), so
    /// every device puts it at the bottom of Today, where a computer opens a new tab of its own.
    private func nextTodayOrder(in spaceId: String) -> Double {
        let last = cache.records.compactMap { key, r -> Double? in
            guard !key.hasPrefix("spaces/"), let d = r.data, d["spaceId"]?.string == spaceId else { return nil }
            return d["order"]?.number
        }.max()
        return ((last ?? 0).rounded(.down)) + 1
    }

    func updateWebTab(id: String, url: String, title: String, store: SyncedSpacesStore) {
        let key = "tabs/\(id)"
        guard active, var d = cache.records[key]?.data else { return }
        if d["url"]?.string == url && d["title"]?.string == title { return }
        d[set: "url"] = .string(url)
        d[set: "title"] = .string(title)
        write(key, d)
    }

    /// Rows moved by hand: each record keeps everything else it says (the desktop re-sorts by `order` alone).
    func reorder(spaceId: String, _ changes: [SidebarMove.Change], store: SyncedSpacesStore) {
        guard canWriteTabs(in: spaceId, store: store) else { return }
        for change in changes {
            let keys = change.isFolder ? ["folders/\(change.id)"] : ["tabs/\(change.id)", "tooltabs/\(change.id)"]
            for key in keys {
                guard var d = cache.records[key]?.data, d["spaceId"]?.string == spaceId else { continue }
                d[set: "order"] = .number(change.order)
                write(key, d)
            }
        }
    }

    func setEverywhere(id: String, _ on: Bool, store: SyncedSpacesStore) {
        let key = "tabs/\(id)"
        guard active, var d = cache.records[key]?.data, let sid = d["spaceId"]?.string,
              canWriteTabs(in: sid, store: store) else { return }
        d[set: "everywhere"] = .bool(on)
        if on {
            d[set: "pinned"] = .bool(true)
            d[set: "listPinned"] = .bool(false)
            d[set: "folderId"] = nil
            if d["pinnedURL"]?.string == nil, let url = d["url"] { d[set: "pinnedURL"] = url }
        }
        write(key, d)
    }

    func setPlacement(id: String, _ placement: SidebarPlacement, store: SyncedSpacesStore) {
        let key = "tabs/\(id)"
        guard active, var d = cache.records[key]?.data, let sid = d["spaceId"]?.string,
              canWriteTabs(in: sid, store: store) else { return }
        d[set: "folderId"] = nil
        d[set: "everywhere"] = .bool(false)
        d[set: "order"] = .number(nextTodayOrder(in: sid))
        switch placement {
        case .today:
            d[set: "pinned"] = .bool(false)
            d[set: "listPinned"] = .bool(false)
        case .pinned, .favorite:
            d[set: "pinned"] = .bool(placement == .favorite)
            d[set: "listPinned"] = .bool(placement == .pinned)
            if let url = d["url"] { d[set: "pinnedURL"] = url }
            if let title = d["title"] { d[set: "pinnedTitle"] = title }
        }
        write(key, d)
    }

    func setAvailableOnAllDevices(spaceId: String, _ on: Bool, store: SyncedSpacesStore) { setAccountAccess(spaceId: spaceId, on: on) }

    /// Closing a tab on the phone closes it on every device (a tombstone): web tabs, and tool tabs too (the owner
    /// computer closes its tab; the shell or agent behind it is the server's business, as when it's closed there).
    func closeTab(id: String, store: SyncedSpacesStore) {
        guard active else { return }
        for key in ["tabs/\(id)", "tooltabs/\(id)"] where cache.records[key] != nil {
            write(key, nil)
        }
    }

    private func write(_ key: String, _ data: JSON?) {
        let rec = Rec(data: data, hlc: cache.clock.tick(deviceId: deviceId))
        cache.records[key] = data == nil ? nil : rec
        cache.outbox[key] = rec
        rebuild()
        save()
        pushSoon?.cancel()
        pushSoon = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled else { return }
            await self?.syncNow()
        }
    }

    // MARK: Model

    private func rebuild() {
        guard let store else { return }
        var live: [String: JSON] = [:]
        for (k, r) in cache.records { if let d = r.data { live[k] = d } }
        let snap = SyncMapper.build(records: live, shares: shares)
        if store.spaces != snap.spaces { store.spaces = snap.spaces }
        if store.tabs != snap.tabs { store.tabs = snap.tabs }
        if store.folders != snap.folders { store.folders = snap.folders }
        if store.splits != snap.splits { store.splits = snap.splits }
        let sh = shares
        if store.shares != sh { store.shares = sh }
        if store.deviceNames != cache.deviceNames { store.deviceNames = cache.deviceNames }
    }

    // MARK: Live + poll

    private func startPoll() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard !Task.isCancelled else { return }
                await self?.syncNow()
            }
        }
    }

    private func startLive() {
        liveTask?.cancel()
        liveTask = Task { [weak self] in
            var backoff: Double = 2
            while !Task.isCancelled {
                guard let self, self.active else { return }
                do {
                    let ws = try await self.api.webSocket("/v1/sync/live")
                    ws.resume()
                    defer { ws.cancel(with: .goingAway, reason: nil) }
                    while !Task.isCancelled {
                        let msg = try await ws.receive()
                        backoff = 2
                        guard case .string(let s) = msg else { continue }
                        if s.contains("\"changed\"") { self.syncSoon(); self.onCloudChanged?() }
                        if s.contains("\"vault-"), let m = try? JSON.parse(s), m["type"]?.string?.hasPrefix("vault-") == true {
                            self.vault?.live(m)
                        }
                        if s.contains("shares-changed") || s.contains("\"grant\"") { Task { try? await self.refreshShares() } }
                        if s.contains("\"endpoint\""), let m = try? JSON.parse(s), m["type"]?.string == "endpoint",
                           let sid = m["serverId"]?.string { self.onEndpoint?(sid) }
                    }
                } catch {
                    if Task.isCancelled { return }
                }
                try? await Task.sleep(for: .seconds(backoff + Double.random(in: 0...1)))
                backoff = min(backoff * 2, 120)
            }
        }
    }
}
