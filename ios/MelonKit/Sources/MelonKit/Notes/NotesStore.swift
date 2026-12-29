import Foundation
import Observation
import MelonVault

/// Pulled op bytes for an open note, as the editor page takes them (`melonNotes.remote([b64…])`).
public struct NoteRemoteUpdate: Sendable {
    /// Base64 Yjs updates (a complete snapshot generation is one, its parts joined).
    public var updates: [String]
    /// The `noteops` records they came from (what a later compaction may tombstone).
    public var opIds: [String]
}

/// What the editor page is loaded with for a note.
public struct NoteEditorState: Sendable {
    public var updates: [String]
    public var opIds: Set<String>
}

public enum NotesSyncStatus: Equatable, Sendable {
    case off            // signed out / no Melon Cloud
    case syncing
    case upToDate(at: Date)
    case offline
    /// No account key on this phone yet (notes work locally and queue).
    case locked
    case failed(String)
}

/// The phone's notes (docs/NOTES.md §7.1): every Space's nodes, each note's op bytes in arrival order, the Markdown the
/// editor reported, and what waits to be pushed. Kept in the app container; works offline, `NotesSync` catches up.
@Observable @MainActor
public final class NotesStore {
    struct StoredNode: Codable, Equatable { var node: NoteNode; var hlc: String }
    /// A queued write (`data` nil = tombstone). `spaceId` decides whether it may be pushed (a Space this phone syncs).
    struct Outgoing: Codable, Equatable { var data: JSON?; var hlc: String; var spaceId: String }
    /// A snapshot generation this phone pushed to compact a note: once every part is accepted, the ops it covers go.
    struct Compaction: Codable, Equatable { var noteId: String; var pending: Set<String>; var covered: Set<String> }

    struct State: Codable {
        var accountId: String?
        var cursor = 0
        var clock = HybridClock()
        var nodes: [String: StoredNode] = [:]
        var outbox: [String: Outgoing] = [:]
        /// op id → note id (a tombstone carries no data).
        var opNote: [String: String] = [:]
        var markdown: [String: String] = [:]
        var compactions: [String: Compaction] = [:]
    }

    /// Live nodes by id (observed by the UI).
    public private(set) var nodes: [String: NoteNode] = [:]
    public internal(set) var status: NotesSyncStatus = .off

    @ObservationIgnored var state = State()
    /// Live ops per note, in arrival order.
    @ObservationIgnored var ops: [String: [NoteOp]] = [:]
    @ObservationIgnored var impl: NotesImpl?
    @ObservationIgnored private let folder: URL
    @ObservationIgnored private var dirtyNotes: Set<String> = []
    @ObservationIgnored private var saveSoon: Task<Void, Never>?
    @ObservationIgnored private var observers: [String: [UUID: AsyncStream<NoteRemoteUpdate>.Continuation]] = [:]
    /// This device's Melon Cloud id (the HLC suffix).
    @ObservationIgnored var deviceId = "local"
    /// Spaces this phone syncs: only their records are pushed (nil: every Space).
    @ObservationIgnored var syncedSpaces: (@MainActor () -> Set<String>)?
    /// Told after every local write (push soon).
    @ObservationIgnored var onLocalChange: (() -> Void)?

    /// `folder`: where the store keeps its files (default: the app container's `notes/`).
    public init(folder: URL? = nil) {
        self.folder = folder ?? MelonPaths.support.appendingPathComponent("notes", isDirectory: true)
        load()
    }

    // MARK: Reading

    public func node(id: String) -> NoteNode? { nodes[id] }

    public func nodes(in spaceId: String) -> [NoteNode] { nodes.values.filter { $0.spaceId == spaceId } }

    public func tree(spaceId: String) -> [NoteTreeItem] { NotesTree.build(Array(nodes.values), spaceId: spaceId) }

    public func markdown(noteId: String) -> String? { state.markdown[noteId] }

