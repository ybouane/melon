import AppKit
import Combine
import Network

/// Arc-style sync of Spaces, folders and tabs across the user's devices.
///
/// Every Space, folder and web tab is one record (`spaces/<id>`, `folders/<id>`, `tabs/<id>`). Local changes are found by
/// diffing the live browser against the last state both sides agreed on (`base`), stamped with a hybrid logical clock and
/// queued in an outbox that is kept on disk, so edits made offline (or before a crash) are pushed when the network is
/// back. The server keeps whichever write has the later clock; other devices hear about it over a WebSocket and pull it.
/// Closing a tab writes a tombstone, so it closes everywhere. Tabs from other devices arrive hibernated and only load
/// when opened. The session file the browser already keeps means everything reopens offline.
@MainActor
final class CloudSync: ObservableObject {
    static let shared = CloudSync()

    enum Status: Equatable { case off, syncing, synced(Date), offline, failed(String) }
    @Published private(set) var status: Status = .off
    @Published var enabled: Bool = UserDefaults.standard.object(forKey: "melon.cloud.syncEnabled") as? Bool ?? true {
        didSet { UserDefaults.standard.set(enabled, forKey: "melon.cloud.syncEnabled"); accountChanged() }
    }

    private weak var model: AppModel?
    private weak var browser: BrowserModel?
    private var state = SyncState()
    private var bag: Set<AnyCancellable> = []
    private var scanWork: DispatchWorkItem?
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
    }
    private var server: Set<String> { Set(state.collections ?? []) }

    private func load() {
        if let d = try? Data(contentsOf: stateFile), let s = try? JSONDecoder().decode(SyncState.self, from: d) { state = s }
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
        Publishers.Merge3(browser.$tabs.map { _ in () }, browser.$folders.map { _ in () }, model.$spaces.map { _ in () })
            .sink { [weak self] _ in self?.scheduleScan() }
            .store(in: &bag)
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
            if session == nil, state.accountId != nil { state = SyncState(); save() }   // signed out: forget the account's sync state
            status = .off
            return
        }
        if state.accountId != session.accountId {
            state = SyncState(); state.accountId = session.accountId; save()           // a different account starts fresh
        }
        if poll == nil {
            poll = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in Task { @MainActor in self?.syncSoon() } }
        }
        startLive()
        syncSoon()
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
            scan()
            try await push()
            try await pull()
            if !state.outbox.isEmpty { try await push() }
            status = .synced(Date())
        } catch let e as CloudError where e.code == "offline" {
            status = .offline
        } catch {
            status = .failed(error.localizedDescription)
        }
    }

    private func push() async throws {
        while !state.outbox.isEmpty {
            let batch = Array(state.outbox.prefix(500))
            let ops: [[String: Any]] = batch.map { key, rec in
                let (col, id) = Self.split(key)
                return ["collection": col, "id": id, "hlc": rec.hlc, "data": Self.object(rec.data) ?? NSNull()]
            }
            let r = try await CloudClient.shared.json("POST", "/v1/sync/push", body: ["ops": ops], auth: true)
            var incoming: [[String: Any]] = []
            for res in r["results"] as? [[String: Any]] ?? [] {
                guard let col = res["collection"] as? String, let id = res["id"] as? String else { continue }
                let key = "\(col)/\(id)"
                let sent = batch.first { $0.key == key }?.value
                if state.outbox[key] == sent { state.outbox[key] = nil }
                // Refused: someone wrote this record later than we did. Take theirs.
                if res["accepted"] as? Bool == false, let cur = res["current"] as? [String: Any] { incoming.append(cur) }
            }
            if !incoming.isEmpty { apply(incoming) }
            save()
            if batch.allSatisfy({ state.outbox[$0.key] == $0.value }) { break }   // nothing acknowledged: don't spin
        }
    }

    private func pull() async throws {
        var full = false
        var seen: Set<String> = []
        while true {
            let r = try await CloudClient.shared.json("GET", "/v1/sync/pull?cursor=\(state.cursor)&limit=1000", auth: true)
            if r["reset"] as? Bool == true {
                // Our cursor is older than the server keeps tombstones for: read everything again and treat what's gone as deleted.
                state.cursor = 0; full = true; seen = []; continue
            }
            if let cols = r["collections"] as? [String] { state.collections = cols }
            let records = r["records"] as? [[String: Any]] ?? []
            for rec in records { if let c = rec["collection"] as? String, let i = rec["id"] as? String { seen.insert("\(c)/\(i)") } }
            apply(records)
            state.cursor = r["cursor"] as? Int ?? state.cursor
            save()
            if r["more"] as? Bool != true { break }
        }
        SyncExtras.shared.pulledOnce(server: server,
                                     havePasswordRecords: state.base.contains { $0.key.hasPrefix("passwords/") && $0.value.data != nil })
        if full {
            let gone = state.base.filter { $0.value.data != nil && !seen.contains($0.key) && state.outbox[$0.key] == nil }
            apply(gone.map { key, rec in
                let (c, i) = Self.split(key)
                return ["collection": c, "id": i, "data": NSNull(), "hlc": rec.hlc + "~"]
            })
            save()
        }
    }

    // MARK: Local changes → outbox

    private func scheduleScan() {
        guard active else { return }
        scanWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self else { return }
            if self.scan() { self.syncSoon() }
        }
        scanWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: w)
    }

    /// Diff the live browser against `base`; queue what changed. Returns whether anything was queued.
    @discardableResult
    private func scan() -> Bool {
        guard var snap = snapshot() else { return false }
        let extras = SyncExtras.shared.snapshot(server: server)
        snap.merge(extras.records) { a, _ in a }
        var changed = false
        for (key, data) in snap where state.base[key]?.data != data {
            let rec = Rec(data: data, hlc: tick())
            state.base[key] = rec; state.outbox[key] = rec; changed = true
        }
        for (key, rec) in state.base where rec.data != nil && snap[key] == nil {
            // History, extensions and passwords say for themselves which missing records really are gone.
            if SyncExtras.collections.contains(Self.split(key).0), !extras.covers(key) { continue }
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
        let spaceIds = Set(model.spaces.map(\.id))

        let spaceOrder = orders(model.spaces.map { "spaces/\($0.id)" })
        for s in model.spaces {
            var d: [String: Any] = ["name": s.name, "order": spaceOrder["spaces/\(s.id)"]!]
            if let v = s.icon { d["icon"] = v }
            if let v = s.accent { d["accent"] = v }
            if let v = s.accent2 { d["accent2"] = v }
            if let v = s.background { d["background"] = v }
            if let v = s.folder?.path { d["folderPath"] = v }
            if let v = s.folder?.ssh { d["ssh"] = v }
            out["spaces/\(s.id)"] = Self.canonical(d)
        }

        for sid in spaceIds {
            let fs = browser.folders.filter { $0.spaceId == sid }
            let ts = browser.tabs.filter { t in
                guard t.spaceId == sid, t.kind == .web, !t.incognito, let s = URL(string: t.url)?.scheme else { return false }
                return s == "https" || s == "http"
            }
            // One sequence for folders and tabs: the Pinned section as shown (they mix there), then everything else.
            let syncable = Set(ts.map(\.id))
            var keys: [String] = [], listed = Set<UUID>()
            let rank = PinnedOrder.rank(browser.pinnedOrder), pool = browser.tabs.filter { $0.spaceId == sid && !$0.pinned }
            func walk(_ parent: UUID?, _ depth: Int) {
                for item in browser.pinnedChildren(of: parent, space: sid, pool: pool, rank: rank) where !listed.contains(item.id) {
                    listed.insert(item.id)
                    switch item {
                    case .folder(let f): keys.append("folders/\(f.uuidString)"); if depth < 24 { walk(f, depth + 1) }
                    case .tab(let t): if syncable.contains(t) { keys.append("tabs/\(t.uuidString)") }
                    }
                }
            }
            walk(nil, 0)
            for f in fs where !listed.contains(f.id) { keys.append("folders/\(f.id.uuidString)") }
            for t in ts where !listed.contains(t.id) { keys.append("tabs/\(t.id.uuidString)") }
            let order = orders(keys)
            for f in fs {
                var d: [String: Any] = ["spaceId": sid, "name": f.name, "collapsed": f.collapsed, "order": order["folders/\(f.id.uuidString)"]!]
                if let p = f.parentId { d["parentId"] = p.uuidString }
                out["folders/\(f.id.uuidString)"] = Self.canonical(d)
            }
            for t in ts {
                var d: [String: Any] = ["spaceId": sid, "url": t.url, "title": t.title, "pinned": t.pinned,
                                        "order": order["tabs/\(t.id.uuidString)"]!]
                if let f = t.folderId { d["folderId"] = f.uuidString }
                if t.listPinned { d["listPinned"] = true }
                if let c = t.customTitle, !c.isEmpty { d["customTitle"] = c }
                out["tabs/\(t.id.uuidString)"] = Self.canonical(d)
            }
        }
        return out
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
        for r in records {
            guard let col = r["collection"] as? String, let id = r["id"] as? String, let hlc = r["hlc"] as? String else { continue }
            let key = "\(col)/\(id)"
            observe(hlc)
            if let b = state.base[key], b.hlc >= hlc { continue }            // ours is as new or newer (incl. our own echo)
            if let o = state.outbox[key], o.hlc >= hlc { continue }
            if r["deviceId"] as? String == me, state.base[key]?.hlc == hlc { continue }
            let data = r["data"] as? [String: Any]
            let previous = Self.object(state.base[key]?.data)
            if SyncExtras.collections.contains(col) {
                SyncExtras.shared.apply(col: col, id: id, data: data, previous: previous)
            }
            state.base[key] = Rec(data: data.map(Self.canonical), hlc: hlc)
            state.outbox[key] = nil
            changed.append((col, id, data))
        }
        SyncExtras.shared.finishApply()
        guard !changed.isEmpty else { return }

        // Spaces first (tabs and folders point at them), then folders, then tabs, then the order of everything.
        for c in changed where c.col == "spaces" {
            if let d = c.data {
                if let s = model.spaces.first(where: { $0.id == c.id }) {
                    var patch: [String: Any] = [:]
                    for k in ["name", "icon", "accent", "accent2", "background"] {
                        let v = d[k] as? String
                        let cur: String? = k == "name" ? s.name : k == "icon" ? s.icon : k == "accent" ? s.accent : k == "accent2" ? s.accent2 : s.background
                        if let v, v != cur { patch[k] = v }
                    }
                    if !patch.isEmpty { model.updateSpace(c.id, patch) }
                } else {
                    // A project folder only binds when that path exists on this device.
                    let path = (d["folderPath"] as? String).flatMap { FileManager.default.fileExists(atPath: $0) ? $0 : nil }
                    model.createSpace(id: c.id, name: d["name"] as? String ?? "Space", folder: path, icon: d["icon"] as? String,
                                      accent: d["accent"] as? String, accent2: d["accent2"] as? String,
                                      background: d["background"] as? String, ssh: path == nil ? nil : d["ssh"] as? String)
                }
            } else if model.spaces.count > 1, model.spaces.contains(where: { $0.id == c.id }) {
                for t in browser.tabs where t.spaceId == c.id { browser.closeTab(t.id, force: true) }
                model.deleteSpace(c.id)
            }
        }
        for c in changed where c.col == "folders" {
            guard let fid = UUID(uuidString: c.id) else { continue }
            if let d = c.data {
                browser.upsertSyncedFolder(id: fid, name: d["name"] as? String ?? "Folder", spaceId: d["spaceId"] as? String,
                                           collapsed: d["collapsed"] as? Bool ?? false,
                                           parentId: (d["parentId"] as? String).flatMap(UUID.init(uuidString:)))
            } else { browser.deleteFolder(fid, keepContents: true) }
        }
        for c in changed where c.col == "tabs" {
            guard let tid = UUID(uuidString: c.id) else { continue }
            if let d = c.data, let url = d["url"] as? String {
                let fid = (d["folderId"] as? String).flatMap(UUID.init(uuidString:))
                if browser.info(tid) != nil {
                    browser.updateSyncedTab(id: tid, url: url, title: d["title"] as? String ?? url, spaceId: d["spaceId"] as? String,
                                            pinned: d["pinned"] as? Bool ?? false, folderId: fid,
                                            listPinned: d["listPinned"] as? Bool ?? false)
                } else {
                    browser.insertSyncedTab(id: tid, url: url, title: d["title"] as? String ?? url, spaceId: d["spaceId"] as? String,
                                            pinned: d["pinned"] as? Bool ?? false, folderId: fid,
                                            listPinned: d["listPinned"] as? Bool ?? false, customTitle: d["customTitle"] as? String)
                }
            } else if browser.info(tid) != nil {
                browser.closeTab(tid, force: true)
            }
        }
        if changed.contains(where: { $0.col == "spaces" }) {
            let ranked = model.spaces.map(\.id).sorted { (baseOrder("spaces/\($0)") ?? .infinity) < (baseOrder("spaces/\($1)") ?? .infinity) }
            if ranked != model.spaces.map(\.id) { model.reorderSpaces(ranked) }
        }
        var tabOrder: [UUID: Double] = [:], folderOrder: [UUID: Double] = [:]
        for t in browser.tabs { if let o = baseOrder("tabs/\(t.id.uuidString)") { tabOrder[t.id] = o } }
        for f in browser.folders { if let o = baseOrder("folders/\(f.id.uuidString)") { folderOrder[f.id] = o } }
        browser.applySyncedOrder(tabOrder: tabOrder, folderOrder: folderOrder)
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
                    if case .string(let s) = msg, s.contains("\"changed\"") { self.syncSoon() }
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
        if now > state.clockMs { state.clockMs = now; state.clockCounter = 0 } else { state.clockCounter += 1 }
        let dev = CloudAccount.shared.session?.deviceId ?? "local"
        return String(format: "%015lld-%04x-", state.clockMs, state.clockCounter) + dev
    }

    /// Keep our clock ahead of anything we've seen, so our next write sorts after it.
    private func observe(_ hlc: String) {
        let parts = hlc.split(separator: "-", maxSplits: 2)
        guard parts.count >= 2, let ms = Int64(parts[0]), let c = Int(parts[1], radix: 16) else { return }
        if ms > state.clockMs { state.clockMs = ms; state.clockCounter = c }
        else if ms == state.clockMs { state.clockCounter = max(state.clockCounter, c) }
    }

    static func canonical(_ d: [String: Any]) -> String {
        (try? JSONSerialization.data(withJSONObject: d, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }
    static func object(_ s: String?) -> [String: Any]? {
        s.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    }
    static func split(_ key: String) -> (String, String) {
        let i = key.firstIndex(of: "/")!
        return (String(key[..<i]), String(key[key.index(after: i)...]))
    }
}
