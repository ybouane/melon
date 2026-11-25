import Foundation

/// Which edge of a pane a dropped tab lands on (decides the new split's axis + child order).
enum PaneEdge { case left, right, top, bottom }

/// A node in a pane LAYOUT TREE (binary-space-partition style), the structure behind flexible splits.
/// A node is either a LEAF (one tab) or a SPLIT (an axis + ordered children + relative fractions). This
/// supports columns, rows, AND arbitrary nested grids — e.g. `A B / C B` is
/// `split(.horizontal, [split(.vertical, [A, C]), B])`. Reference type so a live divider drag can mutate
/// `fractions` in place; structural edits (split/remove) rebuild via the helpers below.
@MainActor
final class PaneNode {
    var tabId: UUID?                 // non-nil ⇒ leaf
    var axis: SplitAxis              // meaningful for splits
    var children: [PaneNode]
    var fractions: [CGFloat]         // parallel to children, sums to ~1

    var isLeaf: Bool { tabId != nil }

    /// Hard limits on a split layout (premium grids stay legible — Arc tops out around the same):
    /// at most 4 panes along any one axis (≤4 columns / ≤4 rows per split node) and at most 3 levels of
    /// nesting. `splitInserting`/`canInsert` enforce these so a drag never builds an unreadable grid.
    static let maxPanesPerAxis = 4
    static let maxDepth = 3

    /// Levels of nesting: a leaf is 0, a flat row/column is 1, `A B / C B` is 2, the deepest test grid is 3.
    var depth: Int {
        guard tabId == nil else { return 0 }
        return 1 + (children.map(\.depth).max() ?? 0)
    }
    /// The widest split anywhere in the tree (most children of any one split node) — the "columns OR rows".
    var widestSplit: Int {
        guard tabId == nil else { return 0 }
        return max(children.count, children.map(\.widestSplit).max() ?? 0)
    }
    /// Within both hard limits (≤4 per axis, ≤3 deep)?
    var withinLimits: Bool { depth <= PaneNode.maxDepth && widestSplit <= PaneNode.maxPanesPerAxis }

    init(leaf id: UUID) { tabId = id; axis = .horizontal; children = []; fractions = [] }
    init(axis: SplitAxis, children: [PaneNode], fractions: [CGFloat]) {
        tabId = nil; self.axis = axis; self.children = children
        self.fractions = PaneNode.normalized(fractions, count: children.count)
    }

    /// All leaf tab ids, left-to-right / top-to-bottom (display order — drives the flat pane list).
    var leaves: [UUID] {
        guard let id = tabId else { return children.flatMap { $0.leaves } }
        return [id]
    }
    func contains(_ id: UUID) -> Bool { leaves.contains(id) }

    /// Compact debug string, e.g. `split(h,[split(v,[A,C]),B])` — for verifying grid structure in logs.
    func describe(_ label: (UUID) -> String = { String($0.uuidString.prefix(1)) }) -> String {
        if let id = tabId { return label(id) }
        let kids = children.map { $0.describe(label) }.joined(separator: ",")
        return "split(\(axis == .horizontal ? "h" : "v"),[\(kids)])"
    }

    func deepCopy() -> PaneNode {
        if let id = tabId { return PaneNode(leaf: id) }
        return PaneNode(axis: axis, children: children.map { $0.deepCopy() }, fractions: fractions)
    }

    /// The same grid turned a quarter: every split's axis swapped (columns become rows and rows columns), sizes kept.
    func transposed() -> PaneNode {
        if let id = tabId { return PaneNode(leaf: id) }
        return PaneNode(axis: axis == .horizontal ? .vertical : .horizontal, children: children.map { $0.transposed() },
                        fractions: fractions)
    }

    /// The same grid with each pane's tab swapped for `map[tab]` (a duplicated split's new tabs); nil if one is missing.
    func remapped(_ map: [UUID: UUID]) -> PaneNode? {
        if let id = tabId { return map[id].map { PaneNode(leaf: $0) } }
        let kids = children.compactMap { $0.remapped(map) }
        guard kids.count == children.count else { return nil }
        return PaneNode(axis: axis, children: kids, fractions: fractions)
    }

    // MARK: Builders / structural edits (return the NEW root; trees are small so we rebuild freely)

