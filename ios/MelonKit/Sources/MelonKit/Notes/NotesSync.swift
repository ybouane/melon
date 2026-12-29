import Foundation
import MelonVault

/// The phone's notes sync (docs/NOTES.md §7.1): its own pull cursor over the opt-in `notes`/`noteops` collections
/// (`include=notes,noteops`, other collections ignored), records sealed with the notes key `NK[e]` (pushes under the
/// current epoch, pulls opened with the key of each record's epoch), and its own HLC with this device's id. Pulls on
/// the live `changed` signal (SyncService forwards it), on foreground, every 60 s while the notes UI is on screen, and
/// pushes ~250 ms after a local change. Signed out or without the account key, notes work locally and queue.
@MainActor
final class NotesSync: NotesImpl {
    let api: CloudAPI
    let store: NotesStore
    /// The account keyring (nil: not on this phone yet).
    var keyring: @MainActor () -> Keyring?
    /// Debounce before pushing a local change.
    var pushDelay: Duration = .milliseconds(250)
    private var active = false
    private var running = false
    private var again = false
    private var pushSoon: Task<Void, Never>?
    private var pollTask: Task<Void, Never>?
    private var visible = 0
    /// The keyring epochs the last successful round ran with (a new key means: sync now).
    private var syncedWith: Set<String>?

    init(api: CloudAPI, store: NotesStore, keyring: @escaping @MainActor () -> Keyring?) {
        self.api = api
        self.store = store
        self.keyring = keyring
        store.impl = self
        store.onLocalChange = { [weak self] in self?.localChange() }
    }

    // MARK: Lifecycle

    /// Sign-in or sign-out happened.
    func accountChanged() async {
        guard let t = await api.tokens else {
            active = false
            pollTask?.cancel(); pollTask = nil
            store.wipe(accountId: nil)
            store.status = .off
            return
        }
        store.deviceId = t.deviceId
        if store.state.accountId != t.accountId {
            // Another account: nothing of the previous one stays (a fresh install has nothing to lose).
            if store.state.accountId != nil { store.wipe(accountId: t.accountId) } else { store.state.accountId = t.accountId; store.save() }
        }
        active = true
        await syncNow()
    }

    /// The vault was reset (every synced record is gone): start over.
    func vaultWasReset() {
        store.wipe(accountId: store.state.accountId)
        syncedWith = nil
        syncSoon()
    }

    /// Melon Cloud said something changed (live `changed`).
    func cloudChanged() { syncSoon() }

    /// After a main sync round: catch up once the account key arrived (or changed), otherwise nothing.
    func keyringMayHaveChanged() {
        guard active, let k = keyring() else { return }
        if syncedWith != Set(k.keys.keys) { syncSoon() }
    }

    func setVisible(_ on: Bool) {
        visible = max(0, visible + (on ? 1 : -1))
        if visible > 0, pollTask == nil {
            pollTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                    guard !Task.isCancelled else { return }
                    await self?.syncNow()
                }
            }
        } else if visible == 0 {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    private func localChange() {
        pushSoon?.cancel()
        pushSoon = Task { [weak self, pushDelay] in
            try? await Task.sleep(for: pushDelay)
            guard !Task.isCancelled else { return }
            await self?.syncNow()
        }
    }

    func syncSoon() { Task { await syncNow() } }

    // MARK: Round

    func syncNow() async {
        guard active else { return }
        if running { again = true; return }
        running = true
        defer {
            running = false
            if again { again = false; syncSoon() }
        }
        guard let k = keyring() else { store.status = .locked; return }
        guard let current = k.notesKeyData(epoch: k.epoch) else { store.status = .locked; return }
        let keys = Self.notesKeys(k)
        store.status = .syncing
        do {
            try await push(key: current, epoch: k.epoch, keys: keys)
            try await pull(keys: keys)
            if !store.pushable(limit: 1).isEmpty { try await push(key: current, epoch: k.epoch, keys: keys) }
            syncedWith = Set(k.keys.keys)
            store.status = .upToDate(at: Date())
        } catch let e as CloudError where e.code == "offline" {
            store.status = .offline
        } catch let e as CloudError where e.code == "signed_out" {
            store.status = .off
        } catch {
            store.status = .failed(error.localizedDescription)
        }
    }

    /// `NK[e]` for every epoch the keyring holds.
    static func notesKeys(_ k: Keyring) -> [Int: Data] {
        var out: [Int: Data] = [:]
        for e in k.keys.keys.compactMap(Int.init) { if let nk = k.notesKeyData(epoch: e) { out[e] = nk } }
        return out
    }

    /// Pushes the queue (Spaces this phone syncs only), ≤ 500 ops per call, sealed under the current epoch. A refused
    /// write takes the cloud's `current`.
    private func push(key: Data, epoch: Int, keys: [Int: Data]) async throws {
        while true {
            let batch = store.pushable(limit: 500)
            if batch.isEmpty { return }
            // About 1.5 MB a request (one record always goes).
            var ops: [JSON] = []
            var bytes = 0
            for item in batch {
                let (col, id) = SyncMapper.split(item.key)
                let data: JSON = try item.rec.data.map {
                    JSON(try Vault.sealNotesRecord(key: key, epoch: epoch, collection: col, id: id, data: $0.vaultValue).jsonValue)
                } ?? .null
                let op: JSON = ["collection": .string(col), "id": .string(id), "hlc": .string(item.rec.hlc), "data": data]
                bytes += op.vaultValue.canonicalData.count
                if !ops.isEmpty, bytes > 1_500_000 { break }
                ops.append(op)
            }
            let r = try await api.request("POST", "/v1/sync/push", body: ["ops": .array(ops)])
            var incoming: [JSON] = []
            var acknowledged = 0
            var refused = false
            let sent = Dictionary(batch.map { ($0.key, $0.rec) }, uniquingKeysWith: { a, _ in a })
            for res in r["results"]?.array ?? [] {
                guard let col = res["collection"]?.string, let id = res["id"]?.string, let rec = sent["\(col)/\(id)"] else { continue }
                let accepted = res["accepted"]?.bool != false
                if !accepted, let error = res["error"]?.string, error == "clock_skew" || error == "quota_exceeded" {
                    store.restamp(key: "\(col)/\(id)", sent: rec)   // refused for now: stays queued
                    refused = true
                    continue
                }
                store.acknowledge(key: "\(col)/\(id)", sent: rec, accepted: accepted)
                acknowledged += 1
                if !accepted, let cur = res["current"] { incoming.append(cur) }    // a later write won
            }
            if !incoming.isEmpty { store.apply(incoming, keys: keys) }
            store.save()
            if refused { throw CloudError(status: 200, code: "refused", message: L("Some notes aren't synced: check this iPhone's date and time, and your Melon Cloud storage.")) }
            if acknowledged == 0 { return }     // nothing acknowledged: don't spin
        }
    }

    private func pull(keys: [Int: Data]) async throws {
        var full = false
        var seen: Set<String> = []
        while true {
            let r = try await api.request("GET", "/v1/sync/pull?cursor=\(store.state.cursor)&limit=1000&include=notes,noteops")
            if r["reset"]?.bool == true {
                guard store.state.cursor != 0 || !full else { break }
                store.state.cursor = 0
                full = true
                seen = []
                continue
            }
            seen.formUnion(store.apply(r["records"]?.array ?? [], keys: keys))
            store.state.cursor = r["cursor"]?.int ?? store.state.cursor
            if r["more"]?.bool != true { break }
        }
        if full { store.keepOnly(seen) }
        store.save()
    }
}
