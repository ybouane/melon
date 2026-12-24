import Foundation

// Notes v2 (docs/NOTES.md): a tree of folders and notes per Space, each note a Yjs document kept as the op bytes the
// cloud delivered. The phone runs no Yjs: the editor page merges the ops (§7).

/// One node of a Space's notes tree (`notes/<id>`, docs/NOTES.md §1).
public struct NoteNode: Codable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Codable, Sendable { case folder, note }

    public var id: String
    public var spaceId: String
    /// A folder's id, or nil (root).
    public var parentId: String?
    public var kind: Kind
    public var title: String
    /// One emoji (grapheme cluster), or nil for the default glyph.
    public var icon: String?
    public var order: Double
    /// The website the note is about. Kept as it came: the phone's own edits must not drop it.
    public var url: String?
    /// ms since 1970.
    public var createdAt: Double
    public var updatedAt: Double

    public init(id: String, spaceId: String, parentId: String?, kind: Kind, title: String, icon: String?, order: Double,
                url: String? = nil, createdAt: Double, updatedAt: Double) {
        self.id = id
        self.spaceId = spaceId
        self.parentId = parentId
        self.kind = kind
        self.title = title
        self.icon = icon
        self.order = order
        self.url = url
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var isFolder: Bool { kind == .folder }
    /// The title as the tree shows it.
    public var shownTitle: String {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "Untitled" : t
    }

    /// From a record's (opened) data; `id` is the record id (the data's own `id` is advisory).
    init?(id: String, json d: JSON) {
        guard let spaceId = d["spaceId"]?.string, !spaceId.isEmpty,
              let kind = d["kind"]?.string.flatMap(Kind.init(rawValue:)) else { return nil }
        let parent = d["parentId"]?.string
        self.init(id: id, spaceId: spaceId, parentId: (parent?.isEmpty ?? true) ? nil : parent, kind: kind,
                  title: d["title"]?.string ?? "", icon: NotesIds.validIcon(d["icon"]?.string),
                  order: d["order"]?.number ?? 0, url: d["url"]?.string, createdAt: d["createdAt"]?.number ?? 0, updatedAt: d["updatedAt"]?.number ?? 0)
    }

    /// The record's data (docs/NOTES.md §1 `Node`).
    var json: JSON {
        var d: [String: JSON] = ["id": .string(id), "spaceId": .string(spaceId), "parentId": parentId.map(JSON.string) ?? .null, "kind": .string(kind.rawValue),
         "title": .string(title), "icon": icon.map(JSON.string) ?? .null, "order": .number(order),
         "createdAt": .number(createdAt), "updatedAt": .number(updatedAt)]
        if let url { d["url"] = .string(url) }
        return .object(d)
    }
}

/// One `noteops/<opId>` record: a Yjs update, or one part of a snapshot generation (docs/NOTES.md §2).
public struct NoteOp: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case update, snapshot }

    public var id: String
    public var noteId: String
    public var spaceId: String
    public var kind: Kind
    /// Snapshot generation (`g_…`), part index and part count; nil for updates.
    public var gen: String?
    public var part: Int?
    public var parts: Int?
    /// Base64 of the bytes.
    public var y: String
    public var hlc: String

    init?(id: String, hlc: String, json d: JSON) {
        guard let noteId = d["noteId"]?.string, !noteId.isEmpty, let kind = d["kind"]?.string.flatMap(Kind.init(rawValue:)),
              let y = d["y"]?.string else { return nil }
        self.id = id
        self.noteId = noteId
        spaceId = d["spaceId"]?.string ?? ""
        self.kind = kind
        self.y = y
        self.hlc = hlc
        if kind == .snapshot {
            guard let gen = d["gen"]?.string, let part = d["part"]?.int, let parts = d["parts"]?.int, parts > 0, (0..<parts).contains(part)
            else { return nil }
            self.gen = gen
            self.part = part
            self.parts = parts
        }
    }

    init(id: String, noteId: String, spaceId: String, kind: Kind, gen: String? = nil, part: Int? = nil, parts: Int? = nil,
         y: String, hlc: String) {
        self.id = id
        self.noteId = noteId
        self.spaceId = spaceId
        self.kind = kind
        self.gen = gen
        self.part = part
        self.parts = parts
        self.y = y
        self.hlc = hlc
    }

    var json: JSON {
        var d: [String: JSON] = ["noteId": .string(noteId), "spaceId": .string(spaceId), "kind": .string(kind.rawValue), "y": .string(y)]
        if kind == .snapshot, let gen, let part, let parts {
            d["gen"] = .string(gen)
            d["part"] = .number(Double(part))
            d["parts"] = .number(Double(parts))
        }
        return .object(d)
    }

    /// Approximate size of the bytes (base64 is 4 chars per 3 bytes).
    var byteCount: Int { y.utf8.count * 3 / 4 }
}