    /// Notes and folders whose title (or a note's cached Markdown) contains `query`, best (title) matches first.
    public func search(spaceId: String, query: String) -> [NoteNode] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        let all = nodes(in: spaceId)
        let titled = all.filter { $0.shownTitle.localizedCaseInsensitiveContains(q) }
        let ids = Set(titled.map(\.id))
        let content = all.filter { !ids.contains($0.id) && ($0.kind == .note) && (state.markdown[$0.id]?.localizedCaseInsensitiveContains(q) ?? false) }
        let byTitle: (NoteNode, NoteNode) -> Bool = { $0.shownTitle.localizedStandardCompare($1.shownTitle) == .orderedAscending }
        return titled.sorted(by: byTitle) + content.sorted(by: byTitle)
    }

    /// A line of the note's cached Markdown around `query` (search results).
    public func snippet(noteId: String, query: String) -> String? {
        guard let md = state.markdown[noteId], let r = md.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) else { return nil }
        let start = md[..<r.lowerBound].lastIndex(of: "\n").map { md.index(after: $0) } ?? md.startIndex
        let end = md[r.upperBound...].firstIndex(of: "\n") ?? md.endIndex
        return String(md[start..<end]).trimmingCharacters(in: .whitespaces)
    }

    /// The note's document as the editor takes it: every live update, and every complete snapshot generation as one.
    public func editorState(noteId: String) -> NoteEditorState {
        var updates: [String] = []
        var ids: Set<String> = []
        var done: Set<String> = []
        let list = ops[noteId] ?? []
        for op in list {
            switch op.kind {
            case .update:
                updates.append(op.y)
                ids.insert(op.id)
            case .snapshot:
                guard let gen = op.gen, !done.contains(gen), let joined = generation(gen, of: noteId) else { continue }
                done.insert(gen)
                updates.append(joined.y)
                ids.formUnion(joined.ids)
            }
        }
        return NoteEditorState(updates: updates, opIds: ids)
    }

    /// Live `noteops` records of the note and their size (bytes).
    public func opStats(noteId: String) -> (count: Int, bytes: Int) {
        let list = ops[noteId] ?? []
        return (list.count, list.reduce(0) { $0 + $1.byteCount })
    }

    /// More than 40 live ops or more than 200 KB of them (docs/NOTES.md §2), and no compaction of it in flight.
    public func needsCompaction(noteId: String) -> Bool {
        guard !state.compactions.values.contains(where: { $0.noteId == noteId }) else { return false }
        let s = opStats(noteId: noteId)
        return s.count > 40 || s.bytes > 200_000
    }

    /// Updates pulled for `noteId` while it is open.
    public func remoteUpdates(noteId: String) -> AsyncStream<NoteRemoteUpdate> {
        let (stream, cont) = AsyncStream<NoteRemoteUpdate>.makeStream()
        let token = UUID()
        observers[noteId, default: [:]][token] = cont
        cont.onTermination = { [weak self] _ in
            Task { @MainActor in self?.observers[noteId]?[token] = nil }
        }
        return stream
    }

    // MARK: Sync control

    /// Pull and push now (opening the notes list, the app coming to the front).
    public func refresh() async { await impl?.syncNow() }

    /// The notes UI is on screen (it polls every 60 s while it is).
    public func setVisible(_ visible: Bool) { impl?.setVisible(visible) }

    // MARK: Tree edits (each one queued as records)

    @discardableResult
    public func createNote(spaceId: String, parentId: String?, title: String = "", icon: String? = nil) -> NoteNode {
        create(kind: .note, spaceId: spaceId, parentId: parentId, title: title, icon: icon)
    }

    @discardableResult
    public func createFolder(spaceId: String, parentId: String?, title: String = L("New Folder"), icon: String? = nil) -> NoteNode {
        create(kind: .folder, spaceId: spaceId, parentId: parentId, title: title, icon: icon)
    }

    private func create(kind: NoteNode.Kind, spaceId: String, parentId: String?, title: String, icon: String?) -> NoteNode {
        let parent = parentId.flatMap { nodes[$0] }.flatMap { $0.isFolder && $0.spaceId == spaceId ? $0.id : nil }
        let siblings = children(of: parent, in: spaceId)
        let now = Self.now()
        let n = NoteNode(id: NotesIds.node(), spaceId: spaceId, parentId: parent, kind: kind, title: title,
                         icon: NotesIds.validIcon(icon), order: NotesTree.order(at: siblings.count, among: siblings),
                         createdAt: now, updatedAt: now)
        writeNode(n)
        return n
    }

    public func rename(id: String, title: String) {
        guard var n = nodes[id], n.title != title else { return }
        n.title = title
        n.updatedAt = Self.now()
        writeNode(n)
    }

    /// One emoji, or nil for the default glyph.
    public func setIcon(id: String, icon: String?) {
        guard var n = nodes[id] else { return }
        let i = NotesIds.validIcon(icon)
        guard n.icon != i else { return }
        n.icon = i
        n.updatedAt = Self.now()
        writeNode(n)
    }

    /// Moves a node into `parentId` (a folder of its Space, or nil for the root) at `index` among its new siblings
    /// (nil: last). Never into itself or one of its own descendants.
    public func move(id: String, parentId: String?, index: Int? = nil) {
        guard var n = nodes[id] else { return }
        if let p = parentId {
            guard let pn = nodes[p], pn.isFolder, pn.spaceId == n.spaceId, p != id else { return }
            if NotesTree.descendants(of: id, in: nodes(in: n.spaceId)).contains(where: { $0.id == p }) { return }
        }
        let siblings = children(of: parentId, in: n.spaceId).filter { $0.id != id }
        n.parentId = parentId
        n.order = NotesTree.order(at: index ?? siblings.count, among: siblings)
        n.updatedAt = Self.now()
        writeNode(n)
    }

    /// Where a node may move: the folders of its Space outside its own subtree.
    public func moveTargets(for id: String) -> [NoteNode] {
        guard let n = nodes[id] else { return [] }
        let inside = Set(NotesTree.descendants(of: id, in: nodes(in: n.spaceId)).map(\.id) + [id])
        return nodes(in: n.spaceId).filter { $0.isFolder && !inside.contains($0.id) }
    }

    /// Deletes a node; a folder with every descendant, and every op of each deleted note (one tombstone each).
    public func delete(id: String) {
        guard let n = nodes[id] else { return }
        let gone = [n] + NotesTree.descendants(of: id, in: nodes(in: n.spaceId))
        for g in gone {
            tombstone(key: "notes/\(g.id)", spaceId: g.spaceId)
            state.nodes[g.id] = nil
            nodes[g.id] = nil
            if g.kind == .note {
                for op in ops[g.id] ?? [] { tombstone(key: "noteops/\(op.id)", spaceId: op.spaceId); dropOp(op.id) }
                state.markdown[g.id] = nil
                state.compactions = state.compactions.filter { $0.value.noteId != g.id }
            }
        }
        localChange()
    }

    /// The siblings under `parentId` as the tree shows them (sorted).
    func children(of parentId: String?, in spaceId: String) -> [NoteNode] {
        let all = Array(nodes.values)
        let byId = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let space = all.filter { $0.spaceId == spaceId }
        let parents = NotesTree.effectiveParents(space, byId: byId)
        return space.filter { (parents[$0.id] ?? nil) == parentId }
            .sorted { $0.order != $1.order ? $0.order < $1.order : $0.id < $1.id }
    }

    // MARK: Document edits

    /// One update from the editor page (base64): queued as an `update` record, or a snapshot generation of its own when
    /// it's too big for one record. Returns the op ids it was stored as.
    @discardableResult
    public func appendLocalUpdate(noteId: String, update b64: String) -> [String] {
        guard let n = nodes[noteId], n.kind == .note, !b64.isEmpty else { return [] }
        let added: [NoteOp]
        if b64.utf8.count <= Self.maxY {
            added = [NoteOp(id: NotesIds.update(), noteId: noteId, spaceId: n.spaceId, kind: .update, y: b64, hlc: tick())]
        } else {
            guard let bytes = Data(base64Encoded: b64) else { return [] }
            added = snapshotParts(bytes, noteId: noteId, spaceId: n.spaceId)
        }
        for op in added { addLocalOp(op) }
        localChange()
        return added.map(\.id)
    }

    /// The editor's Markdown for a note (search and previews; never synced).
    public func setMarkdown(noteId: String, markdown: String) {
        guard nodes[noteId] != nil, state.markdown[noteId] != markdown else { return }
        state.markdown[noteId] = markdown
        scheduleSave()
    }

    /// Compaction, step 1 (docs/NOTES.md §2): the open editor's full state becomes a new snapshot generation. Once
    /// every part is accepted by the cloud, the ops in `covering` (what the editor had applied before it encoded the
    /// state) are tombstoned. Returns the new generation's op ids (the editor has them applied already).
    @discardableResult
    public func compact(noteId: String, state b64: String, covering: Set<String>) -> [String] {
        guard let n = nodes[noteId], let bytes = Data(base64Encoded: b64), !bytes.isEmpty else { return [] }
        let covered = covering.filter { state.opNote[$0] == noteId }
        guard !covered.isEmpty else { return [] }
        let parts = snapshotParts(bytes, noteId: noteId, spaceId: n.spaceId)
        guard let gen = parts.first?.gen else { return [] }
        for op in parts { addLocalOp(op) }
        state.compactions[gen] = Compaction(noteId: noteId, pending: Set(parts.map(\.id)), covered: covered)
        localChange()
        return parts.map(\.id)
    }

    /// Splits bytes into one snapshot generation, each part ≤ `maxY` base64 chars.
    func snapshotParts(_ bytes: Data, noteId: String, spaceId: String) -> [NoteOp] {
        let gen = NotesIds.generation()
        let chunk = Self.maxY / 4 * 3
        let count = max(1, (bytes.count + chunk - 1) / chunk)
        return (0..<count).map { i in
            let slice = bytes.subdata(in: (bytes.startIndex + i * chunk)..<(bytes.startIndex + min(bytes.count, (i + 1) * chunk)))
            return NoteOp(id: NotesIds.snapshotPart(gen: gen, part: i), noteId: noteId, spaceId: spaceId, kind: .snapshot,
                          gen: gen, part: i, parts: count, y: slice.base64EncodedString(), hlc: tick())
        }
    }

    /// Largest `y` per record (docs/NOTES.md §2).
    static let maxY = 36_000

    // MARK: Applying cloud records

    /// Apply pulled records (or the winning `current` of a refused push), opened with the notes key of each record's
    /// epoch. Other collections and records that don't open are skipped. `notes` last writer wins by hlc; tombstones
    /// remove; `noteops` are kept as they arrive (a snapshot generation reaches an open editor once complete) and a
    /// tombstone drops the stored piece. Returns the keys it saw (for a full pull after `reset`).
    @discardableResult
    func apply(_ records: [JSON], keys: [Int: Data]) -> Set<String> {
        var seen: Set<String> = []
        var remote: [String: NoteRemoteUpdate] = [:]
        var treeChanged = false
        for r in records {
            guard let col = r["collection"]?.string, col == "notes" || col == "noteops", let id = r["id"]?.string,
                  let hlc = r["hlc"]?.string else { continue }
            let key = "\(col)/\(id)"
            seen.insert(key)
            state.clock.observe(hlc)
            var data: JSON?
            if let raw = r["data"], raw != .null {
                guard let opened = Vault.openNotesRecord(keys: keys, collection: col, id: id, record: raw.vaultValue) else { continue }
                data = JSON(opened)
            }
            if let o = state.outbox[key], o.hlc >= hlc { continue }
            if col == "notes" {
                if let s = state.nodes[id], s.hlc >= hlc { continue }
                if let data {
                    guard let n = NoteNode(id: id, json: data) else { continue }
                    state.nodes[id] = StoredNode(node: n, hlc: hlc)
                    nodes[id] = n
                } else {
                    state.nodes[id] = nil
                    nodes[id] = nil
                }
                state.outbox[key] = nil
                treeChanged = true
            } else {
                state.outbox[key] = nil
                guard let data else { dropOp(id); continue }
                guard state.opNote[id] == nil, let op = NoteOp(id: id, hlc: hlc, json: data) else { continue }
                ops[op.noteId, default: []].append(op)
                state.opNote[id] = op.noteId
                dirtyNotes.insert(op.noteId)
                switch op.kind {
                case .update:
                    remote[op.noteId, default: NoteRemoteUpdate(updates: [], opIds: [])].updates.append(op.y)
                    remote[op.noteId]!.opIds.append(op.id)
                case .snapshot:
                    if let gen = op.gen, let joined = generation(gen, of: op.noteId) {
                        remote[op.noteId, default: NoteRemoteUpdate(updates: [], opIds: [])].updates.append(joined.y)
                        remote[op.noteId]!.opIds.append(contentsOf: joined.ids)
                    }
                }
            }
        }
        if treeChanged || !remote.isEmpty || !seen.isEmpty { scheduleSave() }
        for (noteId, u) in remote { for c in (observers[noteId] ?? [:]).values { c.yield(u) } }
        return seen
    }

    /// After a full pull (`reset`): what the cloud no longer has and isn't waiting to be pushed is gone.
    func keepOnly(_ seen: Set<String>) {
        for id in state.nodes.keys where !seen.contains("notes/\(id)") && state.outbox["notes/\(id)"] == nil {
            state.nodes[id] = nil
            nodes[id] = nil
        }
        for id in Array(state.opNote.keys) where !seen.contains("noteops/\(id)") && state.outbox["noteops/\(id)"] == nil { dropOp(id) }
        scheduleSave()
    }

    /// The service refused a write for now (clock, quota): it gets a new clock for the next try.
    func restamp(key: String, sent: Outgoing) {
        guard state.outbox[key] == sent else { return }
        state.outbox[key]?.hlc = tick()
        scheduleSave()
    }

    /// A pushed record was accepted (or a later write won): it leaves the outbox if it wasn't rewritten since. A
    /// compaction whose parts are all accepted tombstones the ops it covers (step 2).
    func acknowledge(key: String, sent: Outgoing, accepted: Bool) {
        if state.outbox[key] == sent { state.outbox[key] = nil }
        guard accepted, key.hasPrefix("noteops/") else { return }
        let id = String(key.dropFirst("noteops/".count))
        for (gen, var c) in state.compactions where c.pending.contains(id) {
            c.pending.remove(id)
            if c.pending.isEmpty {
                state.compactions[gen] = nil
                for op in c.covered {
                    guard state.opNote[op] != nil else { continue }
                    tombstone(key: "noteops/\(op)", spaceId: nodes[c.noteId]?.spaceId ?? opSpace(op))
                    dropOp(op)
                }
                localChange()
            } else {
                state.compactions[gen] = c
            }
        }
    }

    /// The vault was reset, or another account signed in: start from nothing.
    func wipe(accountId: String?) {
        state = State()
        state.accountId = accountId
        nodes = [:]
        ops = [:]
        try? FileManager.default.removeItem(at: folder)
        save()
    }

    /// Records waiting to be pushed for Spaces this phone syncs, at most `limit`.
    func pushable(limit: Int) -> [(key: String, rec: Outgoing)] {
        let allowed = syncedSpaces?()
        return state.outbox.filter { allowed?.contains($0.value.spaceId) ?? true }
            .sorted { $0.value.hlc < $1.value.hlc }
            .prefix(limit).map { ($0.key, $0.value) }
    }

    // MARK: Internals

    private func writeNode(_ n: NoteNode) {
        let hlc = tick()
        state.nodes[n.id] = StoredNode(node: n, hlc: hlc)
        nodes[n.id] = n
        state.outbox["notes/\(n.id)"] = Outgoing(data: n.json, hlc: hlc, spaceId: n.spaceId)
        localChange()
    }

    private func addLocalOp(_ op: NoteOp) {
        ops[op.noteId, default: []].append(op)
        state.opNote[op.id] = op.noteId
        dirtyNotes.insert(op.noteId)
        state.outbox["noteops/\(op.id)"] = Outgoing(data: op.json, hlc: op.hlc, spaceId: op.spaceId)
    }

    private func tombstone(key: String, spaceId: String) {
        state.outbox[key] = Outgoing(data: nil, hlc: tick(), spaceId: spaceId)
    }

    private func opSpace(_ opId: String) -> String {
        guard let n = state.opNote[opId] else { return "" }
        return ops[n]?.first { $0.id == opId }?.spaceId ?? ""
    }

    private func dropOp(_ id: String) {
        guard let noteId = state.opNote[id] else { return }
        state.opNote[id] = nil
        ops[noteId]?.removeAll { $0.id == id }
        if ops[noteId]?.isEmpty == true { ops[noteId] = nil }
        dirtyNotes.insert(noteId)
    }

    /// A complete snapshot generation's bytes joined (base64) and its part ids; nil while parts are missing.
    private func generation(_ gen: String, of noteId: String) -> (y: String, ids: [String])? {
        let parts = (ops[noteId] ?? []).filter { $0.gen == gen }
        guard let count = parts.first?.parts else { return nil }
        var byPart: [Int: NoteOp] = [:]
        for p in parts { if let i = p.part { byPart[i] = p } }
        guard (0..<count).allSatisfy({ byPart[$0] != nil }) else { return nil }
        if count == 1 { return (byPart[0]!.y, [byPart[0]!.id]) }
        var bytes = Data()
        for i in 0..<count {
            guard let d = Data(base64Encoded: byPart[i]!.y) else { return nil }
            bytes.append(d)
        }
        return (bytes.base64EncodedString(), (0..<count).map { byPart[$0]!.id })
    }

    private func tick() -> String { state.clock.tick(deviceId: deviceId) }

    private func localChange() {
        scheduleSave()
        onLocalChange?()
    }

    static func now() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    // MARK: Files

    private var stateFile: URL { folder.appendingPathComponent("notes-state.json") }
    private var opsFolder: URL { folder.appendingPathComponent("ops", isDirectory: true) }
    private func opsFile(_ noteId: String) -> URL { opsFolder.appendingPathComponent("\(noteId).json") }

    private func load() {
        if let d = try? Data(contentsOf: stateFile), let s = try? JSONDecoder().decode(State.self, from: d) { state = s }
        nodes = state.nodes.mapValues(\.node)
        var opNote: [String: String] = [:]
        let files = (try? FileManager.default.contentsOfDirectory(at: opsFolder, includingPropertiesForKeys: nil)) ?? []
        for f in files where f.pathExtension == "json" {
            guard let d = try? Data(contentsOf: f), let list = try? JSONDecoder().decode([NoteOp].self, from: d), let first = list.first else { continue }
            ops[first.noteId] = list
            for op in list { opNote[op.id] = op.noteId }
        }
        state.opNote = opNote
    }

    /// Writes everything pending now (the app is going to the background).
    public func flush() { save() }

    func save() {
        saveSoon?.cancel()
        saveSoon = nil
        if let d = try? JSONEncoder().encode(state) { MelonPaths.write(d, to: stateFile) }
        for noteId in dirtyNotes {
            if let list = ops[noteId], !list.isEmpty, let d = try? JSONEncoder().encode(list) {
                MelonPaths.write(d, to: opsFile(noteId))
            } else {
                try? FileManager.default.removeItem(at: opsFile(noteId))
            }
        }
        dirtyNotes = []
    }

    private func scheduleSave() {
        guard saveSoon == nil else { return }
        saveSoon = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            self?.save()
        }
    }
}

/// What the store needs from its sync (NotesSync; nil in previews and the demo).
@MainActor protocol NotesImpl: AnyObject {
    func syncNow() async
    func setVisible(_ visible: Bool)
}