    /// A flat 1-D split (or a single leaf) — the legacy "row/column of N panes" shape.
    static func flat(_ ids: [UUID], axis: SplitAxis, fractions: [CGFloat] = []) -> PaneNode? {
        guard !ids.isEmpty else { return nil }
        if ids.count == 1 { return PaneNode(leaf: ids[0]) }
        return PaneNode(axis: axis, children: ids.map { PaneNode(leaf: $0) },
                        fractions: normalized(fractions, count: ids.count))
    }

    /// Replace the leaf `target` with a 2-pane split that places `newId` on `edge` (the drag-to-split op).
    /// Returns the (possibly new) root. No-op if `target` isn't found.
    func splittingLeaf(_ target: UUID, with newId: UUID, edge: PaneEdge) -> PaneNode {
        if let id = tabId {
            guard id == target else { return self }
            let ax: SplitAxis = (edge == .left || edge == .right) ? .horizontal : .vertical
            let order: [PaneNode] = (edge == .left || edge == .top)
                ? [PaneNode(leaf: newId), PaneNode(leaf: target)]
                : [PaneNode(leaf: target), PaneNode(leaf: newId)]
            return PaneNode(axis: ax, children: order, fractions: [0.5, 0.5])
        }
        return PaneNode(axis: axis, children: children.map { $0.splittingLeaf(target, with: newId, edge: edge) },
                        fractions: fractions)
    }

    /// Insert `newId` next to leaf `target` on `edge`, preferring a FLAT grid: if `target`'s parent split
    /// already runs along the drop axis, the new pane joins it as a sibling (a 3rd/4th column or row) rather
    /// than nesting a fresh 2-pane split — so `A|B`, drop-right-of-B → `A|B|new` (flat), not `A|[B|new]`
    /// (nested). Only nests (deepening the tree) when the axes differ. Returns the new root.
    func splitInserting(_ target: UUID, with newId: UUID, edge: PaneEdge) -> PaneNode {
        let newAxis: SplitAxis = (edge == .left || edge == .right) ? .horizontal : .vertical
        let before = (edge == .left || edge == .top)
        // A bare leaf root has no parent to merge into → make the 2-pane split here.
        if let id = tabId {
            guard id == target else { return self }
            let pair = before ? [PaneNode(leaf: newId), PaneNode(leaf: target)]
                              : [PaneNode(leaf: target), PaneNode(leaf: newId)]
            return PaneNode(axis: newAxis, children: pair, fractions: [0.5, 0.5])
        }
        // A split node: if `target` is a DIRECT child leaf, decide here (merge vs nest) where we can see the
        // parent axis. Otherwise recurse into the subtree that contains it.
        if let idx = children.firstIndex(where: { $0.tabId == target }) {
            var kids = children
            if axis == newAxis {                              // same axis → flat sibling insert (re-equalize)
                kids.insert(PaneNode(leaf: newId), at: before ? idx : idx + 1)
                return PaneNode(axis: axis, children: kids, fractions: [])
            }
            let pair = before ? [PaneNode(leaf: newId), PaneNode(leaf: target)]   // cross axis → nest a 2-pane
                              : [PaneNode(leaf: target), PaneNode(leaf: newId)]
            kids[idx] = PaneNode(axis: newAxis, children: pair, fractions: [0.5, 0.5])
            return PaneNode(axis: axis, children: kids, fractions: fractions)
        }
        return PaneNode(axis: axis, children: children.map { $0.splitInserting(target, with: newId, edge: edge) },
                        fractions: fractions)
    }

    /// Append `newId` as a sibling at the end of the ROOT split along `axis` (or make a 2-pane split with
    /// the single existing leaf). Used by the simple "split with current" / append-at-index path.
    static func appending(_ newId: UUID, to root: PaneNode?, axis: SplitAxis, at index: Int? = nil) -> PaneNode {
        guard let root else { return PaneNode(leaf: newId) }
        if root.isLeaf {
            let i = (index ?? 1)
            let kids = i <= 0 ? [PaneNode(leaf: newId), root] : [root, PaneNode(leaf: newId)]
            return PaneNode(axis: axis, children: kids, fractions: [0.5, 0.5])
        }
        if root.axis == axis {
            var kids = root.children
            let i = max(0, min(index ?? kids.count, kids.count))
            kids.insert(PaneNode(leaf: newId), at: i)
            return PaneNode(axis: axis, children: kids, fractions: [])   // re-equalize on count change
        }
        // Root runs the other way → wrap it so the new pane shares the requested axis.
        let kids = (index ?? 1) <= 0 ? [PaneNode(leaf: newId), root] : [root, PaneNode(leaf: newId)]
        return PaneNode(axis: axis, children: kids, fractions: [0.5, 0.5])
    }

