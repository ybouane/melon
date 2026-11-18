import Foundation
import Network

/// The phone's side of Melon Cloud sync: pulls the synced Spaces' records (kept on disk so the drawer works offline),
/// pushes the web-tab edits made on the phone, follows shares/grants/purges, and listens on `/v1/sync/live`.
@MainActor
final class SyncService: SyncImpl {
    struct Rec: Codable, Equatable, Sendable { var data: JSON?; var hlc: String }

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
        guard let t = await api.tokens else { stop(clear: true); return }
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
            try await push()
            try await pull()
            if !cache.outbox.isEmpty { try await push() }
            do { try await refreshShares() } catch let e as CloudError where e.status == 404 || e.status == 405 {
                // A server without Space sharing yet: every Space is legacy (shown, no environment).
            }
            if Date().timeIntervalSince(lastDevicesFetch) > 600 { await fetchDeviceNames() }
            store?.status = .upToDate(at: Date())
        } catch let e as CloudError where e.code == "offline" {
            store?.status = .offline
        } catch let e as CloudError where e.code == "signed_out" {
            store?.status = .off
        } catch {
            store?.status = .failed(error.localizedDescription)
        }
    }

    private func push() async throws {
        while !cache.outbox.isEmpty {
            let batch = Array(cache.outbox.prefix(500))
            let ops: [JSON] = batch.map { key, rec in
                let (col, id) = SyncMapper.split(key)
                return ["collection": .string(col), "id": .string(id), "hlc": .string(rec.hlc), "data": rec.data ?? .null]
            }
            let r = try await api.request("POST", "/v1/sync/push", body: ["ops": .array(ops)])
            var incoming: [JSON] = []
            for res in r["results"]?.array ?? [] {
                guard let col = res["collection"]?.string, let id = res["id"]?.string else { continue }
                let key = "\(col)/\(id)"
                let sent = batch.first { $0.key == key }?.value
                if cache.outbox[key] == sent { cache.outbox[key] = nil }
                if res["accepted"]?.bool == false, let cur = res["current"] { incoming.append(cur) }   // a later write won
            }
            if !incoming.isEmpty { apply(incoming) }
            save()
            if batch.allSatisfy({ cache.outbox[$0.key] == $0.value }) { break }   // nothing acknowledged: don't spin
        }
    }

    private func pull() async throws {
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
            apply(records)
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
            rebuild()
        }
        save()
    }

    /// Apply server records (pull results, or the winning record of a refused push). Later clock wins per record.
    func apply(_ records: [JSON]) {
        var changed = false
        for r in records {
            guard let col = r["collection"]?.string, SyncMapper.collections.contains(col), let id = r["id"]?.string,
                  let hlc = r["hlc"]?.string else { continue }
            let key = "\(col)/\(id)"
            cache.clock.observe(hlc)
            if let b = cache.records[key], b.hlc >= hlc { continue }
            if let o = cache.outbox[key], o.hlc >= hlc { continue }
            let data: JSON? = {
                guard let d = r["data"] else { return nil }
                if case .null = d { return nil }
                if let s = d.string { return try? JSON.parse(s) }       // tolerate a stringified payload
                return d
            }()
            cache.records[key] = data.map { Rec(data: $0, hlc: hlc) }
            cache.outbox[key] = nil
            changed = true
        }
        if changed { rebuild(); scheduleSave() }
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
        for d in r["devices"]?.array ?? [] { if let id = d["id"]?.string { names[id] = d["name"]?.string ?? "Device" } }
        cache.deviceNames = names
        store?.deviceNames = names
        scheduleSave()
    }

    // MARK: Phone-side web-tab edits

    func openWebTab(spaceId: String, url: String, title: String, store: SyncedSpacesStore) -> SyncedTab? {
        guard active, store.spaces.contains(where: { $0.id == spaceId }) else { return nil }
        let id = UUID().uuidString
        let last = cache.records.values.compactMap { r -> Double? in
            guard let d = r.data, d["spaceId"]?.string == spaceId, d["folderId"] == nil else { return nil }
            return d["order"]?.number
        }.max()
        let data: JSON = ["spaceId": .string(spaceId), "url": .string(url), "title": .string(title), "pinned": false,
                          "order": .number((last ?? -1) + 1)]
        write("tabs/\(id)", data)
        return SyncMapper.webTab(id: id, data: data)
    }

    func updateWebTab(id: String, url: String, title: String, store: SyncedSpacesStore) {
        let key = "tabs/\(id)"
        guard active, var d = cache.records[key]?.data else { return }
        if d["url"]?.string == url && d["title"]?.string == title { return }
        d[set: "url"] = .string(url)
        d[set: "title"] = .string(title)
        write(key, d)
    }

    func closeTab(id: String, store: SyncedSpacesStore) {
        let key = "tabs/\(id)"          // tool tabs are the owner desktop's: never closed from the phone
        guard active, cache.records[key] != nil else { return }
        write(key, nil)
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
                        if s.contains("\"changed\"") { self.syncSoon() }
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
