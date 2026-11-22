import Foundation

/// The Pinned section mixes folders and tabs in any order, as in Arc. Folders and tabs live in separate lists, so the
/// order between them is kept on its own: `order` lists ids, and inside one container (a folder, or the top of the
/// section) siblings follow it. Siblings it doesn't list come after the listed ones, folders before tabs, each in
/// their list's order (how the section looked before folders and tabs could mix).
enum PinnedOrder {
    enum Item: Equatable {
        case folder(UUID), tab(UUID)
        var id: UUID { switch self { case .folder(let i), .tab(let i): return i } }
    }

    /// Position of each id in `order` (its first occurrence).
    static func rank(_ order: [UUID]) -> [UUID: Int] {
        var r: [UUID: Int] = [:]
        for (i, id) in order.enumerated() where r[id] == nil { r[id] = i }
        return r
    }

    /// A container's children in shown order, from its folders and its tabs (each in list order).
    static func children(folders: [UUID], tabs: [UUID], rank: [UUID: Int]) -> [Item] {
        let items = folders.map(Item.folder) + tabs.map(Item.tab)
        return items.enumerated().sorted { a, b in
            switch (rank[a.element.id], rank[b.element.id]) {
            case let (x?, y?): return x < y
            case (.some, nil): return true
            case (nil, .some): return false
            case (nil, nil): return a.offset < b.offset
            }
        }.map(\.element)
    }

    /// `order` after putting `id` among `siblings` (the container's children in shown order) just before `before`, or
    /// last when `before` is nil or isn't one of them. Only the order inside this container changes.
    static func placing(_ id: UUID, among siblings: [UUID], before: UUID?, in order: [UUID]) -> [UUID] {
        placing([id], among: siblings, before: before, in: order)
    }

    /// The same for several ids that move together, in the order given (the tabs of a split).
    static func placing(_ ids: [UUID], among siblings: [UUID], before: UUID?, in order: [UUID]) -> [UUID] {
        let moving = Set(ids)
        var line = siblings.filter { !moving.contains($0) }
        line.insert(contentsOf: ids, at: before.flatMap { b in line.firstIndex(of: b) } ?? line.endIndex)
        let moved = Set(line)
        return order.filter { !moved.contains($0) } + line
    }

    /// `current` with the `fresh` ids put where `source` (another browser's order, an import) has them: each one right
    /// after the nearest id before it in `source` that's already in the line, else just before the nearest one after
    /// it, else at the end. The other ids keep their order; fresh ids missing from `current` are left out.
    static func adopting<ID: Hashable>(_ source: [ID], fresh: Set<ID>, in current: [ID]) -> [ID] {
        let present = Set(current)
        var line = current.filter { !fresh.contains($0) }
        var placed = Set(line)
        for (i, id) in source.enumerated() where fresh.contains(id) && present.contains(id) && !placed.contains(id) {
            var at = line.endIndex
            if let before = source[..<i].reversed().first(where: placed.contains), let k = line.firstIndex(of: before) {
                at = k + 1
            } else if let after = source[(i + 1)...].first(where: placed.contains), let k = line.firstIndex(of: after) {
                at = k
            }
            line.insert(id, at: at)
            placed.insert(id)
        }
        // Fresh ids `source` doesn't list stay, at the end, in their order.
        for id in current where !placed.contains(id) { line.append(id); placed.insert(id) }
        return line
    }

    /// `order` re-sorted where synced positions are known: ids with a position take the slots such ids hold, in
    /// position order; the rest keep their places. Ids with a position that `order` lacks join at the end first.
    static func merging(synced positions: [UUID: Double], into order: [UUID]) -> [UUID] {
        var seen = Set(order)
        var all = order
        for (id, _) in positions.sorted(by: { $0.value < $1.value }) where !seen.contains(id) { all.append(id); seen.insert(id) }
        let slots = all.indices.filter { positions[all[$0]] != nil }
        let ranked = slots.map { all[$0] }.enumerated()
            .sorted { (positions[$0.element]!, $0.offset) < (positions[$1.element]!, $1.offset) }.map(\.element)
        for (slot, id) in zip(slots, ranked) { all[slot] = id }
        return all
    }
}

/// Where a drag over a sidebar row would land, from the pointer's height in the row.
enum SidebarDropZone: Equatable {
    case before, middle, after

    /// The top and bottom `edge` fractions of the row are before and after; the band between is the middle (split
    /// with a tab, or into a folder). Without a middle the row splits in half.
    static func at(y: CGFloat, height: CGFloat, hasMiddle: Bool, edge: CGFloat = 0.3) -> SidebarDropZone {
        guard height > 1 else { return .before }
        if !hasMiddle { return y < height / 2 ? .before : .after }
        if y < height * edge { return .before }
        if y > height * (1 - edge) { return .after }
        return .middle
    }

    /// Whether a folder's row has a middle ("into") band. An open folder with tabs shows them right under it, so its
    /// lower half leads to the top of them instead; "into" there put the drop at the end of the folder.
    static func folderTakesMiddle(open: Bool, hasChildren: Bool) -> Bool { !(open && hasChildren) }
}
