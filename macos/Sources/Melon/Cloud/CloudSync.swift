import AppKit
import Combine
import CryptoKit
import MelonVault
import Network

/// Arc-style sync of Spaces, folders and tabs across the user's devices.
///
/// Every Space syncs unless it opted out (`Space.sync.enabled == false`, docs/MELON-MOBILE.md): opted-out Spaces are never
/// snapshotted, a Space switched off leaves `base` without tombstones (its copies elsewhere aren't touched unless the user asks
/// for them to be removed), and each synced Space this computer owns is registered as a share in Melon Cloud, through
/// which other devices get Space-scoped access to its environment (the Core here).
///
/// Every Space, folder and web tab is one record (`spaces/<id>`, `folders/<id>`, `tabs/<id>`). Local changes are found by
/// diffing the live browser against the last state both sides agreed on (`base`), stamped with a hybrid logical clock and
/// queued in an outbox that is kept on disk, so edits made offline (or before a crash) are pushed when the network is
/// back. The server keeps whichever write has the later clock; other devices hear about it over a WebSocket and pull it.
/// Closing a tab writes a tombstone, so it closes everywhere. Tabs from other devices arrive hibernated and only load
/// when opened. The session file the browser already keeps means everything reopens offline.
///
/// Records are end-to-end encrypted (docs/SYNC-E2E.md): `CloudVault` gates every round, `push` seals each record's data
/// with the account keyring and `pull` opens it; `base` keeps the plaintext (passwords without the password) so diffs
/// stay record by record. Without the keyring nothing is pushed or applied.
@MainActor
final class CloudSync: ObservableObject {
    static let shared = CloudSync()

    enum Status: Equatable { case off, syncing, synced(Date), offline, failed(String), locked }
    @Published private(set) var status: Status = .off
    /// Deletions from another device waiting for the person's answer (0: none).
    @Published private(set) var heldDeletes = 0
    @Published var enabled: Bool = AppDefaults.store.object(forKey: "melon.cloud.syncEnabled") as? Bool ?? true {
        didSet { AppDefaults.store.set(enabled, forKey: "melon.cloud.syncEnabled"); accountChanged() }
    }

    private weak var model: AppModel?
    /// The primary window's Spaces, for Settings ▸ Account's list of what syncs.
    var spacesModel: AppModel? { model }
    private weak var browser: BrowserModel?
    private var state = SyncState()
    private var bag: Set<AnyCancellable> = []
    private var scanWork: DispatchWorkItem?
    /// What each record looked like here at the last scan (this Mac's own view of it, before sealing).
    private var lastLocal: [String: String] = [:]
    /// Records another device just changed, with what this Mac had then. While this Mac still has exactly that, the
    /// difference from the record is a field it didn't take in (a page title, a tool tab's own view), not an edit:
    /// pushing it back made two Macs overwrite each other forever, every couple of seconds.
    private var keptAfterApply: [String: String] = [:]
    private var running = false
    private var again = false
    private var poll: Timer?
    private var live: URLSessionWebSocketTask?
    private var liveBackoff: TimeInterval = 2
    private let path = NWPathMonitor()
    private var stateFile: URL { AppPaths.support.appendingPathComponent("sync/state.json") }

    // MARK: Persistent state

    struct Rec: Codable, Equatable { var data: String?; var hlc: String }
    struct SyncState: Codable {
        var accountId: String?
        var cursor = 0
        var base: [String: Rec] = [:]       // "collection/id" → the last agreed value (data nil = deleted)
        var outbox: [String: Rec] = [:]     // local writes not yet acknowledged by the server
        var clockMs: Int64 = 0
        var clockCounter = 0
        /// The collections the server accepts (from its last pull); history, extensions and passwords sync only when listed.
        var collections: [String]? = nil
        /// Melon Cloud's shares, by Space id (from GET /v1/shares).
        var shares: [String: Share]? = nil
        /// Share changes not yet confirmed by the server, by Space id (kept across quits so an offline switch still lands).
        var shareOps: [String: ShareOp]? = nil
        /// Spaces already in sync before per-Space sync existed were switched on once (nothing disappears elsewhere).
        var migratedSpaceSync: Bool? = nil
        /// The device keys last registered with the account (`accountId|clientId|publicKey|encPublicKey`).
        var deviceKeyStamp: String? = nil
        /// The epoch each record's copy on the server is sealed under (re-encrypted gradually after a rotation).
        var epochs: [String: Int]? = nil
        /// Set when this Mac just got the keyring of an account it didn't sync with yet: the next round pulls first, so
        /// what the account already has is merged in before anything local is pushed.
        var rebasePull: Bool? = nil
        /// The newest explicit location of each Space this Mac has seen (docs/REMOTE-PROTOCOL.md §7.1), kept apart from
        /// `base` so a record that lost it (an older build's snapshot) can't make this Mac forget it.
        var locations: [String: SpaceLocation]? = nil
        /// The folder of this Mac each Space was last given by someone at this Mac. A record never adds one.
        var localChoices: [String: String]? = nil
        /// Tool tabs and splits this installation has had on screen. Only one of these can have been closed here: a new or
        /// restored install lacks records its device id wrote earlier, and that is no deletion.
        var held: Set<String>? = nil
        /// Deletions no key holder vouched for, not yet applied: a few are at the end of the pull, a mass of them waits
        /// for the person.
        var heldDeletes: [String: HeldDelete]? = nil
        /// `heldDeletes` is large enough that the person is being asked.
        var holding: Bool? = nil
        /// Writes the service refused for now (clock, quota): queued again, with a new clock, at the next round.
        var refused: [String: Refused]? = nil
    }
    struct HeldDelete: Codable, Equatable { var hlc: String; var deviceId: String }
    struct Refused: Codable, Equatable { var data: String?; var hlc: String; var error: String }
    /// What a mass deletion is measured over, and when it is one.
    nonisolated static let guardedCollections: Set<String> = ["tabs", "folders", "spaces", "tooltabs", "passwords", "extensions"]
    nonisolated static func isMassDeletion(held: Int, live: Int) -> Bool { held > 20 && Double(held) > Double(live) * 0.3 }
    /// In bytes: what still seals within the service's limit per record (`Vault.padMax`).
    nonisolated static let maxRecordBytes = Vault.padMax
    nonisolated static let maxPushBytes = 1_500_000
    /// How far ahead of our own time another device's clock may move ours.
    nonisolated static let maxAheadMs: Int64 = 24 * 60 * 60 * 1000
    /// A web address another device may send into a tab or the history.
    nonisolated static func isSyncableURL(_ s: String) -> Bool {
        let t = s.lowercased()
        return t.hasPrefix("https://") || t.hasPrefix("http://") || t == "about:blank" || t == "melon://start"
    }
    struct Share: Codable, Equatable { var ownerDeviceId: String; var environmentId: String?; var state: String }
    /// "enable" registers the share; "keep" / "remove" stop it (remove also revokes access and deletes the copies).
    struct ShareOp: Codable, Equatable { var mode: String; var keys: [String]? = nil }
    private var server: Set<String> { Set(state.collections ?? []) }

