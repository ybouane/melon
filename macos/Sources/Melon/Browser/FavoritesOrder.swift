import Foundation

/// The order of the Favorites grid, as pure functions over ids so every path that changes it is unit-tested
/// (FavoritesOrderTests).
///
/// The model keeps one tab list for every Space and section; a Space's Favorites show in the order they sit in it, with
/// other tabs (Today, other Spaces) anywhere between them. So reordering Favorites only ever permutes the slots
/// Favorites already hold: nothing else in the list moves, and nothing else changes order.
enum FavoritesOrder {
    /// `all` with the members of a group (the ids in `members`) put in `order`, in the slots the group already holds.
    /// Members `order` leaves out keep their order, after the ones it lists; ids in `order` that aren't members are
    /// ignored.
    static func placing<ID: Hashable>(_ order: [ID], in all: [ID], members: Set<ID>) -> [ID] {
        var seen = Set<ID>()
        let listed = order.filter { members.contains($0) && seen.insert($0).inserted }
        let rest = all.filter { members.contains($0) && !seen.contains($0) }
        var next = (listed + rest).makeIterator()
        return all.map { members.contains($0) ? next.next()! : $0 }
    }

    /// `all` with `id` moved to just after the last member of its group (a new Favorite joins at the end of the grid).
    /// Unchanged when the group has no other member, so the tab keeps its place in the list.
    static func appending<ID: Hashable>(_ id: ID, in all: [ID], members: Set<ID>) -> [ID] {
        guard let last = all.lastIndex(where: { $0 != id && members.contains($0) }), let from = all.firstIndex(of: id) else { return all }
        if from > last { return all }
        var out = all
        out.remove(at: from)
        out.insert(id, at: last)          // `last` shifted down by one with the removal: this is just after it
        return out
    }

    /// What the grid shows: the drag's preview order while there is one, else the model's. Tabs closed meanwhile drop
    /// out; tabs that became Favorites meanwhile (another device, a drop) show at their model place, after the ones the
    /// preview has.
    static func shown(model: [UUID], preview: [UUID]?) -> [UUID] {
        guard let preview else { return model }
        let here = Set(model)
        let kept = preview.filter(here.contains)
        let keptSet = Set(kept)
        return kept + model.filter { !keptSet.contains($0) }
    }

    /// Re-sort ids by synced positions within their groups only (a group: one Space's Favorites, its Today, one container
    /// of its Pinned section). Ids with a position take the slots their group's positioned ids hold, in position order,
    /// ties by `tie` (the record id, as Melon Mobile breaks them, so every device shows a tie the same way round); ids
    /// without one keep their place. Nothing moves across groups, so values from different groups never interact.
    static func sortedInGroups<ID: Hashable>(_ ids: [ID], group: (ID) -> AnyHashable, value: (ID) -> Double?,
                                             tie: (ID) -> String) -> [ID] {
        var slots: [AnyHashable: [Int]] = [:], keys: [AnyHashable] = []
        for (i, id) in ids.enumerated() where value(id) != nil {
            let g = group(id)
            if slots[g] == nil { keys.append(g) }
            slots[g, default: []].append(i)
        }
        var out = ids
        for g in keys {
            let s = slots[g]!
            let ranked = s.map { ids[$0] }.sorted { a, b in
                let va = value(a)!, vb = value(b)!
                return va != vb ? va < vb : tie(a) < tie(b)
            }
            for (slot, id) in zip(s, ranked) { out[slot] = id }
        }
        return out
    }
}

/// A Favorite being dragged inside the grid, Arc style: the tiles make room live as it passes over them. The move is a
/// preview only; the model takes the order once, on drop (`order`, exactly what the grid showed), and a drag that
/// ends anywhere else leaves the model as it was. So nothing is saved or synced mid-drag, a sync pull mid-drag can't
/// make tiles jump, and a cancelled drag (⎋, a drop outside the grid) puts nothing back because nothing moved.
struct FavoritesReorder: Equatable {
    let dragged: UUID
    /// The grid's order when the drag came over it.
    let original: [UUID]
    /// The order the grid shows now.
    private(set) var order: [UUID]

    init?(dragged: UUID, order: [UUID]) {
        guard order.contains(dragged) else { return nil }
        self.dragged = dragged; self.original = order; self.order = order
    }

    var moved: Bool { order != original }

