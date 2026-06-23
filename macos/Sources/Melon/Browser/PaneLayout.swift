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
    struct Saved: Codable {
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