    private func load() {
        if let d = try? Data(contentsOf: stateFile), let s = try? JSONDecoder().decode(SyncState.self, from: d) { state = s }
        publishHeld()
    }
    private func publishHeld() {
        let n = state.holding == true ? state.heldDeletes?.count ?? 0 : 0
        if heldDeletes != n { heldDeletes = n }
    }
    private func save() {
        try? FileManager.default.createDirectory(at: stateFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let d = try? JSONEncoder().encode(state) { try? d.write(to: stateFile, options: .atomic) }
    }

    // MARK: Lifecycle

    /// Watch the primary window's Spaces, folders and tabs.
    func attach(model: AppModel, browser: BrowserModel) {
        guard self.browser == nil, !browser.isPrivateWindow, CloudConfig.enabled else { return }   // a self-build never syncs
        self.model = model
        self.browser = browser
        SyncExtras.shared.model = model
        SyncExtras.shared.browser = browser
        SyncExtras.shared.onChange = { [weak self] in self?.scheduleScan() }
        EngineBridge.shared.engine?.observeExtensions {
            DispatchQueue.main.async { SyncExtras.shared.extensionsChanged(activeProfile: SyncExtras.shared.activeProfile) }
        }
        load()
        VaultTestHook.start()
        Publishers.Merge5(browser.$tabs.map { _ in () }, browser.$folders.map { _ in () }, model.$spaces.map { _ in () },
                          browser.$splitLayouts.map { _ in () }, browser.$pinnedOrder.map { _ in () })
            .sink { [weak self] _ in self?.scheduleScan() }
            .store(in: &bag)
        // A remote Space that just connected: its record learns its server link right away.
        model.$remoteConn.removeDuplicates().sink { [weak self] c in self?.remoteConnectionsChanged(c) }.store(in: &bag)
        // A restarted Core has forgotten the cloud session it was handed.
        model.$connected.removeDuplicates().sink { [weak self] up in
            guard let self else { return }
            if !up { self.handedSession = nil } else { Task { await self.updateCloudSession() } }
        }.store(in: &bag)
        path.pathUpdateHandler = { [weak self] p in
            if p.status == .satisfied { Task { @MainActor in self?.syncSoon() } }
        }
        path.start(queue: .main)
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.syncSoon() }
        }
        accountChanged()
    }

    /// Sign-in, sign-out or the Sync switch changed.
    func accountChanged() {
        guard browser != nil else { return }
        let session = CloudAccount.shared.session
        guard enabled, let session, CloudConfig.baseURL != nil else {
            stopLive(); poll?.invalidate(); poll = nil
            if session == nil, state.accountId != nil {   // signed out: forget the account's sync state and keyring
                CloudVault.shared.accountChanged(signedOutOf: state.accountId)
                state = SyncState(); save(); publishHeld()
            }
            status = .off
            Task { await updateCloudSession() }       // the Core stops cloud discovery and publishing
            return
        }
        if state.accountId != session.accountId {
            CloudVault.shared.accountChanged(signedOutOf: state.accountId)
            state = SyncState(); state.accountId = session.accountId; save()           // a different account starts fresh
            publishHeld()
        }
        if poll == nil {
            poll = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in Task { @MainActor in self?.syncSoon() } }
        }
        startLive()
        syncSoon()
        Task { await updateCloudSession() }
    }

    func syncSoon() { Task { await syncNow() } }

    private var active: Bool { enabled && CloudAccount.shared.session != nil && browser != nil && CloudConfig.baseURL != nil }

    // MARK: Sync round

    func syncNow() async {
        guard active else { return }
        if running { again = true; return }
        running = true
        defer { running = false; if again { again = false; syncSoon() } }
        status = .syncing
        do {
            switch try await CloudVault.shared.gate() {
            case .locked:
                status = .locked
                CloudVault.shared.offerSetup()     // does nothing unless an account that had a vault has none now
                return
            case .legacy:
                // No vault yet: merge what the cloud still has readable (from before end-to-end encryption, incl. passwords
                // under the old password sync key), push nothing, then set the vault up. The first time, from the start.
                if !legacyMerged { state.cursor = 0; legacyMerged = true }
                try await pull(legacy: true)
                status = .locked
                CloudVault.shared.offerSetup()
                return
            case .ready:
                break
            }
            if state.rebasePull == true {
                try await pull()
                state.rebasePull = nil
                save()
            }
            requeueRefused()
            scan()
            try await push()
            try await pull()
            reencryptOldEpochs()
            if !state.outbox.isEmpty { try await push() }
            try await syncShares()
            if let refused = state.refused, !refused.isEmpty {
                status = .failed(refused.values.contains { $0.error == "quota_exceeded" }
                    ? L10n.t("your Melon Cloud storage is full, so some changes aren't synced.")
                    : L10n.t("some changes aren't synced. Check this Mac's date and time."))
            } else {
                status = .synced(Date())
            }
        } catch let e as CloudError where e.code == "encryption_required" {
            CloudVault.shared.recheck()    // re-check the vault next round
            status = .failed(e.localizedDescription)
        } catch let e as CloudError where e.code == "offline" {
            status = .offline
        } catch {
            status = .failed(error.localizedDescription)
        }
    }

    private static let pullOverlap = 25
    private var keyring: Keyring? { CloudVault.shared.keyring }
    /// Per tab record, what this Mac's tab had at the last scan (see `browserRecords`).
    private var localSeen: [String: SeenPage] = [:]
    /// Per Space, its "Own profile" at the last scan (`recordOwnProfile`).
    private var seenOwnProfile: [String: Bool] = [:]
    private var legacyMerged = false

    private func push() async throws {
        guard let keyring else { return }                  // never without the key (nothing leaves this Mac readable)
        while !state.outbox.isEmpty {
            var batch: [(key: String, value: Rec)] = []
            var ops: [[String: Any]] = []
            var bytes = 0
            for (key, rec) in state.outbox {
                let (col, id) = Self.split(key)
                let data = try VaultLogic.outgoing(keyring, collection: col, id: id, data: rec.data)
                var op: [String: Any] = ["collection": col, "id": id, "hlc": rec.hlc, "data": data]
                if let proof = Vault.recordProof(keyring, collection: col, id: id, hlc: rec.hlc,
                                                 data: data is NSNull ? .null : VaultLogic.json(data) ?? .null) {
                    op["proof"] = ["e": proof.e, "m": proof.m] as [String: Any]
                }
                bytes += SafeJSON.data(op)?.count ?? 0
                if !batch.isEmpty, bytes > Self.maxPushBytes || batch.count >= 500 { break }
                batch.append((key, rec))
                ops.append(op)
            }
            let r = try await CloudClient.shared.json("POST", "/v1/sync/push", body: ["ops": ops], auth: true)
            var incoming: [[String: Any]] = []
            var epochs = state.epochs ?? [:]
            for res in r["results"] as? [[String: Any]] ?? [] {
                guard let col = res["collection"] as? String, let id = res["id"] as? String else { continue }
                let key = "\(col)/\(id)"
                let sent = batch.first { $0.key == key }?.value
                if state.outbox[key] == sent { state.outbox[key] = nil }
                let refusal = res["accepted"] as? Bool == false ? res["error"] as? String : nil
                if let sent, let refusal, refusal == "clock_skew" || refusal == "quota_exceeded" {
                    var all = state.refused ?? [:]
                    all[key] = Refused(data: sent.data, hlc: sent.hlc, error: refusal)
                    state.refused = all
                } else {
                    state.refused?[key] = nil
                }
                if refusal == "record_too_large" { NSLog("%@", "[Melon] sync: \(col) record \(id) is too large for Melon Cloud; not synced") }
                if res["accepted"] as? Bool != false { epochs[key] = sent?.data == nil ? nil : keyring.epoch }
                // Refused: someone wrote this record later than we did. Take theirs.
                if res["accepted"] as? Bool == false, let cur = res["current"] as? [String: Any] { incoming.append(cur) }
            }
            state.epochs = epochs
            if !incoming.isEmpty { apply(opened(incoming)) }
            save()
            if batch.allSatisfy({ state.outbox[$0.key] == $0.value }) { break }   // nothing acknowledged: don't spin
        }
    }

    /// Refused writes that are still this Mac's latest word go out again, stamped now.
    private func requeueRefused() {
        for (key, r) in state.refused ?? [:] {
            if let b = state.base[key], b.hlc == r.hlc, state.outbox[key] == nil {
                let hlc = tick()
                state.base[key] = Rec(data: b.data, hlc: hlc)
                state.outbox[key] = Rec(data: r.data, hlc: hlc)
            }
            state.refused?[key] = nil       // the push puts it back if it is refused again
        }
    }

    // MARK: Mass deletions

    /// Held deletions, when a pull has ended: applied if few, else kept for the person to decide.
    private func settleDeletes() {
        let held = state.heldDeletes?.count ?? 0
        if held == 0 { state.holding = nil; publishHeld(); return }
        if state.holding == true { publishHeld(); return }
        let live = state.base.filter { $0.value.data != nil && Self.guardedCollections.contains(Self.split($0.key).0) }.count
        guard Self.isMassDeletion(held: held, live: live) else { applyHeld(); return }
        state.holding = true
        save()
        publishHeld()
        Notifier.post(title: L10n.t("Another device deleted {held} synced items", ["held": held]),
                      body: L10n.t("Nothing was removed here. Open Settings ▸ Account to delete them on this Mac too, or keep them."))
    }

    private func applyHeld() {
        let held = state.heldDeletes ?? [:]
        state.heldDeletes = nil
        state.holding = nil
        apply(held.map { key, h in
            let (c, i) = Self.split(key)
            return ["collection": c, "id": i, "data": NSNull(), "hlc": h.hlc, "deviceId": h.deviceId, "proven": true]
        })
        save()
        publishHeld()
    }

    /// The person's answer about held deletions: delete them here too, or keep them (and put them back everywhere).
    func answerHeldDeletes(delete: Bool) {
        guard state.holding == true else { return }
        if delete {
            applyHeld()
        } else {
            // Forgetting what was agreed makes the next scan send each one again, newer than its deletion.
            for key in state.heldDeletes?.keys.map({ $0 }) ?? [] {
                state.base[key] = nil
                state.outbox[key] = nil
                keptAfterApply[key] = nil
            }
            state.heldDeletes = nil
            state.holding = nil
            save()
            publishHeld()
            scan()
        }
        syncSoon()
    }

    /// `legacy`: no vault exists yet, records are still readable as they are (this Mac merges them once before it sets
    /// the vault up). Otherwise every record is opened with the keyring; one that doesn't open is never applied.
    private func pull(legacy: Bool = false) async throws {
        guard legacy || keyring != nil else { return }
        var full = false
        var seen: Set<String> = []
        var first = true
        while true {
            // The first request re-reads the last few sequence numbers: the service hands a pull the account's current
            // `seq` as its cursor, and a push another device is still writing can have bumped it before its record is
            // visible, which would skip that record for good. Records already held are known by their clock.
            let from = first && state.cursor > 0 ? max(0, state.cursor - Self.pullOverlap) : state.cursor
            first = false
            let r = try await CloudClient.shared.json("GET", "/v1/sync/pull?cursor=\(from)&limit=1000", auth: true)
            if r["reset"] as? Bool == true {
                // Another device set up the vault meanwhile (its records were wiped): never read that as deletions.
                if legacy { CloudVault.shared.recheck(); return }
                // Our cursor is older than the server keeps tombstones for: read everything again and treat what's gone as deleted.
                state.cursor = 0; full = true; seen = []; continue
            }
            if let cols = r["collections"] as? [String] { state.collections = cols }
            let records = r["records"] as? [[String: Any]] ?? []
            for rec in records { if let c = rec["collection"] as? String, let i = rec["id"] as? String { seen.insert("\(c)/\(i)") } }
            apply(legacy ? records.filter { !Vault.isSealed(VaultLogic.json($0["data"] ?? NSNull()) ?? .null) } : opened(records))
            let cursor = r["cursor"] as? Int ?? state.cursor
            // Nothing came and the cursor stayed: the state on disk (1–2 MB) needn't be written again.
            if !records.isEmpty || cursor != state.cursor { state.cursor = cursor; save() }
            if r["more"] as? Bool != true { break }
        }
        if full {
            let gone = state.base.filter { $0.value.data != nil && !seen.contains($0.key) && state.outbox[$0.key] == nil }
            apply(gone.map { key, rec in
                let (c, i) = Self.split(key)
                return ["collection": c, "id": i, "data": NSNull(), "hlc": rec.hlc + "~"]
            })
            save()
        }
        settleDeletes()   // only after a whole pull: part of a mass deletion would look like a few
    }

    /// Pulled records with their data opened. One that doesn't open (another key, tampered, moved) is dropped and
    /// reported once; it never reaches `apply`, so it never overwrites what this Mac has.
    private func opened(_ records: [[String: Any]]) -> [[String: Any]] {
        guard let keyring else { return [] }
        var out: [[String: Any]] = []
        var epochs = state.epochs ?? [:]
        for r in records {
            guard let col = r["collection"] as? String, let id = r["id"] as? String else { continue }
            let key = "\(col)/\(id)"
            // A proof that doesn't match means the record, its clock or a deletion was made up: it isn't taken.
            var proof = RecordProofCheck.none
            if let hlc = r["hlc"] as? String {
                let data = (r["data"] as? [String: Any]).flatMap(VaultLogic.json) ?? .null
                proof = Vault.checkRecordProof(keyring, collection: col, id: id, hlc: hlc, data: data,
                                               proof: r["proof"].flatMap { $0 is NSNull ? nil : VaultLogic.json($0) }.flatMap(RecordProof.init(json:)))
            }
            if proof == .bad {
                if !unreadable.contains(key) {
                    unreadable.insert(key)
                    NSLog("%@", "[Melon] sync: \(col) record \(id) doesn't carry this account's proof; ignored")
                }
                continue
            }
            if var (rec, e) = VaultLogic.incoming(keyring, r) {
                rec["proven"] = proof == .ok
                out.append(rec)
                epochs[key] = e
            } else if !unreadable.contains(key) {
                unreadable.insert(key)
                NSLog("%@", "[Melon] sync: \(col) record \(id) can't be opened with this account's key; ignored")
            }
        }
        state.epochs = epochs
        return out
    }
    private var unreadable: Set<String> = []
    private var oversized: Set<String> = []

    /// After a rotation, records whose server copy is still sealed under an older epoch are re-uploaded under the
    /// current one, up to 100 per round.
    private func reencryptOldEpochs() {
        guard let keyring, keyring.epoch > 1, let epochs = state.epochs else { return }
        var n = 0
        for (key, e) in epochs where e < keyring.epoch && state.outbox[key] == nil {
            guard n < 100 else { break }                     // the rest in later rounds
            guard let rec = state.base[key], rec.data != nil else { state.epochs?[key] = nil; continue }
            if Self.split(key).0 == "passwords" {
                // The state on disk has no password to seal: let the next scan re-read it from the store.
                state.base[key] = nil
                SyncExtras.shared.refreshPasswordsSoon()
            } else {
                let r = Rec(data: rec.data, hlc: tick())
                state.base[key] = r; state.outbox[key] = r
            }
            n += 1
        }
        if n > 0 { save() }
    }

    /// The keyring changed. `fresh`: this Mac now holds the key of an account it didn't sync with under it (it just set
    /// the vault up, was approved, recovered, or lost the key): forget what sync last agreed with the cloud, so the next
    /// round pulls everything, merges it in, then uploads what this Mac has (sealed, under the new record ids).
    func vaultKeyringChanged(fresh: Bool) {
        if fresh {
            lastLocal = [:]; keptAfterApply = [:]
            state.base = [:]
            state.outbox = [:]
            state.cursor = 0
            state.epochs = nil
            state.rebasePull = true
            state.heldDeletes = nil
            state.holding = nil
            state.refused = nil
            unreadable = []
            save()
            publishHeld()
        }
        handedSession = nil                 // the Core gets the discovery key (sealed server addresses)
        Task { await updateCloudSession() }
        syncSoon()
    }

    // MARK: Local changes → outbox

    private func scheduleScan() {
        // One already waiting is left to run: starting its wait over on every change put it off for as long as changes
        // kept coming (a page renaming itself), and nothing was sent meanwhile.
        guard active, scanWork == nil else { return }
        let w = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.scanWork = nil
            if self.scan() { self.syncSoon() }
        }
        scanWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: w)
    }

    /// Diff the live browser against `base`; queue what changed. Returns whether anything was queued.
    @discardableResult
    private func scan() -> Bool {
        guard let keyring, state.rebasePull != true else { return false }     // locked, or the merge pull hasn't run yet
        creating = creating.filter { Date().timeIntervalSince($0.value) < 15 }     // one that failed to be made mustn't hold sync
        if !creating.isEmpty { scheduleScan(); return false }
        migrateSpaceSync()
        guard var snap = snapshot() else { return false }
        let extras = SyncExtras.shared.snapshot(server: server, keyring: keyring)
        snap.merge(extras.records) { a, _ in a }
        var changed = false
        for (key, data) in snap {
            let col = Self.split(key).0
            let stored = VaultLogic.storedForm(keyring, collection: col, data: data)
            lastLocal[key] = data
            // Too large to sync: left as agreed (it is still in the snapshot, so it doesn't read as deleted).
            if data.utf8.count > Self.maxRecordBytes, (JSONValue.parse(data)?.canonicalData.count ?? data.utf8.count) > Self.maxRecordBytes {
                if oversized.insert(key).inserted { NSLog("%@", "[Melon] sync: \(col) record is too large to sync; skipped") }
                continue
            }
            guard state.base[key]?.data != stored else { keptAfterApply[key] = nil; continue }
            if let kept = keptAfterApply[key] {
                if kept == data { continue }          // nothing changed here since the other device's change
                keptAfterApply[key] = nil
            }
            let hlc = tick()
            state.base[key] = Rec(data: stored, hlc: hlc)
            // A password is sealed right away: its plaintext never sits in the outbox on disk.
            if col == "passwords", let j = JSONValue.parse(data),
               let sealed = try? Vault.sealRecord(keyring, collection: col, id: Self.split(key).1, data: j) {
                state.outbox[key] = Rec(data: sealed.jsonValue.canonical, hlc: hlc)
            } else {
                state.outbox[key] = Rec(data: data, hlc: hlc)
            }
            changed = true
        }
        if noteHeld() { save() }
        for (key, rec) in state.base where rec.data != nil && snap[key] == nil {
            // History, extensions and passwords say for themselves which missing records really are gone.
            if SyncExtras.collections.contains(Self.split(key).0), !extras.covers(key, Self.object(rec.data)) { continue }
            // Another device's tool tabs and split layouts never become tabs here: missing from this Mac is how they
            // always look, not a deletion. Only their own device removes them.
            // One this Mac had and then closed is a deletion, whoever wrote it.
            if !Self.isDeletion(key, hlc: rec.hlc, device: CloudAccount.shared.session?.deviceId ?? "local",
                                held: state.held ?? [], server: server) { continue }
            state.held?.remove(key)
            // A Space whose sync was switched off leaves quietly: its copies elsewhere are the user's call (keep/remove).
            if let sid = spaceOf(key, rec), model?.spaces.contains(where: { $0.id == sid }) == true, !isSynced(sid) {
                state.base[key] = nil; state.outbox[key] = nil; changed = true
                continue
            }
            let tomb = Rec(data: nil, hlc: tick())
            state.base[key] = tomb; state.outbox[key] = tomb; changed = true
        }
        if changed { save() }
        return changed
    }

    /// The browser as records, or nil while it isn't ready (Spaces not loaded yet: never read that as "everything was deleted").
    private func snapshot() -> [String: String]? {
        guard let model, let browser, model.connected, !model.spaces.isEmpty else { return nil }
        var out: [String: String] = [:]
        let synced = model.spaces.filter { isSynced($0.id) }
        let spaceIds = Set(synced.map(\.id))
        let me = CloudAccount.shared.session?.deviceId
        let toolsSync = server.contains("tooltabs"), splitsSync = server.contains("splits")

        let spaceOrder = orders(synced.map { "spaces/\($0.id)" })
        for s in synced {
            var d: [String: Any] = ["name": s.name, "order": spaceOrder["spaces/\(s.id)"]!]
            let prior = Self.object(state.base["spaces/\(s.id)"]?.data)
            let noFolder = hasNoFolder(s, record: prior)
            if !noFolder, let owner = s.sync?.ownerDeviceId ?? me { d["ownerDeviceId"] = owner }
            if noFolder {
                // No folder: device-neutral (§7.1). No owner device, no server: every device runs its tools itself, so
                // nothing here may name one (an older build's `environmentId`/`ownerDeviceId` is dropped, not kept).
                d["environment"] = ["kind": "none"]
                if let loc = explicitLocation(s.id, record: prior) { d["location"] = loc.dict }
            } else if let loc = explicitLocation(s.id, record: prior) {
                // Someone chose where this Space runs: the newest such change speaks for it, on every device, whatever
                // this Mac runs right now (it follows the change as soon as it applies it). Only its host fills in what
                // it learns about its own server.
                let l = filledByHost(loc, space: s)
                for (k, v) in l.legacyFields { d[k] = v }
                d["location"] = l.dict
            } else if s.sync?.isOwnedHere == false {
                // A copy never rewrites where its Space lives: only the owner knows (its SSH host and folder stay on the
                // owner). Before, a copy that ran here differently (or not at all) wrote kind "none" and no path, erasing
                // the Space's server for every device.
                for k in ["environment", "folderPath", "ssh"] { if let v = prior?[k] { d[k] = v } }
                if d["environment"] == nil { d["environment"] = ["kind": s.folder?.ssh != nil ? "ssh" : s.folder?.path != nil ? "local" : "none"] }
            } else {
                d["environment"] = ["kind": s.folder?.ssh != nil ? "ssh" : s.folder?.path != nil ? "local" : "none"]
                if let v = s.folder?.path { d["folderPath"] = v }
                if let v = s.folder?.ssh { d["ssh"] = v }
            }
            if let v = s.icon { d["icon"] = v }
            // An uploaded icon travels with the record (encrypted like the rest of it), so every device can show it.
            if let v = SpaceIcons.syncData(for: s.icon) { d["iconImage"] = v }
            else if let v = prior?["iconImage"] as? String, (prior?["icon"] as? String) == s.icon { d["iconImage"] = v }
            if let v = s.accent { d["accent"] = v }
            if let v = s.accent2 { d["accent2"] = v }
            if let v = s.background { d["background"] = v }
            // The Space's server, inside its encrypted record — the one source of truth for where it runs: the server
            // (`environmentId`, ms2_…), the Space's id there (`serverSpaceId`, differs for an SSH host) and the server's
            // name (`serverName`, so every device says "On <server>" without asking anyone). The owner writes them when
            // the Space is created on or moved to a server; no device drops them; a device that reached the Space's
            // server itself (a copy over its own SSH login) fills in what's missing, never overwriting (a different
            // server is reported).
            let owned = s.sync?.isOwnedHere != false
            let known = serverIds[s.id]
            if d["location"] == nil, !noFolder {
            let fields = Self.serverFields(owned: owned, known: known?.id,
                                           knownSpace: owned ? (s.isOnRemoteServer ? s.folder?.remoteSpaceId : s.id) : s.folder?.remoteSpaceId,
                                           knownName: known?.name, prior: prior)
            if let env = fields.env { d["environmentId"] = env }
            if let sp = fields.space { d["serverSpaceId"] = sp }
            if let n = fields.name { d["serverName"] = n }
            if let c = fields.conflict, !reportedConflicts.contains("\(s.id)|\(c)") {
                reportedConflicts.insert("\(s.id)|\(c)")
                NSLog("[Melon] Space %@: its record names server %@, but this Mac reaches it on %@; keeping the record's", s.id, fields.env ?? "?", c)
            }
            }
            // Account access (docs/ACCOUNT-ACCESS.md §5): always explicit (the record's environment kind can't tell a
            // remote Melon Server from a local folder).
            d["access"] = ["account": Self.accountAccess(s, record: prior)]
            let own = s.profileId == s.id
            if let v = Self.recordOwnProfile(own: own, was: seenOwnProfile[s.id], prior: prior?["ownProfile"] as? Bool) { d["ownProfile"] = v }
            seenOwnProfile[s.id] = own
            out["spaces/\(s.id)"] = Self.canonical(d)
        }

        // This Mac in the account's device directory, so the others can offer "a folder on <this Mac>" (its own server).
        if server.contains("prefs"), let me, let sid = localServerId, let keyring,
           let rid = VaultLogic.recordId(keyring, collection: "prefs", naturalKey: AccountDevice.keyPrefix + me) {
            out["prefs/\(rid)"] = Self.canonical(AccountDevice(id: me, name: CloudConfig.deviceName, serverId: sid,
                                                                home: NSHomeDirectory(), platform: "mac").record)
        }

        let noFolder = Set(synced.filter { hasNoFolder($0) }.map(\.id))
        refreshWireIds()
        for sid in spaceIds {
            out.merge(Self.browserRecords(browser, space: sid, toolsSync: toolsSync, splitsSync: splitsSync,
                                          toolTabsLocal: noFolder.contains(sid), agreed: baseOrder,
                                          prior: { Self.object(self.state.base[$0]?.data) }, seen: &localSeen)) { a, _ in a }
        }
        return out
    }

    // MARK: Record ids

    /// Windows, Linux and the phone name tabs, folders and splits with UUIDs in their own case (lowercase on Windows and
    /// Linux). This Mac holds them as `UUID`s, which print uppercase: a record it wrote back under that spelling was a
    /// second record, and the one it came from was deleted — the tab closed and reopened on the other device, or went
    /// altogether. Records keep the spelling they came with, here and in what points at them.
    static var wireIds: [UUID: String] = [:]
    static let uuidCollections: Set<String> = ["tabs", "folders", "tooltabs", "splits"]

    /// The spellings that differ from this Mac's, from the keys of the live records. An id that is live under both
    /// keeps this Mac's (the other record then goes, as a duplicate).
    static func wireIds<S: Sequence>(liveKeys: S) -> [UUID: String] where S.Element == String {
        var other: [UUID: String] = [:], native = Set<UUID>()
        for key in liveKeys {
            let (col, id) = split(key)
            guard uuidCollections.contains(col), let u = UUID(uuidString: id) else { continue }
            if id == u.uuidString { native.insert(u) } else { other[u] = id }
        }
        return other.filter { !native.contains($0.key) }
    }

    static func wire(_ id: String) -> String { UUID(uuidString: id).flatMap { wireIds[$0] } ?? id }
    static func wireKey(_ key: String) -> String {
        let (col, id) = split(key)
        return uuidCollections.contains(col) ? "\(col)/\(wire(id))" : key
    }

    /// A record with the ids in it (its folder, parent, split, the views of a layout) spelled as the records they name.
    private static func wired(_ d: [String: Any]) -> [String: Any] {
        var d = d
        for k in ["folderId", "parentId", "splitId"] { if let v = d[k] as? String { d[k] = wire(v) } }
        func leaves(_ n: [String: Any]) -> [String: Any] {
            var n = n
            if let t = n["tab"] as? String { n["tab"] = wire(t) }
            if let c = n["children"] as? [[String: Any]] { n["children"] = c.map(leaves) }
            return n
        }
        if let t = d["tree"] as? [String: Any] { d["tree"] = leaves(t) }
        return d
    }

    private func refreshWireIds() {
        Self.wireIds = Self.wireIds(liveKeys: state.base.lazy.filter { $0.value.data != nil }.map(\.key))
    }

    /// One Space's folders, tabs, tool tabs and split layouts as records, ids spelled as on the wire.
    static func browserRecords(_ browser: BrowserModel, space sid: String, toolsSync: Bool, splitsSync: Bool,
                               toolTabsLocal: Bool = false,
                               agreed: (String) -> Double?,
                               prior: (String) -> [String: Any]? = { _ in nil },
                               seen: inout [String: SeenPage], now: Date = Date()) -> [String: String] {
        let native = nativeRecords(browser, space: sid, toolsSync: toolsSync, splitsSync: splitsSync, toolTabsLocal: toolTabsLocal,
                                   agreed: { agreed(wireKey($0)) }, prior: { prior(wireKey($0)) }, seen: &seen, now: now)
        guard !wireIds.isEmpty else { return native }
        var out: [String: String] = [:]
        for (key, data) in native { out[wireKey(key)] = object(data).map { canonical(wired($0)) } ?? data }
        return out
    }

    /// The same under this Mac's own spelling of the ids.
    ///
    /// `agreed` is a key's agreed `order`, `prior` its agreed record (what this Mac last pushed or pulled). `seen` holds,
    /// per tab, what this Mac's own tab had at the previous call: a record takes this Mac's address and title (a tool
    /// tab's place) only when the tab navigated HERE since then, or its page then named itself (`ownPage`). Everything else
    /// (another device's address or title, a field this Mac doesn't keep such as a split it never received) stays as agreed, so
    /// two devices never push each other's records back and forth. That ping-pong kept rewriting busy pages' records
    /// (two Macs with the same Favorites loaded) with each device's `order` values, and a stale one could win over a move
    /// made on the other Mac: the Favorites reordered on their own.
    ///
    /// `toolTabsLocal`: a Space with no folder (§7.1) keeps its tool tabs on this device. Each device's terminals, agents
    /// and files there run on its own Core, so another device (a Mac, the phone) could only show them pointing at this
    /// Mac: they are never written (and those this Mac wrote before are deleted, as when they close).
    private static func nativeRecords(_ browser: BrowserModel, space sid: String, toolsSync: Bool, splitsSync: Bool,
                                      toolTabsLocal: Bool, agreed: (String) -> Double?, prior: (String) -> [String: Any]?,
                                      seen: inout [String: SeenPage], now: Date) -> [String: String] {
        var out: [String: String] = [:]
        let fs = browser.folders.filter { $0.spaceId == sid }
        func isWeb(_ u: String) -> Bool { let s = URL(string: u)?.scheme; return s == "https" || s == "http" }
        // A web tab showing something else for now (an error page, a PDF viewer, a blank page while it starts) keeps
        // its record as agreed rather than leaving it out, which would delete it on every device.
        let ts = browser.tabs.filter { t in
            // A Favorite of every Space syncs once, under its own Space; its pages for other profiles don't.
            guard t.recordSpaceId == sid, t.mirrorOf == nil, t.kind == .web, !t.incognito else { return false }
            return isWeb(t.url) || prior("tabs/\(t.id.uuidString)") != nil
        }
        // Tool tabs travel only to clients that know them (the phone opens the same terminal/agent/files live).
        let tools = toolsSync && !toolTabsLocal ? browser.tabs.filter { t in
            guard t.spaceId == sid, t.kind == .tool, !t.incognito, let k = t.toolKind ?? BrowserModel.toolKind(for: t.url) else { return false }
            return !["screenshot", "videostudio"].contains(k)
        } : []
        var kinds: [UUID: String] = [:]
        for t in ts { kinds[t.id] = "tabs" }
        for t in tools { kinds[t.id] = "tooltabs" }
        func key(_ id: UUID) -> String? { kinds[id].map { "\($0)/\(id.uuidString)" } }
        // A tab another device keeps in a folder this Mac doesn't have (yet: it comes in a later page of the pull, or a
        // later sync) shows in Today here meanwhile. Its record keeps that folder and its agreed place: "the tab left its
        // folder" is a change this Mac never made, and pushing it would empty the folder on every device.
        let folderIds = Set(browser.folders.map(\.id))
        var waiting: [UUID: [String: Any]] = [:]
        for t in ts + tools where t.folderId == nil && !t.listPinned && !t.pinned {
            if let p = prior(Self.rowKey(t)), let f = (p["folderId"] as? String).flatMap(UUID.init(uuidString:)),
               !folderIds.contains(f) { waiting[t.id] = p }
        }
        // A split this Mac can't show (its other members aren't here: another computer's agent tab) stays as agreed in
        // the record; one it could show and doesn't any more was separated here, and that's what goes up.
        func agreedSplit(_ t: TabInfo) -> String? {
            guard t.splitId == nil, let g = prior(Self.rowKey(t))?["splitId"] as? String else { return nil }
            let othersHere = (ts + tools).contains { $0.id != t.id && (prior(Self.rowKey($0))?["splitId"] as? String) == g }
            return othersHere ? nil : g
        }
        // The sidebar's lines, top to bottom, in groups whose rows are ordered among themselves only: the Favorites, each
        // container of the Pinned section (folders and tabs mix there), then Today with web and tool tabs as they sit.
        // Within a group the `order` values follow the rows; across groups they don't have to (see `groupedOrders`).
        var groups: [[String]] = [], listed = Set<UUID>(waiting.keys)
        var favorites: [String] = []
        for t in browser.tabs where t.recordSpaceId == sid && t.pinned {
            if let k = key(t.id) { favorites.append(k); listed.insert(t.id) }
        }
        groups.append(favorites)
        let rank = PinnedOrder.rank(browser.pinnedOrder), pool = browser.tabs.filter { $0.spaceId == sid && !$0.pinned }
        func walk(_ parent: UUID?, _ depth: Int) {
            var line: [String] = [], inner: [UUID] = []
            for item in browser.pinnedChildren(of: parent, space: sid, pool: pool, rank: rank) where !listed.contains(item.id) {
                listed.insert(item.id)
                switch item {
                case .folder(let f): line.append("folders/\(f.uuidString)"); inner.append(f)
                case .tab(let t): if let k = key(t) { line.append(k) }
                }
            }
            groups.append(line)
            if depth < 24 { for f in inner { walk(f, depth + 1) } }
        }
        walk(nil, 0)
        groups.append(fs.filter { !listed.contains($0.id) }.map { "folders/\($0.id.uuidString)" })
        groups.append(browser.tabs.filter { $0.spaceId == sid && !listed.contains($0.id) }.compactMap { key($0.id) })
        let order = groupedOrders(groups, agreed: agreed)

        for f in fs {
            var d: [String: Any] = ["spaceId": sid, "name": f.name, "collapsed": f.collapsed, "order": order["folders/\(f.id.uuidString)"]!]
            if let p = f.parentId { d["parentId"] = p.uuidString }
            out["folders/\(f.id.uuidString)"] = Self.canonical(d)
        }
        for t in ts {
            let k = "tabs/\(t.id.uuidString)", p = prior(k)
            var d: [String: Any] = ["spaceId": sid, "url": t.url, "title": t.title, "pinned": t.pinned,
                                    "order": order[k] ?? (waiting[t.id]?["order"] as? Double) ?? 0]
            // The page: this Mac's when the tab navigated here since the last time, else as agreed.
            // A tab showing something that isn't a web page keeps what is agreed.
            let own = isWeb(t.url) ? ownPage(web: true, page: t.url, title: t.title, url: t.url, key: k,
                                             agreedPage: p.map { $0["url"] as? String ?? "" }, prior: p, seen: &seen, now: now)
                : (page: p == nil, title: p == nil)
            if let p, !own.page, let u = p["url"] { d["url"] = u }
            if let p, !own.title, let ti = p["title"] { d["title"] = ti }
            if let f = t.folderId { d["folderId"] = f.uuidString }
            if t.listPinned { d["listPinned"] = true }
            if t.everywhere { d["everywhere"] = true }
            if let w = waiting[t.id] {
                // It waits in Today for its folder: the record keeps what it has there, its pinned URL too.
                for k in ["folderId", "pinnedURL", "pinnedTitle"] { if let v = w[k] { d[k] = v } }
            }
            if let c = t.customTitle, !c.isEmpty { d["customTitle"] = c }
            // A pinned tab's own page, so every device (and the phone) knows where it belongs when it browsed away.
            if let pu = t.pinnedURL { d["pinnedURL"] = pu; if let pt = t.pinnedTitle { d["pinnedTitle"] = pt } }
            // The pinned page's title is agreed once: it follows the open page, which every device names its own way.
            if let p, let was = p["pinnedTitle"], d["pinnedURL"] as? String == p["pinnedURL"] as? String { d["pinnedTitle"] = was }
            if let g = t.splitId { d["splitId"] = g.uuidString } else if let g = agreedSplit(t) { d["splitId"] = g }
            out[k] = Self.canonical(d)
        }
        for t in tools {
            if CloudSync.isToolName(t.title), let name = prior("tooltabs/\(t.id.uuidString)")?["title"] as? String, !isToolName(name) {
                let id = t.id
                DispatchQueue.main.async { [weak browser] in browser?.adoptSyncedToolTitle(name, for: id) }
            }
            let kind = t.toolKind ?? BrowserModel.toolKind(for: t.url) ?? "terminal"
            var d: [String: Any] = ["spaceId": sid, "kind": kind, "title": t.title, "pinned": t.pinned,
                                    "order": order["tooltabs/\(t.id.uuidString)"] ?? (waiting[t.id]?["order"] as? Double) ?? 0]
            if let f = t.folderId { d["folderId"] = f.uuidString }
            // It waits in Today for a folder this Mac doesn't have yet: the record keeps it there.
            if let w = waiting[t.id], let f = w["folderId"] { d["folderId"] = f }
            if t.listPinned { d["listPinned"] = true }
            if let c = t.customTitle, !c.isEmpty { d["customTitle"] = c }
            if let g = t.splitId { d["splitId"] = g.uuidString } else if let g = agreedSplit(t) { d["splitId"] = g }
            // Which live session the tab shows: the terminal's PTY, the agent's run, the editor's file.
            let q = URLComponents(string: t.url)?.queryItems ?? []
            for (field, param) in [("sid", "sid"), ("runId", "run"), ("path", "path")] {
                if let v = q.first(where: { $0.name == param })?.value, !v.isEmpty { d[field] = v }
            }
            // Where the tool is (the note, the folder, the line, the Git view…), so another device opens it there.
            let extra = Self.toolParams(q)
            if !extra.isEmpty { d["params"] = extra }
            // The same rule as a web tab's: a Mac that only shows the tab never takes it back to its own older place.
            let k = "tooltabs/\(t.id.uuidString)", p = prior(k)
            let own = ownPage(web: false, kind: kind, page: toolPlace(d), title: t.title, url: t.url, key: k,
                              agreedPage: p.map(toolPlace), prior: p, seen: &seen, now: now)
            if let p, !own.page { for f in toolPlaceFields { d[f] = p[f] } }
            if let p, !own.title, let ti = p["title"] { d["title"] = ti }
            out[k] = Self.canonical(d)
        }
        // Split layouts, so another device shows a split as one tab and lists its views in layout order.
        if splitsSync {
            let members = Dictionary(grouping: ts + tools, by: { $0.splitId })
            for (gid, group) in members {
                guard let gid, group.count > 1, let tree = browser.paneTreeForGroup(gid, members: group.map(\.id)) else { continue }
                // Another computer's split with members this Mac doesn't have (never had: one closed here is gone): its
                // layout stays whole, as agreed.
                let here = Set(group.map(\.id))
                let elsewhere = { (leaf: String) -> Bool in
                    let id = UUID(uuidString: leaf)
                    if let id, here.contains(id) { return false }
                    let name = id?.uuidString ?? leaf
                    return seen["tabs/\(name)"] == nil && seen["tooltabs/\(name)"] == nil
                        && (prior("tabs/\(leaf)") ?? prior("tooltabs/\(leaf)")) != nil
                }
                if let p = prior("splits/\(gid.uuidString)"), let pt = p["tree"] as? [String: Any],
                   Self.treeLeaves(pt) > group.count, Self.treeTabs(pt).contains(where: elsewhere) {
                    out["splits/\(gid.uuidString)"] = Self.canonical(p)
                    continue
                }
                let saved = tree.saved
                let l = browser.splitLayouts[gid]
                var d: [String: Any] = ["spaceId": sid, "tree": Self.treeDict(saved),
                                        "axisVertical": l?.axisVertical ?? false]
                if let f = l?.fractions { d["fractions"] = f }
                out["splits/\(gid.uuidString)"] = Self.canonical(d)
            }
        }
        return out
    }

    // MARK: Whose page and title

    /// What a tab showed at the last scan, and what this Mac last wrote of it.
    struct SeenPage {
        /// A web tab's address; a tool tab's session and place.
        var page: String
        /// The title it showed.
        var title: String = ""
        /// When it last navigated here.
        var at: Date = .distantPast
        /// The page and title this Mac last put in the record.
        var sent: (page: String, title: String)?
        var titled: Date = .distantPast
    }

    /// For this long after a navigation here the page's title follows at once (it arrives after the address does).
    static let titleSettles: TimeInterval = 10
    /// Later changes of a title (an unread count, a terminal's spinner) at most this often, so they don't flood the account.
    static let titleEvery: TimeInterval = 30

    /// A title that only repeats the address: what a page shows before it has named itself.
    private static func unnamed(_ title: String, _ url: String) -> Bool {
        let t = title.hasSuffix("/") ? String(title.dropLast()) : title
        return title.isEmpty || ((t.contains(".") || t.contains("/")) && url.contains(t))
    }

    /// Whether a tool tab's title is only the tool's own name, which it shows until it knows what it holds (and again
    /// while its page loads), or the page's address, which Chromium reports until the page has set a title at all.
    static func isToolName(_ title: String) -> Bool {
        title.isEmpty || title.hasPrefix("Agent · ") || isToolAddress(title) || toolNames.contains(title)
    }
    private static let toolNames = L10n.spellings(["Terminal", "Agent", "Editor", "Files", "Git", "Notes", "Tasks", "Search", "Activity", "Melon", "New Tab"])

    nonisolated static func isToolAddress(_ title: String) -> Bool { title.lowercased().hasPrefix("melon://") }

    /// Whether a tab's page and title, as this Mac has them, are this Mac's to write (core/src/cloud/records.ts).
    static func ownPage(web: Bool, kind: String? = nil, page: String, title: String, url: String, key: String, agreedPage: String?,
                                prior: [String: Any]?, seen: inout [String: SeenPage], now: Date) -> (page: Bool, title: Bool) {
        let had = seen[key]
        let navigated = had.map { $0.page != page && page != agreedPage } ?? (prior == nil)
        var named = false
        let agreedTitle = prior?["title"] as? String ?? ""
        if prior != nil, !navigated, page == agreedPage, !title.isEmpty, title != agreedTitle {
            // The record is still what this Mac wrote: its page's title is the one to follow.
            let writer = had?.sent.map { $0.page == page && $0.title == agreedTitle } ?? false
            named = (writer && (now.timeIntervalSince(had!.at) < titleSettles || now.timeIntervalSince(had!.titled) >= titleEvery))
                || (web && unnamed(agreedTitle, prior?["url"] as? String ?? "") && !unnamed(title, url))
            if !web {
                // Whichever device learns the session's name fills it in, and a tool's own name never replaces it.
                if isToolName(title) { named = named && isToolName(agreedTitle) }
                else if isToolName(agreedTitle) { named = true }
                // A conversation renamed while this Mac showed the agreed name. A device showing some older name says nothing.
                else if kind == "agents", let had, had.page == page, had.title == agreedTitle { named = true }
            }
        }
        var next = SeenPage(page: page, title: title, at: navigated ? now : had?.page == page ? had!.at : .distantPast, sent: had?.sent,
                            titled: had?.titled ?? .distantPast)
        if navigated || named { next.sent = (page, title); next.titled = now }
        seen[key] = next
        return (navigated, navigated || named)
    }

    static let toolPlaceFields = ["sid", "runId", "path", "params"]
    /// Which session and place a tool tab record names, to compare two.
    static func toolPlace(_ d: [String: Any]) -> String { canonical(d.filter { toolPlaceFields.contains($0.key) }) }
    /// The query of the tool tab a record names.
    static func toolTabParams(_ d: [String: Any]) -> [String: String] {
        var params: [String: String] = [:]
        if let extra = d["params"] as? [String: Any] {
            for (k, v) in extra { if let v = v as? String, syncedToolParam(k), !v.isEmpty { params[k] = v } }
        }
        for (field, param) in [("sid", "sid"), ("runId", "run"), ("path", "path")] {
            if let v = d[field] as? String, !v.isEmpty { params[param] = v }
        }
        return params
    }

    /// Whether this Mac may read a record missing from its snapshot as deleted: always, except tool tabs, split layouts
    /// and device directory entries last written by another device (this Mac doesn't make them its own, so they're
    /// never in its snapshot).
    static func ownsWhenMissing(_ key: String, hlc: String, device: String) -> Bool {
        let col = split(key).0
        guard col == "tooltabs" || col == "splits" || col == "prefs" else { return true }
        return hlc.hasSuffix("-" + device)
    }

    /// Whether a record with no row here was deleted here. Tool tabs and splits belong to one device each, so this Mac
    /// must have had the row (`held`, kept in this installation's own sync state): its device id alone isn't proof.
    static func isDeletion(_ key: String, hlc: String, device: String, held: Set<String>, server: Set<String>) -> Bool {
        let col = split(key).0
        guard col == "tooltabs" || col == "splits" else { return ownsWhenMissing(key, hlc: hlc, device: device) }
        return server.contains(col) && held.contains(key)
    }

    /// Adds the tool tabs and splits on screen now to `held`. True when that changed.
    private func noteHeld() -> Bool {
        guard let browser else { return false }
        var held = state.held ?? []
        for t in browser.tabs where t.kind == .tool && !t.incognito {
            held.insert("tooltabs/\(t.id.uuidString)")
            if let g = t.splitId { held.insert("splits/\(g.uuidString)") }
        }
        for t in browser.tabs where t.kind != .tool && !t.incognito {
            if let g = t.splitId { held.insert("splits/\(g.uuidString)") }
        }
        guard held != state.held else { return false }
        state.held = held
        return true
    }

    /// A tool tab another device asks the Space's owner computer to open (`openOnOwner`: the phone writes it for a
    /// terminal, agent or Files tab it opened), in a Space this Mac owns: its tools run on this Mac's server, so the tab
    /// shows the same live session here. Such a tab is this Mac's like its own from then on (closing it here closes it
    /// everywhere). Tool tabs of other Macs (no `openOnOwner`) are left alone, as before. A Space with no folder has no
    /// owner computer: its tool tabs never open on another device (`ownsSpace` is false for it).
    static func opensToolTab(_ d: [String: Any]?, ownsSpace: (String) -> Bool) -> Bool {
        guard let d, d["openOnOwner"] as? Bool == true, let sid = d["spaceId"] as? String,
              let kind = d["kind"] as? String, BrowserModel.toolKinds.contains(kind) else { return false }
        return ownsSpace(sid)
    }

    private func opensToolTab(_ d: [String: Any]?) -> Bool {
        let me = CloudAccount.shared.session?.deviceId
        return Self.opensToolTab(d) { sid in
            guard let s = self.model?.spaces.first(where: { $0.id == sid }) else { return false }
            let rec = Self.object(self.state.base["spaces/\(sid)"]?.data)
            return Self.opensToolTabs(of: s, location: self.explicitLocation(sid, record: rec), record: rec, me: me)
        }
    }

    /// Whether tool tabs the phone opens in Space `s` (`openOnOwner`) open on this Mac: it owns the Space and the Space
    /// has a folder or a server. A Space with no folder has no owner computer, so never.
    static func opensToolTabs(of s: Space, location: SpaceLocation?, record: [String: Any]?, me: String?) -> Bool {
        s.sync?.isOwnedHere != false && !SpaceLocation.hasNoFolder(s, location: location, record: record, me: me)
    }

    /// The same with nothing seen before (every page as agreed where a record exists).
    static func browserRecords(_ browser: BrowserModel, space sid: String, toolsSync: Bool, splitsSync: Bool, toolTabsLocal: Bool = false,
                               agreed: (String) -> Double?, prior: (String) -> [String: Any]? = { _ in nil }) -> [String: String] {
        var seen: [String: SeenPage] = [:]
        return browserRecords(browser, space: sid, toolsSync: toolsSync, splitsSync: splitsSync, toolTabsLocal: toolTabsLocal,
                              agreed: agreed, prior: prior, seen: &seen)
    }

    /// `order` values for the sidebar's groups of rows (`browserRecords`). Inside a group, agreed values stay wherever
    /// they're still in order (`orders(_:agreed:)`); a group without any agreed value is numbered after everything
    /// before it, so a first push is in sidebar order top to bottom. Only the order inside a group is checked: a device
    /// that lays the groups out differently (an older Melon put the Favorites after the Pinned section and tool tabs
    /// after web tabs) is never "corrected" back and forth.
    static func groupedOrders(_ groups: [[String]], agreed: (String) -> Double?) -> [String: Double] {
        var out: [String: Double] = [:]
        var top = 0.0
        for g in groups where !g.isEmpty {
            let o = g.contains(where: { agreed($0) != nil })
                ? orders(g, agreed: agreed)
                : Dictionary(g.enumerated().map { ($1, top + Double($0 + 1)) }, uniquingKeysWith: { a, _ in a })
            out.merge(o) { a, _ in a }
            top = max(top, o.values.max() ?? top)
        }
        return out
    }

    /// A Space record's link to its server: `environmentId` (the server, `ms2_…`), `serverSpaceId` (its id there) and
    /// `serverName`.
    ///
    /// The owner writes the server it runs the Space on (`known`, with its name), keeping the record's link while it
    /// doesn't know yet. Any other device never rewrites a link that's there; it fills in a missing one (a record
    /// damaged by an older build) from a server it reached itself for that Space (its own SSH login to the Space's
    /// host), and reports a server that disagrees with the record (`conflict`). `serverSpaceId` and `serverName` go
    /// with their server: filled only next to the server they belong to.
    static func serverFields(owned: Bool, known: String?, knownSpace: String?, knownName: String? = nil, prior: [String: Any]?)
        -> (env: String?, space: String?, name: String?, conflict: String?) {
        let known = known.flatMap { $0.hasPrefix("ms2_") ? $0 : nil }
        let str = { (k: String) in (prior?[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        let priorEnv = str("environmentId"), priorSpace = str("serverSpaceId"), priorName = str("serverName")
        let knownName = knownName.flatMap { $0.isEmpty ? nil : $0 }
        if owned {
            guard let env = known ?? priorEnv else { return (nil, nil, nil, nil) }
            let same = env == priorEnv
            return (env, knownSpace ?? (same ? priorSpace : nil), (known != nil ? knownName : nil) ?? (same ? priorName : nil), nil)
        }
        guard let env = priorEnv ?? known else { return (nil, nil, nil, nil) }
        let mine = env == known
        return (env, priorSpace ?? (mine ? knownSpace : nil), priorName ?? (mine ? knownName : nil), known != nil && !mine ? known : nil)
    }

    /// "Available on all my devices" for a Space's record: the model's explicit value, else what the record says (a copy
    /// follows its owner, and the phone may have changed it), else the default for where it runs.
    /// A tool tab's own place in its address (the note, the folder, the selected file, the line, the Git view…), synced
    /// as `params`. Not what the record has its own fields for, nor the page context (Space, theme), nor long values.
    static func syncedToolParam(_ name: String) -> Bool {
        // `command` never travels: a terminal runs it as it opens, so a record would run commands on other devices.
        !["sid", "run", "path", "spaceId", "tool", "theme", "peek", "command"].contains(name) && name.count <= 32
    }
    /// A record's address without a command for a terminal to run (a tool's address can arrive as an ordinary tab's).
    static func withoutCommand(_ url: String) -> String {
        guard url.range(of: "melon:", options: [.caseInsensitive, .anchored]) != nil else { return url }
        // Unreadable: nothing of the query is kept.
        guard var c = URLComponents(string: url) else { return String(url.prefix { $0 != "?" }) }
        guard let items = c.queryItems, items.contains(where: { $0.name == "command" }) else { return url }
        let rest = items.filter { $0.name != "command" }
        c.queryItems = rest.isEmpty ? nil : rest
        return c.string ?? String(url.prefix { $0 != "?" })
    }
    static func toolParams(_ q: [URLQueryItem]) -> [String: String] {
        var out: [String: String] = [:]
        for it in q where syncedToolParam(it.name) {
            if let v = it.value, !v.isEmpty, v.count <= 1000 { out[it.name] = v }
        }
        return out
    }

    static func accountAccess(_ s: Space, record: [String: Any]?) -> Bool {
        if let v = s.sync?.accountAccess { return v }
        // A record can't switch it on for a Space this Mac runs: only a choice made here does.
        if s.sync?.isOwnedHere != false && s.folder?.environmentId == nil && s.folder?.ssh == nil { return false }
        if let v = (record?["access"] as? [String: Any])?["account"] as? Bool { return v }
        if s.sync?.isOwnedHere == false { return (record?["environment"] as? [String: Any])?["kind"] as? String == "ssh" }
        return s.isOnRemoteServer
    }

    /// Order values for `keys` in their on-screen order, reusing the agreed value wherever it's still in order so a move
    /// only rewrites the records that actually moved (fractional indexing).
    private func orders(_ keys: [String]) -> [String: Double] { Self.orders(keys, agreed: baseOrder) }

    /// Keeps the longest run of agreed values that's still in order; everything else is spread evenly into the gaps.
    static func orders(_ keys: [String], agreed: (String) -> Double?) -> [String: Double] {
        let vals = keys.map(agreed)
        // Longest strictly increasing subsequence over the agreed values (patience sorting, O(n log n)).
        var tails: [Int] = [], prevIdx = [Int](repeating: -1, count: keys.count)
        for i in keys.indices {
            guard let v = vals[i] else { continue }
            var lo = 0, hi = tails.count
            while lo < hi { let m = (lo + hi) / 2; if vals[tails[m]]! < v { lo = m + 1 } else { hi = m } }
            if lo > 0 { prevIdx[i] = tails[lo - 1] }
            if lo == tails.count { tails.append(i) } else { tails[lo] = i }
        }
        var keep = Set<Int>()
        var cur = tails.last ?? -1
        while cur >= 0 { keep.insert(cur); cur = prevIdx[cur] }

        var out: [String: Double] = [:]
        var i = 0
        var prev: Double?
        while i < keys.count {
            if keep.contains(i) { out[keys[i]] = vals[i]!; prev = vals[i]!; i += 1; continue }
            var j = i
            while j < keys.count, !keep.contains(j) { j += 1 }        // the run [i, j) needs new values
            let next = j < keys.count ? vals[j]! : nil
            let n = Double(j - i + 1)
            let lo = prev ?? (next.map { $0 - n } ?? 0)
            let hi = next ?? lo + n
            for (k, idx) in (i..<j).enumerated() { out[keys[idx]] = lo + (hi - lo) * Double(k + 1) / n }
            prev = out[keys[j - 1]]
            i = j
        }
        // After many moves into the same gap the values can run out of precision and touch: number everything afresh
        // (every record rewrites once) rather than let two share a value, which other devices would order differently.
        for k in keys.indices.dropFirst() where !(out[keys[k - 1]]! < out[keys[k]]!) {
            return Dictionary(keys.enumerated().map { ($1, Double($0 + 1)) }, uniquingKeysWith: { a, _ in a })
        }
        return out
    }

    private func baseOrder(_ key: String) -> Double? {
        Self.object(state.base[key]?.data)?["order"] as? Double
    }

    // MARK: Remote changes → browser

    private func apply(_ records: [[String: Any]]) {
        guard let model, let browser else { return }
        let me = CloudAccount.shared.session?.deviceId
        var changed: [(col: String, id: String, data: [String: Any]?)] = []
        /// What each changed Space record had before.
        var had: [String: [String: Any]] = [:]
        for r in records {
            guard let col = r["collection"] as? String, let id = r["id"] as? String, let hlc = r["hlc"] as? String else { continue }
            let key = "\(col)/\(id)"
            observe(hlc)
            if let b = state.base[key], b.hlc >= hlc { continue }            // ours is as new or newer (incl. our own echo)
            // A Space this computer doesn't sync (switched off here, or its owner stopped sharing it) takes nothing in.
            if let sid = col == "spaces" ? id : (r["data"] as? [String: Any])?["spaceId"] as? String ?? spaceOf(key, state.base[key]) {
                if let sh = state.shares?[sid], sh.state != "active" { continue }
                if model.spaces.contains(where: { $0.id == sid }), !isSynced(sid) { continue }
            }
            if let o = state.outbox[key], o.hlc >= hlc { continue }
            if r["deviceId"] as? String == me, state.base[key]?.hlc == hlc { continue }
            let data = r["data"] as? [String: Any]
            if data != nil {
                state.heldDeletes?[key] = nil
            } else if r["proven"] as? Bool != true, Self.guardedCollections.contains(col), state.base[key]?.data != nil {
                var held = state.heldDeletes ?? [:]
                held[key] = HeldDelete(hlc: hlc, deviceId: r["deviceId"] as? String ?? "")
                state.heldDeletes = held
                save()
                continue
            }
            let previous = Self.object(state.base[key]?.data)
            if SyncExtras.collections.contains(col) {
                SyncExtras.shared.apply(col: col, id: id, data: data, previous: previous)
            }
            // Spaces by id; tabs by record key.
            let was = col == "spaces" ? id : key
            if col == "spaces" || col == "tabs" || col == "tooltabs", had[was] == nil { had[was] = previous }
            state.base[key] = Rec(data: VaultLogic.storedForm(keyring, collection: col, data: data.map(Self.canonical)), hlc: hlc)
            state.outbox[key] = nil
            if let mine = lastLocal[key] { keptAfterApply[key] = mine }
            // The same tab or folder still lives under the other spelling of its id: only that record went.
            if data == nil, Self.uuidCollections.contains(col), let u = UUID(uuidString: id),
               state.base.contains(where: { k, rec in
                   let (c, i) = Self.split(k)
                   return c == col && i != id && rec.data != nil && UUID(uuidString: i) == u
               }) { continue }
            changed.append((col, id, data))
        }
        refreshWireIds()
        SyncExtras.shared.finishApply()
        defer { repairRemoteCopies() }
        guard !changed.isEmpty else { return }

        // Spaces first (tabs and folders point at them), then folders, then tabs, then the order of everything.
        for c in changed where c.col == "spaces" {
            if let d = c.data {
                let adopted = SpaceIcons.adopt(icon: d["icon"] as? String, data: d["iconImage"] as? String)
                if let s = model.spaces.first(where: { $0.id == c.id }) {
                    // The same icon whose image only now arrived: redraw it.
                    if adopted, (d["icon"] as? String) == s.icon { model.objectWillChange.send() }
                    var patch = Self.lookPatch(s, record: d, previous: had[c.id])
                    let shared = model.profiles.first { $0.name == "Default" }?.id ?? model.profiles.first?.id
                    if let p = Self.profilePatch(s, record: d, previous: had[c.id], defaultProfile: shared) {
                        patch["profileId"] = p
                        seenOwnProfile[c.id] = p == "__own__"
                    }
                    if !patch.isEmpty { model.updateSpace(c.id, patch) }
                    applyAccess(s, record: d)
                    if let incoming = SpaceLocation(record: d) { learnLocation(c.id, incoming) }
                } else if let loc = SpaceLocation.newest(state.locations?[c.id], SpaceLocation(record: d)) {
                    // A Space whose location someone chose: it arrives where that says (hosted here, or on its server).
                    learnLocation(c.id, loc, apply: false)
                    // No folder: this device's own, like on every device (no owner).
                    let mine = loc.kind == .none || (me != nil && loc.owner == me)
                    var sync = SpaceSync(enabled: true, ownerDeviceId: loc.owner, enabledAt: Date().timeIntervalSince1970 * 1000,
                                         origin: mine ? "local" : "remote")
                    // A record neither names a folder here nor switches on sharing of one: both are chosen at this Mac.
                    let hosted = loc.kind == .none || (loc.kind == .device && mine)
                    let access = (d["access"] as? [String: Any])?["account"] as? Bool
                    sync.accountAccess = hosted && access == true ? nil : access
                    syncOverride[c.id] = true
                    creating[c.id] = Date()
                    let binding = loc.kind == .device && mine ? nil : loc.folder(me: me, spaceId: c.id, accountAccess: sync.accountAccess ?? true)
                    model.createSpace(id: c.id, name: d["name"] as? String ?? L10n.t("Space"), folder: nil, icon: d["icon"] as? String,
                                      accent: d["accent"] as? String, accent2: d["accent2"] as? String,
                                      background: d["background"] as? String, profileId: d["ownProfile"] as? Bool == true ? "__own__" : nil, sync: sync,
                                      folderBinding: binding, created: { [weak self] _ in self?.spaceCreated(c.id) })
                } else {
                    // A folder on this Mac is never taken from a record; a Space on an SSH server keeps its server and
                    // remote path (the path is on the server, never on this Mac: it used to be dropped, so a remote Space
                    // arrived here as a plain local one).
                    // A Space with no folder is this device's own like every device's (§7.1): no owner, no server, its
                    // tools run here, whatever owner and server an older build wrote next to it.
                    let noFolder = SpaceLocation.recordHasNoFolder(d, spaceId: c.id)
                    let remoteSSH = noFolder ? nil : Self.sshBinding(record: d)
                    // A copy of a Space another device owns: synced, but never this computer's to share or revoke.
                    let mine = noFolder || ((d["ownerDeviceId"] as? String).map { $0 == me } ?? false)
                    var sync = SpaceSync(enabled: true, ownerDeviceId: noFolder ? nil : d["ownerDeviceId"] as? String,
                                         enabledAt: Date().timeIntervalSince1970 * 1000, origin: mine ? "local" : "remote")
                    let access = (d["access"] as? [String: Any])?["account"] as? Bool
                    sync.accountAccess = access == true && mine && remoteSSH == nil ? nil : access
                    syncOverride[c.id] = true
                    // Available on all my devices: the copy runs on its server directly (account access), no grant needed;
                    // otherwise an SSH Space connects over the same SSH host (this Mac's own SSH config and keys).
                    let binding = mine ? nil : Self.accountBinding(c.id, record: d)
                    creating[c.id] = Date()
                    model.createSpace(id: c.id, name: d["name"] as? String ?? L10n.t("Space"), folder: binding == nil ? remoteSSH?.path : nil, icon: d["icon"] as? String,
                                      accent: d["accent"] as? String, accent2: d["accent2"] as? String,
                                      background: d["background"] as? String, ssh: binding == nil ? remoteSSH?.ssh : nil,
                                      profileId: d["ownProfile"] as? Bool == true ? "__own__" : nil, sync: sync,
                                      folderBinding: binding, created: { [weak self] _ in self?.spaceCreated(c.id) })
                }
            } else if model.spaces.count > 1, model.spaces.contains(where: { $0.id == c.id }) {
                browser.releaseSpace(c.id)
                model.deleteSpace(c.id)
            }
        }
        if changed.contains(where: { $0.col == "spaces" }) { rankSpaces() }
        Self.applyBrowserRecords(changed, to: browser, order: baseOrder, record: { Self.object(self.state.base[$0]?.data) },
                                 previous: { had[$0] }, opensTool: { self.showsToolTab($0) })
        if noteHeld() { save() }
        // Once per launch: another Mac's tool tabs that arrived before this Mac showed them (older builds kept each Mac's
        // terminals and agents to itself) open now.
        if !toolTabsCaughtUp {
            toolTabsCaughtUp = true
            let missing: [(col: String, id: String, data: [String: Any]?)] = state.base.compactMap { key, rec in
                guard key.hasPrefix("tooltabs/"), let d = Self.object(rec.data) else { return nil }
                let id = String(key.dropFirst("tooltabs/".count))
                guard let u = UUID(uuidString: id), browser.info(u) == nil, showsToolTab(d) else { return nil }
                return (col: "tooltabs", id: id, data: d)
            }
            if !missing.isEmpty {
                Self.applyBrowserRecords(missing, to: browser, order: baseOrder, record: { Self.object(self.state.base[$0]?.data) },
                                         opensTool: { self.showsToolTab($0) })
                if noteHeld() { save() }
            }
        }
    }

    // MARK: Tool tabs across Macs
    //
    // A Space with a folder has one set of tool tabs: its terminals, agents, notes and files run on the computer with the
    // folder, and every Mac reaches them (the owner locally, the others through its server), as the phone does. So each
    // Mac shows the others' tool tabs too; before, every Mac kept its own and the phone listed them all. A Space with no
    // folder keeps its tool tabs on each device (their records never leave it).
    private var toolTabsCaughtUp = false
    private func showsToolTab(_ d: [String: Any]) -> Bool {
        if opensToolTab(d) { return true }
        guard let sid = d["spaceId"] as? String, let kind = d["kind"] as? String, BrowserModel.toolKinds.contains(kind),
              let s = model?.spaces.first(where: { $0.id == sid }) else { return false }
        let rec = Self.object(state.base["spaces/\(sid)"]?.data)
        return !SpaceLocation.hasNoFolder(s, location: explicitLocation(sid, record: rec), record: rec,
                                          me: CloudAccount.shared.session?.deviceId)
    }

    /// Pulled folders and tabs into the browser (folders first: tabs point at them), then the order of everything from
    /// the agreed `order` values.
    /// `record` is the agreed record for a key (after this apply).
    /// `opensTool` says which tool tab records become tabs here (`opensToolTab`); a closed tool tab closes here always.
    static func applyBrowserRecords(_ changed: [(col: String, id: String, data: [String: Any]?)], to browser: BrowserModel,
                                    order: (String) -> Double?, record: (String) -> [String: Any]? = { _ in nil },
                                    previous: (String) -> [String: Any]? = { _ in nil },
                                    opensTool: ([String: Any]) -> Bool = { _ in false }) {
        applyNativeRecords(changed.map { c in
            (col: c.col, id: uuidCollections.contains(c.col) ? UUID(uuidString: c.id)?.uuidString ?? c.id : c.id, data: c.data)
        }, to: browser, order: { order(wireKey($0)) }, record: { record(wireKey($0)) }, previous: { previous(wireKey($0)) },
           opensTool: opensTool)
    }

    private static func applyNativeRecords(_ changed: [(col: String, id: String, data: [String: Any]?)], to browser: BrowserModel,
                                           order: (String) -> Double?, record: (String) -> [String: Any]?,
                                           previous: (String) -> [String: Any]?, opensTool: ([String: Any]) -> Bool) {
        // Where this Mac has its rows now, as `order` values: what its next scan would push. A move made here that no
        // scan has taken in yet (the scan waits 1.5 s, a pull can land first) differs from the agreed values, and sorting
        // by those put the row back where it was: a Favorite dragged here jumped back. Only the records that came in
        // take their new places; every other row stays where this Mac has it.
        let incoming = Set(changed.map { "\($0.col)/\($0.id)" })
        let local = localOrders(browser, agreed: { incoming.contains($0) ? nil : order($0) })
        // A row that changes group in this apply (a folder that arrived takes back its tab) goes by its agreed value.
        func group(_ t: TabInfo) -> String {
            "\(t.recordSpaceId ?? "")|\(t.pinned)|\(t.listPinned)|\(t.folderId?.uuidString ?? "")"
        }
        let groupBefore = Dictionary(browser.tabs.map { ($0.id, group($0)) }, uniquingKeysWith: { a, _ in a })
        let parentBefore = Dictionary(browser.folders.map { ($0.id, "\($0.spaceId ?? "")|\($0.parentId?.uuidString ?? "")") },
                                      uniquingKeysWith: { a, _ in a })
        func position(_ key: String, stayed: Bool) -> Double? {
            incoming.contains(key) || !stayed ? order(key) : local[key] ?? order(key)
        }
        for c in changed where c.col == "folders" {
            guard let fid = UUID(uuidString: c.id) else { continue }
            if let d = c.data {
                browser.upsertSyncedFolder(id: fid, name: d["name"] as? String ?? L10n.t("Folder"), spaceId: d["spaceId"] as? String,
                                           collapsed: d["collapsed"] as? Bool ?? false,
                                           parentId: (d["parentId"] as? String).flatMap(UUID.init(uuidString:)))
            } else { browser.deleteFolder(fid, keepContents: true) }
        }
        for c in changed where c.col == "tabs" {
            guard let tid = UUID(uuidString: c.id) else { continue }
            if let d = c.data, let sent = d["url"] as? String {
                // Only web addresses come in from another device. The tab itself is kept either way (dropping it would
                // read as closed here): as it is when it exists, else blank; the record keeps its address.
                let syncable = isSyncableURL(sent)
                let url = syncable ? withoutCommand(sent) : "about:blank"
                let pinnedURL = (d["pinnedURL"] as? String).flatMap { isSyncableURL($0) ? withoutCommand($0) : nil }
                let fid = (d["folderId"] as? String).flatMap(UUID.init(uuidString:))
                if browser.info(tid) != nil {
                    // What the other device didn't change stays as it is here: a tab only moved or renamed there may have
                    // gone on since.
                    let was = previous("tabs/\(c.id)")
                    let samePage = was.map { $0["url"] as? String == sent } ?? false
                    browser.updateSyncedTab(id: tid, url: samePage || !syncable ? nil : url,
                                            title: samePage && was?["title"] as? String == d["title"] as? String ? nil : d["title"] as? String ?? url,
                                            spaceId: d["spaceId"] as? String,
                                            pinned: d["pinned"] as? Bool ?? false, folderId: fid,
                                            listPinned: d["listPinned"] as? Bool ?? false, customTitle: d["customTitle"] as? String,
                                            pinnedURL: pinnedURL, pinnedTitle: d["pinnedTitle"] as? String,
                                            // Turned off only when the other device says it did (it was on before).
                                            everywhere: d["everywhere"] as? Bool == true ? true : was?["everywhere"] as? Bool == true ? false : nil)
                } else {
                    browser.insertSyncedTab(id: tid, url: url, title: d["title"] as? String ?? url, spaceId: d["spaceId"] as? String,
                                            pinned: d["pinned"] as? Bool ?? false, folderId: fid,
                                            listPinned: d["listPinned"] as? Bool ?? false, customTitle: d["customTitle"] as? String,
                                            pinnedURL: pinnedURL, pinnedTitle: d["pinnedTitle"] as? String,
                                            everywhere: d["everywhere"] as? Bool ?? false)
                }
            } else if browser.info(tid) != nil {
                browser.closeTab(tid, force: true)
            }
        }
        // Tool tabs: one opened on another device for this Mac to open (the phone's terminal) arrives asleep, on the same
        // session; a tool tab closed on another device (the phone closes tool tabs too) closes here.
        for c in changed where c.col == "tooltabs" {
            guard let tid = UUID(uuidString: c.id) else { continue }
            if let d = c.data {
                // A tool tab this Mac has too (the same session), changed on another device: its place follows.
                if browser.info(tid)?.kind == .tool {
                    // Where it is follows only when the other device took it elsewhere.
                    let was = previous("tooltabs/\(c.id)")
                    let moved = was.map { toolPlace($0) != toolPlace(d) } ?? true
                    let titled = (d["title"] as? String).map { !Self.isToolName($0) } ?? false
                        || was.map { $0["title"] as? String != d["title"] as? String } ?? true
                    browser.updateSyncedToolTab(id: tid, spaceId: d["spaceId"] as? String,
                                                folderId: (d["folderId"] as? String).flatMap(UUID.init(uuidString:)),
                                                listPinned: d["listPinned"] as? Bool ?? false, customTitle: d["customTitle"] as? String,
                                                params: moved ? toolTabParams(d) : nil, title: titled ? d["title"] as? String : nil,
                                                pinned: d["pinned"] as? Bool)
                    continue
                }
                guard browser.info(tid) == nil, opensTool(d), let kind = d["kind"] as? String else { continue }
                browser.insertSyncedToolTab(id: tid, kind: kind, params: toolTabParams(d), title: d["title"] as? String ?? kind.capitalized,
                                            spaceId: d["spaceId"] as? String,
                                            folderId: (d["folderId"] as? String).flatMap(UUID.init(uuidString:)),
                                            listPinned: d["listPinned"] as? Bool ?? false, customTitle: d["customTitle"] as? String,
                                            pinned: d["pinned"] as? Bool ?? false)
            } else if browser.info(tid)?.kind == .tool {
                browser.closeTab(tid, force: true)
            }
        }
        // Folders that just arrived take back the tabs their records put there, which came first (an earlier page of
        // the pull, an earlier sync) and waited in Today.
        let arrived = Set(changed.filter { $0.col == "folders" && $0.data != nil }.compactMap { UUID(uuidString: $0.id) })
        if !arrived.isEmpty {
            for t in browser.tabs where t.folderId == nil && !t.listPinned && !t.pinned {
                guard let f = (record(rowKey(t))?["folderId"] as? String).flatMap(UUID.init(uuidString:)),
                      arrived.contains(f), browser.folders.contains(where: { $0.id == f && $0.spaceId == t.spaceId }) else { continue }
                browser.setFolder(t.id, f)
                if t.kind != .tool, let rec = record("tabs/\(t.id.uuidString)"), let pu = rec["pinnedURL"] as? String {
                    browser.adoptSyncedPinnedURL(t.id, withoutCommand(pu), title: rec["pinnedTitle"] as? String)
                }
            }
        }
        // Splits made on another Mac show here too: the tabs its records put in a split (the ones this Mac has) form it,
        // laid out as that Mac's split record says; a tab its record takes out of a split leaves it here.
        var wanted: [UUID: UUID?] = [:]
        for c in changed where (c.col == "tabs" || c.col == "tooltabs") && c.data != nil {
            guard let tid = UUID(uuidString: c.id), browser.info(tid) != nil else { continue }
            wanted[tid] = (c.data?["splitId"] as? String).flatMap(UUID.init(uuidString:))
        }
        var layouts: [UUID: SavedSplitLayout] = [:]
        for c in changed where c.col == "splits" {
            guard let gid = UUID(uuidString: c.id), let d = c.data else { continue }
            layouts[gid] = SavedSplitLayout(axisVertical: d["axisVertical"] as? Bool ?? false, fractions: d["fractions"] as? [Double] ?? [],
                                            tree: (d["tree"] as? [String: Any]).flatMap(savedTree))
        }
        if !wanted.isEmpty || !layouts.isEmpty { browser.applySyncedSplits(wanted, layouts: layouts) }

        var tabOrder: [UUID: Double] = [:], folderOrder: [UUID: Double] = [:]
        for t in browser.tabs {
            if let o = position(rowKey(t), stayed: groupBefore[t.id] == group(t)) { tabOrder[t.id] = o }
        }
        for f in browser.folders {
            let stayed = parentBefore[f.id] == "\(f.spaceId ?? "")|\(f.parentId?.uuidString ?? "")"
            if let o = position("folders/\(f.id.uuidString)", stayed: stayed) { folderOrder[f.id] = o }
        }
        browser.applySyncedOrder(tabOrder: tabOrder, folderOrder: folderOrder)
    }

    /// A tab's record key (tool tabs have their own collection).
    static func rowKey(_ t: TabInfo) -> String { "\(t.kind == .tool ? "tooltabs" : "tabs")/\(t.id.uuidString)" }

    /// `order` values for every tab and folder where the browser has it now, group by group (a Space's Favorites, each
    /// container of its Pinned section, its Today), the way `browserRecords` numbers them: agreed values stay wherever
    /// they're still in order, rows moved here since get values that fit their new place. Only rows with an agreed value
    /// get one: a row without (no record yet, a page that never syncs) keeps its slot when the others are sorted, rather
    /// than a made-up value that could tie with one that just came in.
    static func localOrders(_ browser: BrowserModel, agreed: (String) -> Double?) -> [String: Double] {
        var groups: [[String]] = []
        var spaces: [String?] = []
        for sid in browser.tabs.map(\.recordSpaceId) + browser.folders.map(\.spaceId) where !spaces.contains(sid) { spaces.append(sid) }
        for sid in spaces {
            groups.append(browser.tabs.filter { $0.recordSpaceId == sid && $0.pinned && $0.mirrorOf == nil }.map(rowKey))
            let pool = browser.tabs.filter { $0.spaceId == sid && !$0.pinned }
            let byId = Dictionary(pool.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            let rank = PinnedOrder.rank(browser.pinnedOrder)
            var listed = Set<UUID>()
            func walk(_ parent: UUID?, _ depth: Int) {
                var line: [String] = [], inner: [UUID] = []
                for item in browser.pinnedChildren(of: parent, space: sid, pool: pool, rank: rank) where !listed.contains(item.id) {
                    listed.insert(item.id)
                    switch item {
                    case .folder(let f): line.append("folders/\(f.uuidString)"); inner.append(f)
                    case .tab(let t): if let tab = byId[t] { line.append(rowKey(tab)) }
                    }
                }
                groups.append(line)
                if depth < 24 { for f in inner { walk(f, depth + 1) } }
            }
            walk(nil, 0)
            groups.append(browser.folders.filter { $0.spaceId == sid && !listed.contains($0.id) }.map { "folders/\($0.id.uuidString)" })
            groups.append(pool.filter { !listed.contains($0.id) }.map(rowKey))
        }
        var out: [String: Double] = [:]
        for g in groups where !g.isEmpty {
            for (k, v) in orders(g, agreed: agreed) where agreed(k) != nil && out[k] == nil { out[k] = v }
        }
        return out
    }

    /// The `ownProfile` a Space's record gets (nil: none): this Mac's when switched here, else the agreed one. Never chosen
    /// anywhere, a Space on a shared profile says nothing, so it can't switch another device's back to it.
    static func recordOwnProfile(own: Bool, was: Bool?, prior: Bool?) -> Bool? {
        if let was, was != own, own != prior { return own }
        return prior ?? (own ? true : nil)
    }

    /// The profile another device's "Own profile" asks for here: "__own__", the Default profile, or nil to leave it. A
    /// named profile chosen here is never replaced by the setting being off elsewhere.
    static func profilePatch(_ s: Space, record d: [String: Any], previous: [String: Any]?, defaultProfile: String?) -> String? {
        guard let own = d["ownProfile"] as? Bool, previous?["ownProfile"] as? Bool != own else { return nil }
        if own { return s.profileId == s.id ? nil : "__own__" }
        return s.profileId == s.id ? defaultProfile : nil
    }

    /// The name and look another device's Space record changes here. A value it no longer carries but had before (a
    /// gradient's second colour, a background, an icon removed there) is cleared; one it never had is left alone.
    static func lookPatch(_ s: Space, record d: [String: Any], previous: [String: Any]?) -> [String: Any] {
        var patch: [String: Any] = [:]
        let current: [(String, String?)] = [("name", s.name), ("icon", s.icon), ("accent", s.accent), ("accent2", s.accent2),
                                            ("background", s.background)]
        for (k, cur) in current {
            if let v = d[k] as? String {
                if v != cur { patch[k] = v }
            } else if k != "name", cur != nil, previous?[k] is String {
                patch[k] = NSNull()
            }
        }
        return patch
    }

    /// Spaces being made from records. Creating one is asynchronous, so until all are in and ranked the sidebar's order
    /// isn't the account's: a scan then would send that half-made order to every device as a reorder.
    private var creating: [String: Date] = [:]

    private func spaceCreated(_ id: String) {
        creating[id] = nil
        rankSpaces()
    }

    /// Spaces in their synced order: the ones with an agreed position take the places such Spaces hold, in position
    /// order; any other (not synced, not pushed yet) stays where it is. Also run once a Space created from a record is
    /// in the model, since creating it is asynchronous (several at once could otherwise land in any order).
    private func rankSpaces() {
        guard let model else { return }
        let ids = model.spaces.map(\.id)
        let ranked = Self.ranked(ids) { self.baseOrder("spaces/\($0)") }
        if ranked != ids { model.reorderSpaces(ranked) }
    }

    /// `ids` with those that have a position re-sorted among their own slots (ties keep their current order).
    static func ranked<ID>(_ ids: [ID], by position: (ID) -> Double?) -> [ID] {
        let pos = ids.map(position)
        let slots = ids.indices.filter { pos[$0] != nil }
        let sorted = slots.sorted { (pos[$0]!, $0) < (pos[$1]!, $1) }
        var out = ids
        for (slot, from) in zip(slots, sorted) { out[slot] = ids[from] }
        return out
    }

    /// The folder a copy gets when its Space is available on all the account's devices or runs on a computer: on its
    /// server, by server id. A copy of a computer's Space that isn't shared stays bound to it: the Core says so instead
    /// of connecting.
    static func accountBinding(_ spaceId: String, record d: [String: Any]) -> [String: Any]? {
        guard (d["access"] as? [String: Any])?["account"] as? Bool == true || (d["environment"] as? [String: Any])?["kind"] as? String == "local",
              let env = d["environmentId"] as? String, env.hasPrefix("ms2_") else { return nil }
        return ["path": d["folderPath"] as? String ?? "~", "environmentId": env, "remoteSpaceId": d["serverSpaceId"] as? String ?? spaceId]
    }

    /// Copies of other devices' remote Spaces that an older build created as plain local Spaces (it dropped the SSH host
    /// because the server's path doesn't exist on this Mac): give them back their server, from the last synced record.
    private func repairRemoteCopies() {
        guard let model else { return }
        reconcileLocations()
        neutralizeFolderless()
        for s in model.spaces where s.sync?.isOwnedHere == false && s.folder?.environmentId == nil && s.folder?.ssh == nil {
            if state.locations?[s.id] != nil { continue }
            guard let d = Self.object(state.base["spaces/\(s.id)"]?.data), !hasNoFolder(s, record: d) else { continue }
            if let b = Self.accountBinding(s.id, record: d) { model.updateSpace(s.id, ["folder": b]) }
            else if let b = Self.sshFolder(record: d) { model.updateSpace(s.id, ["folder": b]) }
        }
        // A copy already bound to its server follows a new server identity: the record's server (its owner writes the one
        // it runs now), else, for a folder on another Mac, the server that Mac lists in the device directory. Without this
        // a copy kept dialing the old identity's dead tunnel after the owner Mac's identity was replaced.
        for s in model.spaces where s.sync?.isOwnedHere == false && s.folder?.ssh == nil {
            guard let bound = s.folder?.environmentId, bound.hasPrefix("ms2_"), explicitLocation(s.id) == nil,
                  let d = Self.object(state.base["spaces/\(s.id)"]?.data) else { continue }
            var target = (d["environmentId"] as? String).flatMap { $0.hasPrefix("ms2_") ? $0 : nil }
            if target == nil || target == bound, (d["environment"] as? [String: Any])?["kind"] as? String == "local" || d["environment"] == nil,
               let owner = s.sync?.ownerDeviceId ?? d["ownerDeviceId"] as? String, let current = directoryServerId(owner) {
                target = current
            }
            guard let target, target != bound, let f = s.folder else { continue }
            NSLog("%@", "[Melon] Space \(s.id) moves from server \(bound) to \(target) (its owner's server now)")
            model.updateSpace(s.id, ["folder": ["path": f.path ?? "~", "environmentId": target, "remoteSpaceId": f.remoteSpaceId ?? s.id]])
        }
    }

    /// Spaces with no folder from before locations (no explicit `location`): every device makes its copy its own, with no
    /// owner and nothing bound (a copy an older build bound to the owner Mac's server, through account access, unbinds:
    /// its tools run on this Mac). One this Mac took as its own whose record now gives it another device's folder (an
    /// older build there chose one) becomes a copy again, which `repairRemoteCopies` then binds.
    private func neutralizeFolderless() {
        guard let model else { return }
        let me = CloudAccount.shared.session?.deviceId
        for s in model.spaces where s.isSynced {
            let d = Self.object(state.base["spaces/\(s.id)"]?.data)
            if explicitLocation(s.id, record: d) != nil { continue }          // `reconcileLocations` applies it
            var patch: [String: Any] = [:]
            if hasNoFolder(s, record: d) {
                if let sync = SpaceLocation.deviceNeutral(s.sync), s.sync != nil { patch["sync"] = sync.dict }
                if s.sync?.isOwnedHere == false, s.folder != nil { patch["folder"] = NSNull() }
            } else if s.sync?.isOwnedHere != false, s.sync?.ownerDeviceId == nil, s.folder == nil || s.folder?.path?.isEmpty == true,
                      let d, let owner = d["ownerDeviceId"] as? String, !owner.isEmpty, owner != me {
                var sync = s.sync ?? SpaceSync(enabled: true)
                sync.origin = "remote"; sync.ownerDeviceId = owner
                patch["sync"] = sync.dict
            }
            guard !patch.isEmpty else { continue }
            let key = "\(s.id)|\(patch.keys.sorted())|\(s.sync?.origin ?? "")|\(s.sync?.ownerDeviceId ?? "")|\(s.folder?.environmentId ?? s.folder?.ssh ?? "")"
            guard appliedNeutral.insert(key).inserted else { continue }      // in flight (the model refreshes after the Core)
            NSLog("%@", "[Melon] Space \(s.id): \(patch["sync"] != nil && hasNoFolder(s, record: d) ? "no folder, runs on each device itself" : "a copy again (its record names its owner's folder)")")
            model.updateSpace(s.id, patch)
        }
    }
    private var appliedNeutral: Set<String> = []

    /// Whether a synced Space has no folder (docs/REMOTE-PROTOCOL.md §7.1): device-neutral, no owner or host device, its
    /// tools run on whichever device uses it. `record` defaults to the agreed one.
    func hasNoFolder(_ s: Space, record: [String: Any]? = nil) -> Bool {
        let d = record ?? Self.object(state.base["spaces/\(s.id)"]?.data)
        return SpaceLocation.hasNoFolder(s, location: explicitLocation(s.id, record: d), record: d,
                                         me: CloudAccount.shared.session?.deviceId)
    }

    /// Turning sync off for this Space only unlinks this Mac's copy (`.detachHere`): a copy of another device's Space, or a
    /// Space with no folder whose share another device registered (Melon Cloud only lets that one stop it for everyone).
    func stopsAsCopy(_ s: Space) -> Bool {
        if s.sync?.isOwnedHere == false { return true }
        guard hasNoFolder(s), let holder = state.shares?[s.id]?.ownerDeviceId else { return false }
        return holder != CloudAccount.shared.session?.deviceId
    }

    /// The folder a copy of a Space on an SSH server gets: host, path and — so two Spaces in one folder of one server
    /// stay two — its id on that server.
    static func sshFolder(record d: [String: Any]) -> [String: Any]? {
        guard let r = sshBinding(record: d) else { return nil }
        var f: [String: Any] = ["path": r.path, "ssh": r.ssh]
        if let sid = d["serverSpaceId"] as? String, !sid.isEmpty { f["remoteSpaceId"] = sid }
        return f
    }

    /// A Space on an SSH server, as its record describes it: the SSH host and the path on that server.
    static func sshBinding(record d: [String: Any]) -> (ssh: String, path: String)? {
        guard (d["environment"] as? [String: Any])?["kind"] as? String == "ssh",
              let ssh = d["ssh"] as? String, !ssh.isEmpty else { return nil }
        return (ssh, (d["folderPath"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "~")
    }

    /// Whether a record switching sharing off is ignored: a folder this computer shares, "off" written under its own id.
    /// Another device's "off" (the phone, another Mac) always applies.
    static func refusesOff(account: Bool, hosted: Bool, chosen: Bool?, writtenHere: Bool) -> Bool {
        !account && hosted && chosen == true && writtenHere
    }

    /// A pulled Space record changed "Available on all my devices" (another device, or the phone): take it into the model
    /// (the Core then applies it to the server: as credential holder here, or narrowing as any device). A copy also binds
    /// to (or leaves) its server.
    private func applyAccess(_ s: Space, record d: [String: Any]) {
        guard let model, let v = (d["access"] as? [String: Any])?["account"] as? Bool else { return }
        // It is switched on only by the Mac whose folder it shares; off is taken from anywhere.
        let me = CloudAccount.shared.session?.deviceId
        let hosted = SpaceLocation.isLocalFolder(s.folder)
            || explicitLocation(s.id, record: d).map { $0.kind == .none || ($0.kind == .device && $0.owner == me) }
                ?? (s.sync?.isOwnedHere != false && s.folder?.ssh == nil && s.folder?.environmentId == nil)
        // An "off" under this Mac's own id comes from a second copy of this install (a test copy, restored data), not from
        // the person: this Mac keeps sharing, and its next push puts the record right.
        let key = "spaces/\(s.id)"
        if Self.refusesOff(account: v, hosted: hosted, chosen: s.sync?.accountAccess,
                           writtenHere: me.map { state.base[key]?.hlc.hasSuffix("-" + $0) == true } ?? false) {
            keptAfterApply[key] = nil
        } else if !(v && hosted), v != s.accountAccessOn || s.sync?.accountAccess == nil {
            var sync = s.sync ?? SpaceSync(enabled: true)
            if sync.accountAccess != v { sync.accountAccess = v; model.updateSpace(s.id, ["sync": sync.dict]) }
        }
        guard s.sync?.isOwnedHere == false else { return }
        // A chosen location binds the copy itself (`reconcileLocations`): account access never turns it into a local one.
        if explicitLocation(s.id, record: d) != nil { return }
        // No folder: never bound to another device's server (`neutralizeFolderless`), whatever server the record names.
        if hasNoFolder(s, record: d) { return }
        // Switched off, the copy stays bound: unbound it would run in a folder here. The Core says it isn't shared.
        if let b = Self.accountBinding(s.id, record: d), s.folder?.environmentId == nil { model.updateSpace(s.id, ["folder": b]) }
    }

    // MARK: Location (docs/REMOTE-PROTOCOL.md §7.1)

    /// The newest explicit location known for a Space: this Mac's memory of it, or the record's (`record`, else the
    /// agreed one). nil while nobody ever chose one (older rules apply).
    func explicitLocation(_ spaceId: String, record: [String: Any]? = nil) -> SpaceLocation? {
        SpaceLocation.newest(state.locations?[spaceId],
                             SpaceLocation(record: record ?? Self.object(state.base["spaces/\(spaceId)"]?.data)))
    }

    /// A pulled record's location: kept when it is newer (or fills in the same change), and applied to the Space here.
    /// An older one (a stale snapshot) changes nothing; this Mac's next snapshot writes the newer one back.
    private func learnLocation(_ spaceId: String, _ incoming: SpaceLocation, apply: Bool = true) {
        let known = state.locations?[spaceId]
        guard var next = SpaceLocation.newest(known, incoming), next != known else { return }
        // It names a folder here that nobody here chose: what is true is said instead (and sent with the next snapshot).
        if let s = model?.spaces.first(where: { $0.id == spaceId }),
           let truth = SpaceLocation.refusal(of: next, for: s, known: known, me: CloudAccount.shared.session?.deviceId,
                                             chosenHere: state.localChoices?[spaceId], now: Date().timeIntervalSince1970 * 1000) {
            NSLog("%@", "[Melon] Space \(spaceId): refused a location naming a folder on this Mac (set by \(next.setBy))")
            next = truth
            scheduleScan()
            syncSoon()
        }
        var all = state.locations ?? [:]
        all[spaceId] = next
        state.locations = all
        save()
        if apply { reconcileLocations() }
    }

    /// The host fills in what it knows about its own server (its id, name, the Space's id there) without making a new
    /// change of it; nobody else does. Kept so every later snapshot says the same.
    private func filledByHost(_ loc: SpaceLocation, space s: Space) -> SpaceLocation {
        guard let me = CloudAccount.shared.session?.deviceId, loc.owner == me else { return loc }
        var l = loc
        switch loc.kind {
        case .device:
            // This Mac is the host, so the server is this Mac's own, as it answers now: when its identity was replaced
            // (its key became unreadable), the record must follow, or every other device keeps looking for a server
            // that no longer exists.
            l.serverId = localServerId ?? l.serverId
            l.serverName = l.serverName ?? CloudConfig.deviceName
            l.serverSpaceId = l.serverSpaceId ?? s.id
        case .ssh:
            guard s.folder?.ssh == loc.ssh, let k = serverIds[s.id] else { break }
            l.serverId = l.serverId ?? k.id
            l.serverName = l.serverName ?? k.name
            l.serverSpaceId = l.serverSpaceId ?? s.folder?.remoteSpaceId
        case .none: break
        }
        if l != loc { var all = state.locations ?? [:]; all[s.id] = l; state.locations = all; save() }
        return l
    }

    /// Every Space with a chosen location runs where it says: hosted here (its folder on this Mac, owned here), or on its
    /// host (bound to that server, a copy here). A Space this Mac used to host is relinquished: this Mac's own server stops
    /// letting others into it (account access follows in the Core; grants are revoked here).
    private func reconcileLocations() {
        guard let model, let locs = state.locations, !locs.isEmpty else { return }
        let me = CloudAccount.shared.session?.deviceId
        for s in model.spaces where s.isSynced {
            guard var loc = locs[s.id] else { continue }
            // Hosted on another Mac: its server is the one that Mac lists in the account's device directory now. A Mac
            // whose server identity was replaced keeps that entry current before its Spaces' records catch up; without
            // this the other devices kept dialing the old identity's dead tunnel.
            if loc.kind == .device, let host = loc.deviceId, host != me, let current = directoryServerId(host),
               current != loc.serverId {
                NSLog("%@", "[Melon] Space \(s.id): \(loc.serverName ?? host) runs server \(current) now (the record says \(loc.serverId ?? "none"))")
                loc.serverId = current
            }
            let access = (Self.object(state.base["spaces/\(s.id)"]?.data)?["access"] as? [String: Any])?["account"] as? Bool
            let p = loc.plan(for: s, me: me, chosenHere: state.localChoices?[s.id], recordAccess: access)
            var patch: [String: Any] = [:]
            if let sync = p.sync { patch["sync"] = sync.dict }
            if let f = p.folder { patch["folder"] = f ?? NSNull() }
            guard !patch.isEmpty else { continue }
            let key = "\(s.id)|\(loc.v)|\(loc.setBy)|\(loc.serverId ?? "")|\(patch.keys.sorted())|\(s.folder?.path ?? "")|\(s.sync?.origin ?? "")"
            guard appliedLocations.insert(key).inserted else { continue }    // in flight (the model refreshes after the Core)
            if p.relinquish {
                let id = s.id
                Task { _ = try? await MelonClient().callRaw("remote.revokeSpaceAccess", params: ["spaceId": id]) }
            }
            let place = loc.kind == .none ? L10n.t("with no folder, on each device itself") : loc.owner == me ? "here" : "on \(loc.serverName ?? "another device")"
            NSLog("%@", "[Melon] Space \(s.id) runs \(place) now (location v\(loc.v))")
            model.updateSpace(s.id, patch)
        }
    }
    private var appliedLocations: Set<String> = []

    /// The server a device of the account runs now, from its entry in the synced device directory.
    private func directoryServerId(_ deviceId: String) -> String? {
        for (key, rec) in state.base where key.hasPrefix("prefs/") {
            if let d = AccountDevice(record: Self.object(rec.data)), d.id == deviceId, d.serverId.hasPrefix("ms2_") { return d.serverId }
        }
        return nil
    }

    /// The person chose where a Space runs (the Space editor, on any device of the account): a new explicit change that
    /// wins over every earlier one. A Space that doesn't sync just takes the folder here.
    func setLocation(_ spaceId: String, _ choice: LocationChoice, accountAccess: Bool?) {
        guard let model, let s = model.spaces.first(where: { $0.id == spaceId }) else { return }
        guard let me = CloudAccount.shared.session?.deviceId, active, isSynced(spaceId) else {
            switch choice {
            case .thisMac(let p): model.updateSpace(spaceId, ["folder": p.map { ["path": $0] } ?? NSNull()])
            case .ssh(let h, let p): model.updateSpace(spaceId, ["folder": ["path": p.isEmpty ? "~" : p, "ssh": h]])
            case .device: break          // needs the account: never offered then
            }
            return
        }
        Task { @MainActor in
            if localServerId == nil { _ = await serverInfo(forSpace: "") }
            let v = (explicitLocation(spaceId)?.v ?? 0) + 1
            let now = Date().timeIntervalSince1970 * 1000
            let loc: SpaceLocation
            switch choice {
            case .thisMac(nil):
                loc = SpaceLocation(kind: .none, v: v, setBy: me, setAt: now)
            case .thisMac(let p?):
                loc = SpaceLocation(kind: .device, serverId: localServerId, serverSpaceId: spaceId, serverName: CloudConfig.deviceName,
                                    deviceId: me, folderPath: p, v: v, setBy: me, setAt: now)
            case .device(let id, let name, let sid, let p):
                loc = SpaceLocation(kind: .device, serverId: sid, serverSpaceId: spaceId, serverName: name, deviceId: id,
                                    folderPath: p.isEmpty ? nil : p, v: v, setBy: me, setAt: now)
            case .ssh(let h, let p):
                // The same server as before keeps its id and the Space's id there.
                let prev = explicitLocation(spaceId)
                let same = prev?.kind == .ssh && prev?.ssh == h
                loc = SpaceLocation(kind: .ssh, serverId: same ? prev?.serverId : nil, serverSpaceId: same ? prev?.serverSpaceId : nil,
                                    serverName: same ? prev?.serverName : nil, folderPath: p.isEmpty ? "~" : p, ssh: h,
                                    v: v, setBy: me, setAt: now)
            }
            var all = state.locations ?? [:]
            all[spaceId] = loc
            state.locations = all
            var chosen = state.localChoices ?? [:]
            if case .thisMac(let p?) = choice { chosen[spaceId] = p } else { chosen[spaceId] = nil }
            state.localChoices = chosen
            if loc.kind == .ssh { serverIds[spaceId] = nil }       // learned again from the new server
            save()
            if let accountAccess, accountAccess != s.accountAccessOn || s.sync?.accountAccess == nil {
                var sync = s.sync ?? SpaceSync(enabled: true)
                sync.accountAccess = accountAccess
                model.updateSpace(spaceId, ["sync": sync.dict])
            }
            reconcileLocations()
            handedSession = nil                 // the Core gets the new server's account access key
            scheduleScan()
            syncSoon()
        }
    }

    /// Where a Space runs, as the Space editor shows it.
    func locationChoice(of s: Space) -> LocationChoice {
        let me = CloudAccount.shared.session?.deviceId
        if let loc = explicitLocation(s.id) {
            switch loc.kind {
            case .none: return .thisMac(nil)
            case .ssh: return .ssh(host: loc.ssh ?? "", path: loc.folderPath ?? "~")
            case .device:
                let host = loc.deviceId ?? loc.setBy
                if host == me { return .thisMac(loc.folderPath ?? s.folder?.path) }
                return .device(id: host, name: loc.serverName ?? deviceName(host) ?? L10n.t("Another device"), serverId: loc.serverId,
                               path: loc.folderPath ?? "~")
            }
        }
        // Older records: what this Mac runs, or for a copy, its owner's folder.
        let d = Self.object(state.base["spaces/\(s.id)"]?.data)
        if s.isSynced, d != nil, hasNoFolder(s, record: d) { return .thisMac(nil) }
        if let h = s.folder?.ssh ?? Self.sshBinding(record: d ?? [:])?.ssh, s.folder?.ssh != nil || s.sync?.isOwnedHere == false {
            return .ssh(host: h, path: s.folder?.ssh != nil ? (s.folder?.path ?? "~") : (d?["folderPath"] as? String ?? "~"))
        }
        if s.sync?.isOwnedHere == false, let owner = s.sync?.ownerDeviceId ?? d?["ownerDeviceId"] as? String, owner != me,
           (d?["environment"] as? [String: Any])?["kind"] as? String == "local" {
            return .device(id: owner, name: deviceName(owner) ?? (d?["serverName"] as? String) ?? L10n.t("Another device"),
                           serverId: d?["environmentId"] as? String, path: d?["folderPath"] as? String ?? "~")
        }
        if s.folder?.environmentId != nil, s.folder?.ssh == nil, let n = d?["serverName"] as? String {
            return .ssh(host: n, path: s.folder?.path ?? "~")
        }
        // A copy says what its record says (its owner's choice), not whatever an older build left bound here: choosing a
        // folder of this Mac then is a change, and every device follows it.
        if s.sync?.isOwnedHere == false, let d, (d["environment"] as? [String: Any])?["kind"] as? String == "none" { return .thisMac(nil) }
        return .thisMac(s.folder?.path.flatMap { $0.isEmpty ? nil : $0 })
    }

    /// The account's other Macs that can host a Space (from the synced device directory), with whether each looks online.
    func accountDevices() async -> [AccountDevice] {
        let me = CloudAccount.shared.session?.deviceId
        var out = state.base.compactMap { key, rec -> AccountDevice? in
            key.hasPrefix("prefs/") ? AccountDevice(record: Self.object(rec.data)) : nil
        }.filter { $0.id != me }
        if let data = try? await MelonClient().callRaw("remote.accountServers", timeout: 20),
           let list = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
            for i in out.indices { out[i].online = list.first { $0["serverId"] as? String == out[i].serverId }?["online"] as? Bool ?? false }
        }
        return out.sorted { ($0.online == true ? 0 : 1, $0.name) < ($1.online == true ? 0 : 1, $1.name) }
    }

    /// What changing the Space's location to `choice` disconnects, for the editor's confirmation (nil: nothing).
    func locationMoveWarning(_ spaceId: String, _ choice: LocationChoice) -> LocationMoveWarning? {
        guard let me = CloudAccount.shared.session?.deviceId else { return nil }
        return LocationMoveWarning.check(current: explicitLocation(spaceId), choice: choice, me: me, deviceName: deviceName)
    }

    /// A device's name from the directory.
    func deviceName(_ id: String) -> String? {
        state.base.lazy.compactMap { key, rec -> AccountDevice? in
            key.hasPrefix("prefs/") ? AccountDevice(record: Self.object(rec.data)) : nil
        }.first { $0.id == id }?.name
    }

    // MARK: Per-Space sync + sharing

    /// Sync switched in this run but not yet reflected by the Core's Space list (the RPC is in flight).
    private var syncOverride: [String: Bool] = [:]

    func isSynced(_ spaceId: String) -> Bool {
        guard let s = model?.spaces.first(where: { $0.id == spaceId }) else { return syncOverride[spaceId] ?? false }
        if let o = syncOverride[spaceId] {
            if o == s.isSynced { syncOverride[spaceId] = nil }
            return o
        }
        return s.isSynced
    }

    /// The Space a record belongs to: its own id for `spaces/<id>`, else the `spaceId` it carries.
    private func spaceOf(_ key: String, _ rec: Rec?) -> String? {
        let (col, id) = Self.split(key)
        if col == "spaces" { return id }
        return Self.object(rec?.data)?["spaceId"] as? String
    }

    /// Drop what is known of a Space's records before removing its tabs here, so that removal isn't sent as a deletion.
    func forget(spaceId: String) {
        let keys = baseKeys(of: spaceId)
        guard !keys.isEmpty else { return }
        for k in keys { state.base[k] = nil; state.outbox[k] = nil }
        save()
    }

    private func baseKeys(of spaceId: String) -> [String] {
        state.base.compactMap { key, rec in spaceOf(key, rec) == spaceId ? key : nil }
    }

    /// Spaces already in sync when per-Space sync arrived get an explicit record (owned here unless another device claims
    /// them first, see `syncShares`). Every other Space syncs by default too; only an explicit opt-out keeps one here.
    private func migrateSpaceSync() {
        guard state.migratedSpaceSync != true, let model, model.connected, !model.spaces.isEmpty else { return }
        state.migratedSpaceSync = true
        let me = CloudAccount.shared.session?.deviceId
        for s in model.spaces where s.sync == nil && state.base["spaces/\(s.id)"]?.data != nil {
            let sync = SpaceSync(enabled: true, ownerDeviceId: me, enabledAt: Date().timeIntervalSince1970 * 1000, origin: "local")
            syncOverride[s.id] = true
            model.updateSpace(s.id, ["sync": sync.dict])
            queueShare(s.id, ShareOp(mode: "enable"))
        }
        save()
    }

    private func queueShare(_ spaceId: String, _ op: ShareOp) {
        var ops = state.shareOps ?? [:]
        ops[spaceId] = op
        state.shareOps = ops
        save()
    }

    /// How turning a Space's sync off treats the copies already on other devices.
    enum StopMode { case keepCopies, removeEverywhere, detachHere }

    /// Undo a Space's opt-out (this computer becomes its owner) — clearing the Space editor's "Don't sync this Space".
    func enableSync(_ spaceId: String, accountAccess: Bool? = nil) {
        guard let model else { return }
        var sync = SpaceSync(enabled: true, ownerDeviceId: CloudAccount.shared.session?.deviceId,
                             enabledAt: Date().timeIntervalSince1970 * 1000, origin: "local")
        sync.accountAccess = accountAccess ?? model.spaces.first(where: { $0.id == spaceId })?.sync?.accountAccess
        objectWillChange.send()
        syncOverride[spaceId] = true
        model.updateSpace(spaceId, ["sync": sync.dict])
        queueShare(spaceId, ShareOp(mode: "enable"))
        scheduleScan()
        syncSoon()
    }

    /// Opt a Space out of sync. `keepCopies`: other devices keep an independent copy, granted access isn't revoked.
    /// `removeEverywhere`: access to its environment is revoked now and the copies are deleted (as each device next
    /// connects). `detachHere`: a copy of another device's Space stops syncing on this computer and stays as it is.
    /// Never touches the Space's files, repository or running processes.
    func stopSync(_ spaceId: String, mode: StopMode) {
        guard let model, let space = model.spaces.first(where: { $0.id == spaceId }) else { return }
        let keys = baseKeys(of: spaceId)
        switch mode {
        case .removeEverywhere:
            // Tombstones for everything the Space had in sync, so every device closes its copy (older clients too).
            for k in keys where state.base[k]?.data != nil {
                let tomb = Rec(data: nil, hlc: tick())
                state.base[k] = tomb; state.outbox[k] = tomb
            }
            queueShare(spaceId, ShareOp(mode: "remove"))
            Task { await revokeOnServer(spaceId, spaceName: space.name) }
        case .keepCopies:
            for k in keys { state.base[k] = nil; state.outbox[k] = nil }
            queueShare(spaceId, ShareOp(mode: "keep", keys: keys))
        case .detachHere:
            for k in keys { state.base[k] = nil; state.outbox[k] = nil }
        }
        var sync = space.sync ?? SpaceSync(enabled: false)
        sync.enabled = false
        sync.detachedAt = Date().timeIntervalSince1970 * 1000
        objectWillChange.send()
        syncOverride[spaceId] = false
        model.updateSpace(spaceId, ["sync": sync.dict])
        save()
        syncSoon()
    }

    /// Push queued share changes, then read the account's shares: follow what owners did to the copies here, delete
    /// what was removed, and issue environment access for the Spaces this computer owns.
    private func syncShares() async throws {
        guard let model else { return }
        let me = CloudAccount.shared.session?.deviceId
        for (spaceId, op) in state.shareOps ?? [:] {
            do {
                switch op.mode {
                case "enable":
                    // Which server runs the Space travels inside its encrypted record, not in the share.
                    if let info = await serverInfo(forSpace: spaceId), serverIds[spaceId]?.id != info.id { serverIds[spaceId] = info; again = true }
                    _ = try await CloudClient.shared.json("PUT", "/v1/shares/\(spaceId)", body: [:], auth: true)
                case "keep":
                    _ = try await CloudClient.shared.json("DELETE", "/v1/shares/\(spaceId)", body: ["mode": "keep"], auth: true)
                    let keys = (op.keys ?? []).map { k -> [String: Any] in let (c, i) = Self.split(k); return ["collection": c, "id": i] }
                    for chunk in stride(from: 0, to: keys.count, by: 500) {
                        _ = try await CloudClient.shared.json("POST", "/v1/sync/forget",
                                                              body: ["keys": Array(keys[chunk..<min(chunk + 500, keys.count)])], auth: true)
                    }
                default:
                    _ = try await CloudClient.shared.json("DELETE", "/v1/shares/\(spaceId)", body: ["mode": "remove"], auth: true)
                }
                state.shareOps?[spaceId] = nil
            } catch let e as CloudError where e.code == "share_owned" {
                // Another device registered this Space first (both had it before per-Space sync): it's a copy here.
                state.shareOps?[spaceId] = nil
                // A Space with no folder stays this Mac's own all the same (no device owns it; the share is bookkeeping).
                if let s = model.spaces.first(where: { $0.id == spaceId }), state.locations?[spaceId] == nil, !hasNoFolder(s) {
                    var sync = s.sync ?? SpaceSync(enabled: true)
                    sync.origin = "remote"; sync.ownerDeviceId = state.shares?[spaceId]?.ownerDeviceId ?? sync.ownerDeviceId
                    model.updateSpace(spaceId, ["sync": sync.dict])
                }
            } catch let e as CloudError where e.code == "offline" || e.status >= 500 || e.status == 0 {
                throw e
            } catch let e as CloudError where e.status == 404 {
                state.shareOps?[spaceId] = nil       // nothing to stop on the server
            } catch let e as CloudError where (400..<500).contains(e.status) && e.status != 401 && e.status != 429 {
                Log.warn("cloud share \(op.mode) for \(spaceId)", e)   // refused for good: never retried forever
                state.shareOps?[spaceId] = nil
            }
            save()
        }

        let r = try await CloudClient.shared.json("GET", "/v1/shares", auth: true)
        var shares: [String: Share] = [:]
        for sh in r["shares"] as? [[String: Any]] ?? [] {
            guard let sid = sh["spaceId"] as? String, let owner = sh["ownerDeviceId"] as? String, let st = sh["state"] as? String else { continue }
            shares[sid] = Share(ownerDeviceId: owner, environmentId: sh["environmentId"] as? String, state: st)
        }
        state.shares = shares
        save()

        await learnServerIds()
        if localServerId == nil { _ = await serverInfo(forSpace: "") }   // for the device directory and "This Mac" locations

        for s in model.spaces where s.isSynced && s.sync?.isOwnedHere != false && serverIds[s.id] == nil {
            if s.isOnRemoteServer, !connectingForId.contains(s.id) {
                // A remote Space always carries its server link: it's known once this Mac has connected there. Connect in
                // the background (once per run); the connection's status change (`remoteConnectionsChanged`) writes it.
                connectingForId.insert(s.id)
                _ = try? await MelonClient().callRaw("remote.connectSpace", params: ["spaceId": s.id], timeout: 60)
            }
        }

        for s in model.spaces where s.isSynced {
            let share = shares[s.id]
            if s.sync?.isOwnedHere == false || (share != nil && share!.ownerDeviceId != me) {
                // A copy: follow its owner. Stopped with "keep" → an independent Space here; "remove" → gone.
                if share?.state == "detached" { stopSync(s.id, mode: .detachHere) }
                else if share?.state == "removed" { removeCopy(s.id) }
                // A chosen location names the Space's owner itself; the share stays with the device that registered it
                // (Melon Cloud can't hand a share over), which is bookkeeping only.
                // A Space with no folder has no owner device whatever the share says.
                else if let share, s.sync?.ownerDeviceId != share.ownerDeviceId, state.locations?[s.id] == nil, !hasNoFolder(s) {
                    var sync = s.sync ?? SpaceSync(enabled: true)
                    sync.ownerDeviceId = share.ownerDeviceId; sync.origin = "remote"
                    model.updateSpace(s.id, ["sync": sync.dict])
                }
            } else if share == nil || share?.state != "active", state.shareOps?[s.id] == nil {
                queueShare(s.id, ShareOp(mode: "enable"))      // synced and owned here but not registered (or re-enabled)
            }
        }

        // Shares this computer owns whose Space stopped syncing some other way (deleted, or switched off outside the
        // editor): a deleted Space is removed everywhere with its access revoked; an unsynced one keeps its copies.
        if model.connected, !model.spaces.isEmpty {
            for (sid, sh) in shares where sh.ownerDeviceId == me && sh.state == "active" && state.shareOps?[sid] == nil && !isSynced(sid) {
                if model.spaces.contains(where: { $0.id == sid }) {
                    queueShare(sid, ShareOp(mode: "keep", keys: []))
                } else {
                    queueShare(sid, ShareOp(mode: "remove"))
                    await revokeOnServer(sid, spaceName: nil)
                }
            }
        }
        if !(state.shareOps ?? [:]).isEmpty { again = true }    // run what was just queued in the next round, right away

        for p in r["purges"] as? [[String: Any]] ?? [] {
            guard let sid = p["spaceId"] as? String else { continue }
            removeCopy(sid)
            _ = try? await CloudClient.shared.json("POST", "/v1/purges/\(sid)/ack", body: [:], auth: true)
        }

        await updateCloudSession()
        await ensureDeviceKey()
        await promptGrants(r["pending"] as? [[String: Any]] ?? [], shares: shares, me: me)
    }

    /// Delete this device's copy of a Space its owner removed everywhere: its tabs close, the Space goes. Files,
    /// repositories and processes are never touched (they belong to the owner's computer).
    private func removeCopy(_ spaceId: String) {
        guard let model, let browser, let s = model.spaces.first(where: { $0.id == spaceId }), let copy = s.sync,
              !copy.isOwnedHere || stopsAsCopy(s) else { return }
        for k in baseKeys(of: spaceId) { state.base[k] = nil; state.outbox[k] = nil }
        syncOverride[spaceId] = false
        if model.spaces.count > 1 {
            browser.releaseSpace(spaceId)
            model.deleteSpace(spaceId)
        } else {
            var sync = copy; sync.enabled = false; sync.detachedAt = Date().timeIntervalSince1970 * 1000
            model.updateSpace(spaceId, ["sync": sync.dict])
        }
        save()
    }

    // MARK: Space access grants (docs/REMOTE-PROTOCOL.md §8)

    /// Grant requests with an open prompt, and those the person closed without answering (not asked again this run).
    private var prompting: Set<String> = []
    private var deferredGrants: Set<String> = []

    /// Another device of this account asked to open a Space this computer owns. Nothing is granted without the person:
    /// each request shows an approval prompt naming the device, its platform and the Space. Approving authorizes that
    /// device's key on the server running the Space and uploads a grant sealed to it; declining revokes the request.
    private func promptGrants(_ pending: [[String: Any]], shares: [String: Share], me: String?) async {
        let open = Set(pending.compactMap { $0["id"] as? String ?? $0["_id"] as? String })
        // Answered on another device, withdrawn, or no longer owned here: close its prompt.
        for gid in prompting where !open.contains(gid) { prompting.remove(gid); ApprovalPanels.dismiss(id: "grant:\(gid)") }
        let fresh = pending.filter { g in
            guard let gid = g["id"] as? String ?? g["_id"] as? String, let sid = g["spaceId"] as? String else { return false }
            return !prompting.contains(gid) && !deferredGrants.contains(gid)
                && shares[sid]?.state == "active" && shares[sid]?.ownerDeviceId == me && isSynced(sid)
                // A Space whose location moved to another device is no longer this Mac's to grant: the phone reaches it on
                // its host through account access.
                && model?.spaces.first(where: { $0.id == sid })?.sync?.isOwnedHere != false
                // No folder: nothing to let anyone into (no server runs it; each device runs its own tools).
                && model?.spaces.first(where: { $0.id == sid }).map { !hasNoFolder($0) } == true
        }
        guard !fresh.isEmpty else { return }
        // The requesting devices' keys: registered with the account (`PUT /v1/account/device-key`).
        guard let account = try? await CloudClient.shared.json("GET", "/v1/account", auth: true) else { return }
        let devices = account["devices"] as? [[String: Any]] ?? []
        for g in fresh {
            guard let gid = g["id"] as? String ?? g["_id"] as? String, let sid = g["spaceId"] as? String,
                  let did = g["deviceId"] as? String else { continue }
            let dev = devices.first { ($0["id"] as? String) == did }
            // Once the account has a vault, only a device that proved it holds the sync key is offered for approval:
            // its name and platform come from the profile sealed with that key.
            let proof = dev.map { CloudVault.shared.grantProfile(of: $0) }
            if proof?.allowed != true, CloudVault.shared.keyring != nil || CloudVault.shared.heldVault {
                NSLog("%@", "[Melon] grant \(gid): the requesting device hasn't shown it holds the sync key; not offered")
                continue
            }
            let profile = proof?.profile
            guard let edPub = dev?["publicKey"] as? String ?? g["devicePublicKey"] as? String,
                  let encPub = dev?["encPublicKey"] as? String else {
                NSLog("%@", "[Melon] grant \(gid): the requesting device has no encryption key registered yet")
                continue
            }
            let req = SpaceGrantRequest(grantId: gid, spaceId: sid,
                                        spaceName: model?.spaces.first(where: { $0.id == sid })?.name ?? L10n.t("a Space"),
                                        deviceName: profile?.name ?? g["deviceName"] as? String ?? "Melon device",
                                        platform: profile.flatMap { $0.platform.isEmpty ? nil : $0.platform })
            var request: [String: Any] = ["edPub": edPub, "encPub": encPub, "name": req.deviceName]
            if let p = req.platform { request["platform"] = p }
            prompting.insert(gid)
            let panelId = "grant:\(gid)"
            let view = SpaceGrantApprovalView(
                request: req,
                approve: { [weak self] in
                    let data = try await MelonClient().callRaw("remote.issueGrant", params: ["spaceId": sid, "request": request], timeout: 90)
                    guard let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let sealed = res["sealed"] as? String else {
                        throw RPCError.badResponse("remote.issueGrant: no sealed grant")
                    }
                    _ = try await CloudClient.shared.json("POST", "/v1/grants/\(gid)/issue", body: ["sealed": sealed], auth: true)
                    self?.prompting.remove(gid)
                    ApprovalPanels.dismiss(id: panelId)
                    self?.syncSoon()
                    RemoteAccessPrep.offer(.deviceApproved)
                },
                decline: { [weak self] in
                    _ = try await CloudClient.shared.json("POST", "/v1/grants/\(gid)/revoke", body: [:], auth: true)
                    self?.prompting.remove(gid)
                    ApprovalPanels.dismiss(id: panelId)
                    self?.syncSoon()
                },
                close: { ApprovalPanels.dismiss(id: panelId, byUser: true) })
            ApprovalPanels.show(id: panelId, view) { [weak self] in
                self?.prompting.remove(gid)
                self?.deferredGrants.insert(gid)
            }
        }
    }

    /// Revoke a Space's granted devices ON THE SERVER that runs it (the cloud's records are bookkeeping only). A server
    /// that can't be reached now gets the revocation when it next can; the person is told.
    private func revokeOnServer(_ spaceId: String, spaceName: String?) async {
        let client = MelonClient()
        do {
            let data = try await client.callRaw("remote.revokeGrant", params: ["spaceId": spaceId], timeout: 60)
            if let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any], res["pending"] as? Bool == true {
                Notifier.post(title: L10n.t("Access will be revoked when the server is back"),
                              body: L10n.t("The server running {map} is offline. Melon revokes the other devices' access as soon as it can reach it.", ["map": spaceName.map { "“\($0)”" } ?? L10n.t("this Space")]))
            }
        } catch RPCError.server(code: "not_found", _) {
            // A Space already deleted here: its grants were on this Mac's own server.
            _ = try? await client.callRaw("remote.revokeSpaceAccess", params: ["spaceId": spaceId])
        } catch {
            Log.warn("revoke access to \(spaceId)", error)
        }
    }

    /// The server of every synced Space this Mac runs itself, or reached with its own SSH login (a copy on an SSH host).
    private func learnServerIds() async {
        guard let model else { return }
        var changed = false
        for s in model.spaces where s.isSynced && serverIds[s.id] == nil {
            guard s.sync?.isOwnedHere != false || s.folder?.ssh != nil, !hasNoFolder(s) else { continue }
            if let info = await serverInfo(forSpace: s.id) { serverIds[s.id] = info; changed = true }
        }
        if changed { scheduleScan() }
    }

    private var reportedConflicts: Set<String> = []

    /// A remote Space connected: its record gets its server link now rather than on a later round.
    func remoteConnectionsChanged(_ conns: [String: RemoteConn]) {
        guard active, let model else { return }
        if conns.values.contains(where: { c in c.state == .connected && serverIds[c.spaceId] == nil && model.spaces.contains { $0.id == c.spaceId && $0.isSynced } }) {
            Task { await learnServerIds() }
        }
    }

    /// The server id (`ms2_…`) a share records: the remote server's for a Space running on one, else this Mac's.
    private func serverId(forSpace spaceId: String) async -> String? { await serverInfo(forSpace: spaceId)?.id }

    /// The server (id and name) a Space runs on as this Mac knows it: a remote server it connected to, else this Mac's.
    private func serverInfo(forSpace spaceId: String) async -> (id: String, name: String?)? {
        let client = MelonClient()
        if let f = model?.spaces.first(where: { $0.id == spaceId })?.folder, f.environmentId != nil || f.ssh != nil {
            guard let data = try? await client.callRaw("remote.environments"),
                  let envs = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
            let env = envs.first { e in
                if let id = f.environmentId { return e["environmentId"] as? String == id }
                return e["sshHost"] as? String == f.ssh
            }
            // Only a real server id: an environment that never connected has a provisional id, which another device
            // couldn't use (it would show the Space as local).
            let id = env?["serverId"] as? String ?? env?["environmentId"] as? String
            guard let id, id.hasPrefix("ms2_") else { return nil }
            return (id, env?["name"] as? String)
        }
        if let localServerId { return (localServerId, nil) }
        guard let data = try? await client.callRaw("remote.info"),
              let d = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = d["serverId"] as? String ?? d["environmentId"] as? String else { return nil }
        localServerId = id
        return (id, nil)
    }
    private var localServerId: String?
    /// Remote Spaces this run already connected to learn their server's id.
    private var connectingForId: Set<String> = []
    /// The server each synced Space runs on, as this Mac reached it (for its record's link): id and name.
    private var serverIds: [String: (id: String, name: String?)] = [:]

    // MARK: Core ↔ Melon Cloud session

    /// Hand the Core this app's Melon Cloud session (official builds): it discovers the account's servers through the
    /// cloud and, while a synced Space runs on this Mac, registers this Mac's server and publishes its signed address.
    /// Signed out or sync off: the Core stops both. Re-sent when the token refreshes, the Core restarts, or which Spaces
    /// sync changes (the Core keeps it in memory only).
    func updateCloudSession() async {
        guard CloudConfig.enabled, let model, model.connected else { return }
        let client = MelonClient()
        guard active, let base = CloudConfig.baseURL, let token = try? await CloudAccount.shared.accessToken(forceRefresh: false) else {
            if handedSession != "signedOut", (try? await client.callRaw("remote.cloudSession", params: ["signedOut": true], timeout: 30)) != nil {
                handedSession = "signedOut"
            }
            return
        }
        let publishLocal = model.spaces.contains { s in
            s.isSynced && s.sync?.isOwnedHere != false && s.folder?.environmentId == nil && s.folder?.ssh == nil && !hasNoFolder(s)
        }
        let dk = keyring?.discoveryKey
        let access = await accountAccessKeys()
        let accessStamp = access.map { a in "\(a.epoch):" + (a.keys.keys.sorted().joined(separator: ",")) } ?? "-"
        // Notes sync (docs/NOTES.md §4): the notes key of every epoch (never the keyring) and the Spaces synced here.
        let notesKeys = keyring?.notesKeys
        let notesSpaces = model.spaces.filter(\.isSynced).map(\.id).sorted()
        let notesStamp = (notesKeys.map { k in k.keys.sorted().map { "\($0):\(k[$0]!)" }.joined(separator: ",") } ?? "-")
            + "/" + notesSpaces.joined(separator: ",")
        let stamp = "\(publishLocal)|\(token)|\(dk.map { B64U.encode(Data(SHA256.hash(data: Data($0.utf8)))) } ?? "-")|\(accessStamp)|"
            + B64U.encode(Data(SHA256.hash(data: Data(notesStamp.utf8))))
        if stamp == handedSession { return }
        var p: [String: Any] = ["url": base.absoluteString, "accessToken": token, "version": CloudConfig.appVersion, "publishLocal": publishLocal]
        if let k = CloudConfig.buildKey { p["buildKey"] = k }
        // The account's discovery key, so this Mac's server seals the addresses it publishes and others' open (§6).
        if let dk { p["discoveryKey"] = dk }
        // Account access: one derived key per server (never the keyring), at the keyring's current epoch.
        if let access { p["accountAccess"] = ["epoch": access.epoch, "keys": access.keys] }
        if let notesKeys, !notesKeys.isEmpty { p["notesKeys"] = notesKeys }
        p["notesSpaces"] = notesSpaces
        if let device = CloudAccount.shared.session?.deviceId { p["deviceId"] = device }
        do {
            _ = try await client.callRaw("remote.cloudSession", params: p, timeout: 60)
            handedSession = stamp
        } catch {
            Log.warn("remote.cloudSession", error)
        }
    }
    private var handedSession: String?

    /// The account access key seeds (docs/ACCOUNT-ACCESS.md §2) of every server a synced Space here runs on, plus this
    /// Mac's own: what the Core needs to prove itself to them and, where it holds credentials, to set their access key.
    private func accountAccessKeys() async -> (epoch: Int, keys: [String: String])? {
        guard let keyring, let model else { return nil }
        var ids = Set<String>()
        if let own = await serverId(forSpace: "") { ids.insert(own) }
        for s in model.spaces where s.isSynced && !hasNoFolder(s) {
            if let e = serverIds[s.id]?.id { ids.insert(e) }
            if let e = s.folder?.environmentId, e.hasPrefix("ms2_") { ids.insert(e) }
            if let e = Self.object(state.base["spaces/\(s.id)"]?.data)?["environmentId"] as? String, e.hasPrefix("ms2_") { ids.insert(e) }
            if let e = state.locations?[s.id]?.serverId { ids.insert(e) }
        }
        var keys: [String: String] = [:]
        for id in ids where id.hasPrefix("ms2_") {
            if let k = Vault.accountAccessKey(keyring, serverId: id) { keys[id] = B64U.encode(k.rawRepresentation) }
        }
        return keys.isEmpty ? nil : (keyring.epoch, keys)
    }

    /// Register this device's keys with the account so the owner of a synced Space can seal a grant to it
    /// (`PUT /v1/account/device-key {publicKey, encPublicKey, clientId}`, from the Core's `remote.deviceIdentity`).
    func ensureDeviceKey() async {
        guard let account = state.accountId, let deviceId = CloudAccount.shared.session?.deviceId,
              let data = try? await MelonClient().callRaw("remote.deviceIdentity"),
              let me = try? JSONDecoder().decode(DeviceIdentityInfo.self, from: data) else { return }
        let stamp = "\(account)|\(me.publicKey)|\(me.encPublicKey)|signed"
        if state.deviceKeyStamp == stamp { return }
        do {
            // Public keys only: no `clientId` (Melon Cloud doesn't need it; Melon Servers learn it from this device itself).
            var body = ["publicKey": me.publicKey, "encPublicKey": me.encPublicKey]
            // The signature binds the encryption key to this device (the Core holds the identity key).
            let signed = try? await MelonClient().callRaw("vault.signDeviceKey", params: ["accountId": account, "deviceId": deviceId])
            body["encSig"] = signed.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["encSig"] as? String
            _ = try await CloudClient.shared.json("PUT", "/v1/account/device-key", body: body, auth: true)
            guard body["encSig"] != nil else { return }   // tried again when a signature can be had
            save()
        } catch {
            Log.warn("register device key", error)
        }
    }

    // MARK: Live updates

    private func startLive() {
        guard live == nil, active else { return }
        Task {
            guard let task = try? await CloudClient.shared.webSocket("/v1/sync/live") else { retryLive(); return }
            live = task
            task.resume()
            receive(task)
        }
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.live === task else { return }
                switch result {
                case .success(let msg):
                    self.liveBackoff = 2
                    if case .string(let s) = msg {
                        // vault-* frames go to the vault; shares-changed, grant-request, grant, and `endpoint` (a server's
                        // signed address changed: the Core rediscovers it on its own) all just nudge a sync round.
                        if CloudVault.shared.handleFrame(s) {}
                        else if s.contains("\"changed\"") || s.contains("grant") || s.contains("\"endpoint\"") { self.syncSoon() }
                    }
                    self.receive(task)
                case .failure:
                    self.live = nil
                    self.retryLive()
                }
            }
        }
    }

    private func retryLive() {
        let delay = liveBackoff
        liveBackoff = min(liveBackoff * 2, 120)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay + Double.random(in: 0...1)) { [weak self] in self?.startLive() }
    }

    private func stopLive() { live?.cancel(with: .goingAway, reason: nil); live = nil }

    // MARK: Clock + JSON

    /// Next hybrid-logical-clock stamp: `<15-digit ms>-<4 hex counter>-<deviceId>`, string-comparable.
    private func tick() -> String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        // A clock left far ahead (by a bad record, or a wrong date once) would make every write of ours be refused.
        if now > state.clockMs || state.clockMs > now + Self.maxAheadMs { state.clockMs = now; state.clockCounter = 0 }
        else { state.clockCounter += 1 }
        let dev = CloudAccount.shared.session?.deviceId ?? "local"
        return String(format: "%015lld-%04x-", state.clockMs, state.clockCounter) + dev
    }

    /// Keep our clock ahead of anything we've seen, so our next write sorts after it.
    private func observe(_ hlc: String) {
        let parts = hlc.split(separator: "-", maxSplits: 2)
        guard parts.count >= 2, let ms = Int64(parts[0]), let c = Int(parts[1], radix: 16),
              ms <= Int64(Date().timeIntervalSince1970 * 1000) + Self.maxAheadMs else { return }
        if ms > state.clockMs { state.clockMs = ms; state.clockCounter = c }
        else if ms == state.clockMs { state.clockCounter = max(state.clockCounter, c) }
    }

    /// A split record's tree back as a saved layout (nil when it isn't one).
    static func savedTree(_ d: [String: Any]) -> PaneNode.Saved? {
        let kids = (d["children"] as? [[String: Any]])?.compactMap(savedTree)
        guard d["tab"] is String || !(kids ?? []).isEmpty else { return nil }
        return PaneNode.Saved(tab: d["tab"] as? String, vertical: d["vertical"] as? Bool, children: kids, fractions: d["fractions"] as? [Double])
    }
    /// How many tabs a split record's tree lays out.
    static func treeLeaves(_ d: [String: Any]) -> Int {
        d["tab"] is String ? 1 : ((d["children"] as? [[String: Any]]) ?? []).reduce(0) { $0 + treeLeaves($1) }
    }

    static func treeTabs(_ d: [String: Any]) -> [String] {
        if let t = d["tab"] as? String { return [t] }
        return ((d["children"] as? [[String: Any]]) ?? []).flatMap(treeTabs)
    }

    static func treeDict(_ t: PaneNode.Saved) -> [String: Any] {
        var d: [String: Any] = [:]
        if let tab = t.tab { d["tab"] = tab }
        if let v = t.vertical { d["vertical"] = v }
        if let c = t.children { d["children"] = c.map(treeDict) }
        if let f = t.fractions { d["fractions"] = f }
        return d
    }

    nonisolated static func canonical(_ d: [String: Any]) -> String {
        SafeJSON.data(d, options: [.sortedKeys]).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }
    nonisolated static func object(_ s: String?) -> [String: Any]? {
        s.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    }
    nonisolated static func split(_ key: String) -> (String, String) {
        let i = key.firstIndex(of: "/")!
        return (String(key[..<i]), String(key[key.index(after: i)...]))
    }
}