    /// The pointer is over `target`'s tile: the dragged tile takes its place. Returns whether anything moved.
    @discardableResult
    mutating func hover(_ target: UUID) -> Bool {
        guard case .some(let before) = FavoritesDrop.liveMove(dragged, over: target, in: order) else { return false }
        var line = order.filter { $0 != dragged }
        line.insert(dragged, at: before.flatMap { line.firstIndex(of: $0) } ?? line.endIndex)
        guard line != order else { return false }
        order = line
        return true
    }
}

/// Where a drop on the Favorites grid lands. Pure, so the index math is unit-tested.
enum FavoritesDrop {
    /// A tile's left half puts the dropped tab before it, the right half after it.
    static func after(x: CGFloat, width: CGFloat) -> Bool { width > 0 && x >= width / 2 }

    /// The tab a drop on `target` goes before (nil: the end), skipping the tabs being moved.
    static func before(_ target: UUID, after: Bool, in order: [UUID], moving: Set<UUID>) -> UUID? {
        guard after else { return moving.contains(target) ? next(after: target, in: order, moving: moving) : target }
        return next(after: target, in: order, moving: moving)
    }

    /// Live reorder of a Favorite dragged over `target`: the tab it moves before (`.some(nil)`: the end), or nil when
    /// nothing moves. Moving forward lands after the target, moving back before it, so the dragged tile takes the
    /// target's place and the pointer ends up over the dragged tile itself (no ping-pong between two tiles).
    static func liveMove(_ dragged: UUID, over target: UUID, in order: [UUID]) -> UUID?? {
        guard dragged != target, let from = order.firstIndex(of: dragged), let to = order.firstIndex(of: target) else { return nil }
        if from < to { return .some(to + 1 < order.count ? order[to + 1] : nil) }
        return .some(target)
    }

    private static func next(after target: UUID, in order: [UUID], moving: Set<UUID>) -> UUID? {
        guard let i = order.firstIndex(of: target) else { return nil }
        return order[(i + 1)...].first { !moving.contains($0) }
    }
}

extension FavoritesReorder {
    /// The pointer is over the grid's `index`th tile (as the grid shows it now).
    @discardableResult
    mutating func hover(at index: Int) -> Bool {
        guard order.indices.contains(index) else { return false }
        return hover(order[index])
    }

    /// The model's Favorites changed mid-drag (a tab closed, a sync brought one): the preview keeps its order for the
    /// tabs still there, new ones join at the end. Nil when the dragged tab is no longer a Favorite.
    func reconciled(with model: [UUID]) -> FavoritesReorder? {
        guard model.contains(dragged) else { return nil }
        var r = self
        r.order = FavoritesOrder.shown(model: model, preview: order)
        return r
    }
}

/// The Favorites grid's layout, for which tile a point is over. Cells are all the same size and fill the grid with no
/// gaps (each carries half the spacing on every side), so the tile under the pointer is pure arithmetic on where the
/// pointer is — not on which cell view last reported an entry, which while the tiles slide to their new places could
/// be a tile passing under the pointer, moving the dragged one back (tiles bouncing between two places).
struct FavoritesGridGeometry: Equatable {
    var columns: Int
    var count: Int
    var width: CGFloat
    var rowHeight: CGFloat

    var cellWidth: CGFloat { columns > 0 ? width / CGFloat(columns) : 0 }

    /// The index of the tile under `p` (the grid's own coordinates). A point in the last row past its last tile, or below
    /// the grid, is the last tile; above or left of it, the first row or column.
    func index(at p: CGPoint) -> Int? {
        guard count > 0, columns > 0, cellWidth > 0, rowHeight > 0 else { return nil }
        let col = min(columns - 1, max(0, Int((p.x / cellWidth).rounded(.down))))
        let row = max(0, Int((p.y / rowHeight).rounded(.down)))
        return min(count - 1, row * columns + col)
    }

    /// Whether `p` is over the right half of its tile (a drop there goes after it). Past the last tile: after it.
    func after(at p: CGPoint) -> Bool {
        guard let i = index(at: p) else { return false }
        let col = min(columns - 1, max(0, Int((p.x / cellWidth).rounded(.down))))
        let row = max(0, Int((p.y / rowHeight).rounded(.down)))
        if row * columns + col > i { return true }
        return FavoritesDrop.after(x: p.x - CGFloat(i % columns) * cellWidth, width: cellWidth)
    }
}
