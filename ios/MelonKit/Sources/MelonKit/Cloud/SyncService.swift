import Foundation
#if canImport(OSLog)
import OSLog
#endif
import MelonVault
#if canImport(Network)
import Network
#endif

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
        // Optional: a cache written by an earlier build doesn't have them.
        /// Deletions no key holder vouched for, not yet applied: a few are at the end of the pull, a mass of them waits for the person.
        var held: [String: String]?          // key → the deletion's clock
        /// `held` is large enough that the person is being asked.
        var holding: Bool?
        /// Writes the service refused for now (clock, quota): queued again, with a new clock, at the next round.
        var refused: [String: Refused]?
        /// Passwords the person kept against a deletion: sent again from the Keychain (never stored here). id → clock.
        var resend: [String: String]?
    }

    struct Refused: Codable, Sendable {
        var rec: Rec
        var error: String
    }

    /// What a mass deletion is measured over, and when it is one.
    private static let guarded: Set<String> = ["spaces", "folders", "tabs", "tooltabs", "passwords"]
    private static let holdCount = 20
    private static let holdShare = 0.3
    /// A push body's records stay around this size.
    private static let maxPushBytes = 1_500_000
    /// In bytes: what still seals within the service's limit per record (core secure/vault.ts PAD_MAX).
    private static let maxDataBytes = 48_000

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
            publishHeld()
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
                // A Melon Cloud that says it has no vault is only read, as on the Mac: nothing leaves in the clear.
                case .legacy: keyring = nil; sends = false
                case .unknown, .locked:
                    try? await refreshShares()
                    store?.status = .locked
                    return
                }
            }
            requeueRefused()
            if sends { try await push(keyring) }
            try await pull(keyring)
            if let keyring { reencrypt(keyring) }
            if sends, !cache.outbox.isEmpty { try await push(keyring) }
            do { try await refreshShares() } catch let e as CloudError where e.status == 404 || e.status == 405 {
                // A server without Space sharing yet: every Space is legacy (shown, no environment).
            }
            if Date().timeIntervalSince(lastDevicesFetch) > 600 { await fetchDeviceNames() }
            if let refused = cache.refused?.values, !refused.isEmpty {
                store?.status = .failed(refused.contains { $0.error == "quota_exceeded" }
                    ? L("Your Melon Cloud storage is full: some changes aren't synced.")
                    : MelonPlatform.name == "ios" ? L("Some changes aren't synced: check this iPhone's date and time.") : L("Some changes aren't synced: check this device's date and time."))
            } else {
                store?.status = .upToDate(at: Date())
            }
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
        while !cache.outbox.isEmpty || (keyring != nil && !(cache.resend ?? [:]).isEmpty) {
            var batch: [String: Rec] = [:]
            var ops: [JSON] = []
            var bytes = 0
            for (key, rec) in queued(keyring) {
                let (col, id) = SyncMapper.split(key)
                if let d = rec.data, d.vaultValue.canonicalData.count > Self.maxDataBytes {
                    Self.log.warning("\(key, privacy: .public) is too large to sync; skipped")
                    cache.outbox[key] = nil
                    continue
                }
                let data = try keyring.map { try VaultSync.seal($0, collection: col, id: id, data: rec.data) } ?? rec.data ?? .null
                var op: [String: JSON] = ["collection": .string(col), "id": .string(id), "hlc": .string(rec.hlc), "data": data]
                if let keyring { op["proof"] = VaultSync.proof(keyring, collection: col, id: id, hlc: rec.hlc, data: data) }
                bytes += JSON.object(op).vaultValue.canonicalData.count
                if !batch.isEmpty, bytes > Self.maxPushBytes || batch.count >= 500 { break }
                batch[key] = rec
                ops.append(.object(op))
            }
            if ops.isEmpty { break }
            let r = try await api.request("POST", "/v1/sync/push", body: ["ops": .array(ops)])
            var incoming: [JSON] = []
            var acknowledged = 0
            for res in r["results"]?.array ?? [] {
                guard let col = res["collection"]?.string, let id = res["id"]?.string else { continue }
                let key = "\(col)/\(id)"
                guard let sent = batch[key] else { continue }
                let accepted = res["accepted"]?.bool != false
                let error = res["error"]?.string
                if col == "passwords", cache.resend?[id] == sent.hlc { cache.resend?[id] = nil; acknowledged += 1 }
                if cache.outbox[key] == sent {
                    cache.outbox[key] = nil
                    acknowledged += 1
                    if let keyring, accepted, cache.records[key]?.hlc == sent.hlc { cache.records[key]?.e = keyring.epoch }
                }
                if !accepted, let error, error == "clock_skew" || error == "quota_exceeded", col != "passwords" {
                    var refused = cache.refused ?? [:]
                    refused[key] = Refused(rec: sent, error: error)
                    cache.refused = refused
                } else {
                    cache.refused?[key] = nil
                }
                if !accepted, error == "record_too_large" { Self.log.warning("\(key, privacy: .public) is too large for Melon Cloud; not synced") }
                if !accepted, let cur = res["current"] { incoming.append(cur) }   // a later write won
            }
            if !incoming.isEmpty { apply(incoming, keyring: keyring) }
            save()
            if acknowledged == 0 { break }   // nothing acknowledged: don't spin
        }
    }

    /// The outbox, then the passwords being put back (their data read from the Keychain only now).
    private func queued(_ keyring: Keyring?) -> [(String, Rec)] {
        var out = cache.outbox.map { ($0.key, $0.value) }
        guard keyring != nil, let vault else { return out }
        for (id, hlc) in cache.resend ?? [:] {
            guard let login = vault.passwords.logins[id] else { cache.resend?[id] = nil; continue }
            let data: JSON = ["profileId": .string(login.profileId), "origin": .string(login.origin), "username": .string(login.username),
                              "password": .string(login.password), "blocked": .bool(login.blocked)]
            out.append(("passwords/\(id)", Rec(data: data, hlc: hlc)))
        }
        return out
    }

    /// Refused writes that are still this phone's latest word go out again, stamped now.
    private func requeueRefused() {
        for (key, item) in cache.refused ?? [:] {
            let stands = item.rec.data == nil ? cache.records[key] == nil : cache.records[key]?.hlc == item.rec.hlc
            if stands, cache.outbox[key] == nil {
                let rec = Rec(data: item.rec.data, hlc: cache.clock.tick(deviceId: deviceId))
                if rec.data != nil { cache.records[key] = rec }
                cache.outbox[key] = rec
            }
            cache.refused?[key] = nil      // the push puts it back if it is refused again
        }
    }

    // MARK: Mass deletions

    private func publishHeld() {
        vault?.facade?.heldDeletes = cache.holding == true ? cache.held?.count ?? 0 : 0
    }

    private func hold(_ key: String, _ hlc: String) {
        var held = cache.held ?? [:]
        held[key] = hlc
        cache.held = held
        scheduleSave()
    }

    /// Held deletions, when a pull has ended: applied if few, else kept for the person to decide.
    private func settleDeletes() {
        let held = cache.held?.count ?? 0
        if held == 0 { cache.holding = nil }
        else if cache.holding != true {
            let live = cache.records.keys.filter { Self.guarded.contains(SyncMapper.split($0).0) }.count + (vault?.passwords.logins.count ?? 0)
            if held > Self.holdCount && Double(held) > Double(live) * Self.holdShare { cache.holding = true }
            else { applyHeld() }
        }
        publishHeld()
    }

    private func applyHeld() {
        var passwordsChanged = false
        for (key, hlc) in cache.held ?? [:] {
            let (col, id) = SyncMapper.split(key)
            if col == "passwords" {
                passwordsChanged = vault?.passwords.apply(id: id, hlc: hlc, data: nil) == true || passwordsChanged
            } else if let rec = cache.records[key], rec.hlc < hlc {
                cache.records[key] = nil
                cache.outbox[key] = nil
            }
        }
        cache.held = nil
        cache.holding = nil
        if passwordsChanged, let vault { vault.passwords.save(); vault.publishPasswords() }
        rebuild()
        save()
    }

    /// The person's answer about held deletions: apply them here too, or keep these items (and put them back everywhere).
    func answerHeldDeletes(apply: Bool) {
        guard cache.holding == true else { return }
        if apply {
            applyHeld()
        } else {
            for key in (cache.held ?? [:]).keys {
                let (col, id) = SyncMapper.split(key)
                // A new clock makes each one newer than its deletion.
                if col == "passwords" {
                    guard vault?.passwords.logins[id] != nil else { continue }
                    var resend = cache.resend ?? [:]
                    resend[id] = cache.clock.tick(deviceId: deviceId)
                    cache.resend = resend
                } else if let old = cache.records[key] {
                    let rec = Rec(data: old.data, hlc: cache.clock.tick(deviceId: deviceId))
                    cache.records[key] = rec
                    cache.outbox[key] = rec
                }
            }
            cache.held = nil
            cache.holding = nil
            save()
        }
        publishHeld()
        syncSoon()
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
                // Missing from the account is a deletion nobody vouched for: a mass of them waits for the person.
                if keyring != nil, Self.guarded.contains(SyncMapper.split(key).0) { hold(key, rec.hlc + "~") }
                else { cache.records[key] = nil }
            }
            if let vault, keyring != nil {
                for (id, hlc) in vault.passwords.hlcs where vault.passwords.logins[id] != nil && !seen.contains("passwords/\(id)") {
                    hold("passwords/\(id)", hlc + "~")
                }
            }
            rebuild()
        }
        if keyring != nil { settleDeletes() }   // only after a whole pull: part of a mass deletion would look like a few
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
            // A proof that doesn't match means the record, its clock or a deletion was made up: it isn't taken.
            var proven = false
            if let keyring {
                switch VaultSync.checkProof(keyring, r) {
                case .bad:
                    vault?.reportUnproven(key)
                    continue
                case .ok: proven = true
                case .none: break
                }
            }
            if col == "passwords" {
                // Passwords only ever travel sealed; they live in the Keychain, never in the cache.
                guard let keyring, let vault, vault.passwords.isNewer(id: id, hlc: hlc) else { continue }
                if raw == nil, !proven, vault.passwords.logins[id] != nil { hold(key, hlc); continue }
                if raw != nil { cache.held?[key] = nil }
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
            if raw != nil { cache.held?[key] = nil }
            else if keyring != nil, !proven, Self.guarded.contains(col), cache.records[key] != nil { hold(key, hlc); continue }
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
        cache.held = nil
        cache.holding = nil
        cache.refused = nil
        cache.resend = nil
        publishHeld()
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
        for d in r["devices"]?.array ?? [] { if let id = d["id"]?.string { names[id] = vault?.profile(of: d)?.name ?? d["name"]?.string ?? L("Device") } }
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
        // A tab whose address isn't a web one is shown blank here: that blank page isn't a navigation to send back.
        if url == "about:blank", SyncMapper.webURL(d["url"]?.string) == nil { return }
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
                    defer { ws.shut(code: 1001, reason: nil) }
                    while !Task.isCancelled {
                        let msg = try await ws.receiveMessage()
                        backoff = 2
                        guard case .text(let s) = msg else { continue }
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