    /// Collapse redundant SAME-AXIS nesting: a split whose child runs along the SAME axis is spliced into
    /// the parent (the grandchildren become direct children, their fractions scaled by the child's share).
    /// The visual layout is identical, but every straight "line" of panes becomes ONE split node — so
    /// `widestSplit`/`depth` count true columns/rows and the 4-per-axis / depth-3 limits actually bite
    /// (without this, `split(h,[split(h,[A,B]),C])` reads as a 2-wide node yet shows 3 columns). Idempotent.
    func flattened() -> PaneNode {
        guard tabId == nil else { return self }
        let fr = PaneNode.normalized(fractions, count: children.count)
        var kids: [PaneNode] = []
        var fracs: [CGFloat] = []
        for (i, child) in children.enumerated() {
            let f = child.flattened()
            if f.tabId == nil, f.axis == axis {                       // same axis → splice grandchildren in
                let cf = PaneNode.normalized(f.fractions, count: f.children.count)
                for (j, gk) in f.children.enumerated() { kids.append(gk); fracs.append(fr[i] * cf[j]) }
            } else {
                kids.append(f); fracs.append(fr[i])
            }
        }
        if kids.count == 1 { return kids[0] }
        return PaneNode(axis: axis, children: kids, fractions: fracs)
    }

    /// Remove leaf `id`, collapsing any split left with a single child. Returns the new root (nil if empty).
    func removing(_ id: UUID) -> PaneNode? {
        if let leaf = tabId { return leaf == id ? nil : self }
        var keptKids: [PaneNode] = []
        var keptFr: [CGFloat] = []
        for (i, child) in children.enumerated() {
            if let r = child.removing(id) { keptKids.append(r); keptFr.append(fractions[indexOr(i)]) }
        }
        if keptKids.isEmpty { return nil }
        if keptKids.count == 1 { return keptKids[0] }                 // collapse single-child split
        return PaneNode(axis: axis, children: keptKids, fractions: PaneNode.normalized(keptFr, count: keptKids.count))
    }
    private func indexOr(_ i: Int) -> Int { i < fractions.count ? i : 0 }

    // MARK: Codable mirror (persistence)

    /// A pure-value mirror for JSON persistence (the class is @MainActor + non-Codable on purpose).
    struct Saved: Codable, Equatable {
        var tab: String?                 // leaf id
        var vertical: Bool?              // split axis
        var children: [Saved]?
        var fractions: [Double]?
    }
    var saved: Saved {
        if let id = tabId { return Saved(tab: id.uuidString, vertical: nil, children: nil, fractions: nil) }
        return Saved(tab: nil, vertical: axis == .vertical, children: children.map { $0.saved },
                     fractions: fractions.map { Double($0) })
    }
    /// Rebuild from `Saved`, dropping any leaf whose tab id isn't in `live` (closed since save).
    static func from(_ s: Saved, live: Set<UUID>) -> PaneNode? {
        if let t = s.tab { return UUID(uuidString: t).flatMap { live.contains($0) ? PaneNode(leaf: $0) : nil } }
        let kids = (s.children ?? []).compactMap { from($0, live: live) }
        guard !kids.isEmpty else { return nil }
        if kids.count == 1 { return kids[0] }
        return PaneNode(axis: (s.vertical ?? false) ? .vertical : .horizontal, children: kids,
                        fractions: normalized((s.fractions ?? []).map { CGFloat($0) }, count: kids.count))
    }

    // MARK: helpers

    static func normalized(_ fr: [CGFloat], count: Int) -> [CGFloat] {
        guard count > 0 else { return [] }
        if fr.count != count { return Array(repeating: 1.0 / CGFloat(count), count: count) }
        let sum = fr.reduce(0, +)
        guard sum > 0.0001 else { return Array(repeating: 1.0 / CGFloat(count), count: count) }
        return fr.map { $0 / sum }
    }
}
