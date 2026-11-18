import AppKit
import Combine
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
@MainActor
final class CloudSync: ObservableObject {
    static let shared = CloudSync()

    enum Status: Equatable { case off, syncing, synced(Date), offline, failed(String) }
    @Published private(set) var status: Status = .off
    @Published var enabled: Bool = UserDefaults.standard.object(forKey: "melon.cloud.syncEnabled") as? Bool ?? true {
        didSet { UserDefaults.standard.set(enabled, forKey: "melon.cloud.syncEnabled"); accountChanged() }
    }

    private weak var model: AppModel?
    /// The primary window's Spaces, for Settings ▸ Account's list of what syncs.
    var spacesModel: AppModel? { model }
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
        /// Melon Cloud's shares, by Space id (from GET /v1/shares).
        var shares: [String: Share]? = nil
        /// Share changes not yet confirmed by the server, by Space id (kept across quits so an offline switch still lands).
        var shareOps: [String: ShareOp]? = nil
        /// Spaces already in sync before per-Space sync existed were switched on once (nothing disappears elsewhere).
        var migratedSpaceSync: Bool? = nil
    }
    struct Share: Codable, Equatable { var ownerDeviceId: String; var environmentId: String?; var state: String }
    /// "enable" registers the share; "keep" / "remove" stop it (remove also revokes access and deletes the copies).
    struct ShareOp: Codable, Equatable { var mode: String; var keys: [String]? = nil }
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
        Publishers.Merge4(browser.$tabs.map { _ in () }, browser.$folders.map { _ in () }, model.$spaces.map { _ in () },
                          browser.$splitLayouts.map { _ in () })
            .sink { [weak self] _ in self?.scheduleScan() }
            .store(in: &bag)
        // A restarted Core has forgotten the cloud credentials it was handed.
        model.$connected.removeDuplicates().sink { [weak self] up in if !up { self?.handedCredentials = nil } }.store(in: &bag)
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
        // The relay that lets this account's other devices reach Spaces owned here.
        if model?.spaces.contains(where: { $0.isSynced && $0.sync?.isOwnedHere != false }) == true {
            Task { await handCredentialsToCore() }
        }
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
            try await syncShares()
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
        migrateSpaceSync()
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
            if let owner = s.sync?.ownerDeviceId ?? me { d["ownerDeviceId"] = owner }
            d["environment"] = ["kind": s.folder?.ssh != nil ? "ssh" : s.folder?.path != nil ? "local" : "none"]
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
            // Tool tabs travel only to clients that know them (the phone opens the same terminal/agent/files live).
            let tools = toolsSync ? browser.tabs.filter { t in
                guard t.spaceId == sid, t.kind == .tool, !t.incognito, let k = t.toolKind ?? BrowserModel.toolKind(for: t.url) else { return false }
                return !["screenshot", "videostudio"].contains(k)
            } : []
            let toolIds = Set(tools.map(\.id))
            // One sequence for folders and tabs: the Pinned section as shown (they mix there), then everything else.
            let syncable = Set(ts.map(\.id)).union(toolIds)
            var keys: [String] = [], listed = Set<UUID>()
            let rank = PinnedOrder.rank(browser.pinnedOrder), pool = browser.tabs.filter { $0.spaceId == sid && !$0.pinned }
            func walk(_ parent: UUID?, _ depth: Int) {
                for item in browser.pinnedChildren(of: parent, space: sid, pool: pool, rank: rank) where !listed.contains(item.id) {
                    listed.insert(item.id)
                    switch item {
                    case .folder(let f): keys.append("folders/\(f.uuidString)"); if depth < 24 { walk(f, depth + 1) }
                    case .tab(let t): if syncable.contains(t) { keys.append("\(toolIds.contains(t) ? "tooltabs" : "tabs")/\(t.uuidString)") }
                    }
                }
            }
            walk(nil, 0)
            for f in fs where !listed.contains(f.id) { keys.append("folders/\(f.id.uuidString)") }
            for t in ts where !listed.contains(t.id) { keys.append("tabs/\(t.id.uuidString)") }
            for t in tools where !listed.contains(t.id) { keys.append("tooltabs/\(t.id.uuidString)") }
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
                if toolsSync, let g = t.splitId { d["splitId"] = g.uuidString }
                out["tabs/\(t.id.uuidString)"] = Self.canonical(d)
            }
            for t in tools {
                let kind = t.toolKind ?? BrowserModel.toolKind(for: t.url) ?? "terminal"
                var d: [String: Any] = ["spaceId": sid, "kind": kind, "title": t.title, "order": order["tooltabs/\(t.id.uuidString)"]!]
                if let f = t.folderId { d["folderId"] = f.uuidString }
                if t.listPinned { d["listPinned"] = true }
                if let c = t.customTitle, !c.isEmpty { d["customTitle"] = c }
                if let g = t.splitId { d["splitId"] = g.uuidString }
                // Which live session the tab shows: the terminal's PTY, the agent's run, the editor's file.
                let q = URLComponents(string: t.url)?.queryItems ?? []
                for (field, param) in [("sid", "sid"), ("runId", "run"), ("path", "path")] {
                    if let v = q.first(where: { $0.name == param })?.value, !v.isEmpty { d[field] = v }
                }
                out["tooltabs/\(t.id.uuidString)"] = Self.canonical(d)
            }
            // Split layouts, so another device shows a split as one tab and lists its views in layout order.
            if splitsSync {
                let members = Dictionary(grouping: ts + tools, by: { $0.splitId })
                for (gid, group) in members {
                    guard let gid, group.count > 1, let tree = browser.paneTreeForGroup(gid, members: group.map(\.id)) else { continue }
                    let saved = tree.saved
                    let l = browser.splitLayouts[gid]
                    var d: [String: Any] = ["spaceId": sid, "tree": Self.treeDict(saved),
                                            "axisVertical": l?.axisVertical ?? false]
                    if let f = l?.fractions { d["fractions"] = f }
                    out["splits/\(gid.uuidString)"] = Self.canonical(d)
                }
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
            // A Space this computer doesn't sync (switched off here, or its owner stopped sharing it) takes nothing in.
            if let sid = col == "spaces" ? id : (r["data"] as? [String: Any])?["spaceId"] as? String ?? spaceOf(key, state.base[key]) {
                if let sh = state.shares?[sid], sh.state != "active" { continue }
                if model.spaces.contains(where: { $0.id == sid }), !isSynced(sid) { continue }
            }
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
                    // A copy of a Space another device owns: synced, but never this computer's to share or revoke.
                    let mine = (d["ownerDeviceId"] as? String).map { $0 == me } ?? false
                    let sync = SpaceSync(enabled: true, ownerDeviceId: d["ownerDeviceId"] as? String,
                                         enabledAt: Date().timeIntervalSince1970 * 1000, origin: mine ? "local" : "remote")
                    syncOverride[c.id] = true
                    model.createSpace(id: c.id, name: d["name"] as? String ?? "Space", folder: path, icon: d["icon"] as? String,
                                      accent: d["accent"] as? String, accent2: d["accent2"] as? String,
                                      background: d["background"] as? String, ssh: path == nil ? nil : d["ssh"] as? String, sync: sync)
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

    // MARK: Per-Space sync + sharing

    /// Sync switched in this run but not yet reflected by the Core's Space list (the RPC is in flight).
    private var syncOverride: [String: Bool] = [:]
    private var environmentId: String?
    private var issuing: Set<String> = []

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
    func enableSync(_ spaceId: String) {
        guard let model else { return }
        let sync = SpaceSync(enabled: true, ownerDeviceId: CloudAccount.shared.session?.deviceId,
                             enabledAt: Date().timeIntervalSince1970 * 1000, origin: "local")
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
            Task { _ = try? await MelonClient().callRaw("remote.revokeSpaceAccess", params: ["spaceId": spaceId]) }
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
                    var body: [String: Any] = [:]
                    if let env = await coreEnvironmentId() { body["environmentId"] = env }
                    _ = try await CloudClient.shared.json("PUT", "/v1/shares/\(spaceId)", body: body, auth: true)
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
                if let s = model.spaces.first(where: { $0.id == spaceId }) {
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

        for s in model.spaces where s.isSynced {
            let share = shares[s.id]
            if s.sync?.isOwnedHere == false || (share != nil && share!.ownerDeviceId != me) {
                // A copy: follow its owner. Stopped with "keep" → an independent Space here; "remove" → gone.
                if share?.state == "detached" { stopSync(s.id, mode: .detachHere) }
                else if share?.state == "removed" { removeCopy(s.id) }
                else if let share, s.sync?.ownerDeviceId != share.ownerDeviceId {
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
                    _ = try? await MelonClient().callRaw("remote.revokeSpaceAccess", params: ["spaceId": sid])
                }
            }
        }
        if !(state.shareOps ?? [:]).isEmpty { again = true }    // run what was just queued in the next round, right away

        for p in r["purges"] as? [[String: Any]] ?? [] {
            guard let sid = p["spaceId"] as? String else { continue }
            removeCopy(sid)
            _ = try? await CloudClient.shared.json("POST", "/v1/purges/\(sid)/ack", body: [:], auth: true)
        }

        // Devices granted earlier reach this computer through the relay: keep it open whenever a share is owned here.
        if shares.values.contains(where: { $0.ownerDeviceId == me && $0.state != "removed" }) { await handCredentialsToCore() }
        await issueGrants(r["pending"] as? [[String: Any]] ?? [], shares: shares, me: me)
    }

    /// Delete this device's copy of a Space its owner removed everywhere: its tabs close, the Space goes. Files,
    /// repositories and processes are never touched (they belong to the owner's computer).
    private func removeCopy(_ spaceId: String) {
        guard let model, let browser, let s = model.spaces.first(where: { $0.id == spaceId }), let copy = s.sync, !copy.isOwnedHere else { return }
        for k in baseKeys(of: spaceId) { state.base[k] = nil; state.outbox[k] = nil }
        syncOverride[spaceId] = false
        if model.spaces.count > 1 {
            for t in browser.tabs where t.spaceId == spaceId { browser.closeTab(t.id, force: true) }
            model.deleteSpace(spaceId)
        } else {
            var sync = copy; sync.enabled = false; sync.detachedAt = Date().timeIntervalSince1970 * 1000
            model.updateSpace(spaceId, ["sync": sync.dict])
        }
        save()
    }

    /// Another device of this account asked to open a Space this computer owns. Its being synced is the user's consent,
    /// so access is issued right away: a one-time pairing bound to that device's key and limited to that Space (or the
    /// Space added to an existing pairing). No credential of this computer or its SSH hosts ever leaves it.
    private func issueGrants(_ pending: [[String: Any]], shares: [String: Share], me: String?) async {
        guard !pending.isEmpty else { return }
        await handCredentialsToCore()
        for g in pending {
            guard let gid = g["id"] as? String ?? g["_id"] as? String, let sid = g["spaceId"] as? String,
                  let key = g["devicePublicKey"] as? String, !issuing.contains(gid),
                  shares[sid]?.state == "active", shares[sid]?.ownerDeviceId == me, isSynced(sid) else { continue }
            issuing.insert(gid)
            defer { issuing.remove(gid) }
            let params: [String: Any] = ["spaceId": sid, "devicePublicKey": key, "deviceName": g["deviceName"] as? String ?? "Melon device"]
            guard let data = try? await MelonClient().callRaw("remote.grantSpaceAccess", params: params, timeout: 30),
                  let res = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            var body: [String: Any] = [:]
            if let pairing = res["pairing"] as? [String: Any] { body["pairing"] = pairing }
            else if res["paired"] as? Bool == true, let did = res["deviceId"] as? String {
                let fallbackEnv = await coreEnvironmentId() ?? ""
                var paired: [String: Any] = ["deviceId": did, "environmentId": res["environmentId"] as? String ?? fallbackEnv]
                if let routes = res["routes"] { paired["routes"] = routes }
                body["paired"] = paired
            } else { continue }
            _ = try? await CloudClient.shared.json("POST", "/v1/grants/\(gid)/issue", body: body, auth: true)
        }
    }

    /// The Core's environment id (what other devices pair with).
    private func coreEnvironmentId() async -> String? {
        if let environmentId { return environmentId }
        guard let data = try? await MelonClient().callRaw("remote.info"),
              let d = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let env = d["environmentId"] as? String else { return nil }
        environmentId = env
        return env
    }

    /// The Core reaches Melon Cloud on this account's behalf to keep its relay open (other devices reach it through
    /// the relay when it isn't on their network). Handed over fresh before every grant; the Core keeps it in memory.
    func handCredentialsToCore() async {
        guard let base = CloudConfig.baseURL, let token = try? await CloudAccount.shared.accessToken(forceRefresh: false) else { return }
        // Only when something changed (a refreshed token, a restarted Core): the Core keeps them in memory.
        let stamp = token
        if stamp == handedCredentials { return }
        var p: [String: Any] = ["url": base.absoluteString, "accessToken": token, "version": CloudConfig.appVersion]
        if let k = CloudConfig.buildKey { p["buildKey"] = k }
        if (try? await MelonClient().callRaw("remote.cloudCredentials", params: p, timeout: 30)) != nil { handedCredentials = stamp }
    }
    private var handedCredentials: String?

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
                        if s.contains("\"changed\"") || s.contains("grant") { self.syncSoon() }   // incl. shares-changed, grant-request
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

    static func treeDict(_ t: PaneNode.Saved) -> [String: Any] {
        var d: [String: Any] = [:]
        if let tab = t.tab { d["tab"] = tab }
        if let v = t.vertical { d["vertical"] = v }
        if let c = t.children { d["children"] = c.map(treeDict) }
        if let f = t.fractions { d["fractions"] = f }
        return d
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