/// A node in the tree as it shows (docs/NOTES.md §1 rules applied).
public struct NoteTreeItem: Identifiable, Hashable, Sendable {
    public var node: NoteNode
    /// nil for notes; a folder's children (possibly empty).
    public var children: [NoteTreeItem]?
    public var id: String { node.id }
}

/// Builds a Space's tree: a node whose parent is missing, deleted, not a folder or in another Space shows at the root; a
/// parent chain that loops is cut at the first repeated node (it shows at the root). Siblings sort by order, then id.
public enum NotesTree {
    public static func build(_ all: [NoteNode], spaceId: String) -> [NoteTreeItem] {
        let byId = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let nodes = all.filter { $0.spaceId == spaceId }
        let parents = effectiveParents(nodes, byId: byId)
        var kids: [String?: [NoteNode]] = [:]
        for n in nodes { kids[parents[n.id] ?? nil, default: []].append(n) }
        func sorted(_ l: [NoteNode]) -> [NoteNode] { l.sorted { $0.order != $1.order ? $0.order < $1.order : $0.id < $1.id } }
        func item(_ n: NoteNode) -> NoteTreeItem {
            NoteTreeItem(node: n, children: n.isFolder ? sorted(kids[n.id] ?? []).map(item) : nil)
        }
        return sorted(kids[nil] ?? []).map(item)
    }

    /// Each node's parent as the tree shows it (nil: at the root).
    static func effectiveParents(_ nodes: [NoteNode], byId: [String: NoteNode]) -> [String: String?] {
        var parent: [String: String?] = [:]
        for n in nodes {
            if let p = n.parentId, let pn = byId[p], pn.isFolder, pn.spaceId == n.spaceId { parent[n.id] = p } else { parent[n.id] = .some(nil) }
        }
        // Cut loops: a cycle is cut at the node with the smallest id in it (that node goes to the root), as every
        // other device does.
        for n in nodes {
            var path: [String] = []
            var index: [String: Int] = [:]
            var cur: String? = n.id
            while let c = cur {
                if let i = index[c] {
                    if let smallest = path[i...].min() { parent[smallest] = .some(nil) }
                    break
                }
                index[c] = path.count
                path.append(c)
                cur = parent[c] ?? nil
            }
        }
        return parent
    }

    /// Every descendant of `id` by the nodes' own `parentId` (what a folder's delete removes), without loops.
    static func descendants(of id: String, in nodes: [NoteNode]) -> [NoteNode] {
        var kids: [String: [NoteNode]] = [:]
        for n in nodes { if let p = n.parentId { kids[p, default: []].append(n) } }
        var out: [NoteNode] = []
        var seen: Set<String> = [id]
        var queue = [id]
        while let c = queue.popLast() {
            for k in kids[c] ?? [] where seen.insert(k.id).inserted {
                out.append(k)
                queue.append(k.id)
            }
        }
        return out
    }

    /// `order` for a node placed at `index` among `siblings` (sorted, without the node itself): the midpoint of its
    /// neighbours, one past the last, or one before the first.
    public static func order(at index: Int, among siblings: [NoteNode]) -> Double {
        if siblings.isEmpty { return 1 }
        let i = max(0, min(index, siblings.count))
        if i == 0 { return siblings[0].order - 1 }
        if i == siblings.count { return siblings[i - 1].order + 1 }
        return (siblings[i - 1].order + siblings[i].order) / 2
    }
}

/// Ids and small validations (docs/NOTES.md §1, §2).
public enum NotesIds {
    static let base62 = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")

    static func random(_ n: Int) -> String {
        var g = SystemRandomNumberGenerator()
        return String((0..<n).map { _ in base62[Int(g.next(upperBound: UInt64(62)))] })
    }

    /// `n_<22 base62>`.
    public static func node() -> String { "n_" + random(22) }
    /// `u_<22 base62>`.
    static func update() -> String { "u_" + random(22) }
    /// `g_<16 base62>`.
    static func generation() -> String { "g_" + random(16) }
    /// `s_<gen>_<part>`.
    static func snapshotPart(gen: String, part: Int) -> String { "s_\(gen)_\(part)" }

    /// One emoji (a single grapheme cluster), else nil.
    public static func validIcon(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), t.count == 1, let c = t.first,
              let first = c.unicodeScalars.first, first.properties.isEmoji else { return nil }
        // "1" or "#" are emoji-capable but text by default: only with a presentation selector or keycap after them.
        return first.properties.isEmojiPresentation || c.unicodeScalars.count > 1 ? t : nil
    }
}
