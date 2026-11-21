import AppKit

/// Several sidebar tabs selected at once (Arc, Finder): ⌘-click adds or takes away a tab, ⇧-click selects the run of rows
/// from the anchor to the clicked one, a plain click goes back to one tab (the active one). The rows are `units`: a tab,
/// or a split shown as one pill (all its tabs, selected together).
///
/// Empty means "just the active tab", which is what the sidebar shows without a selection. A selection that comes down to
/// the active tab alone is emptied too, so the active row is never painted twice (active and selected).
struct SidebarSelection: Equatable {
    enum Click: Equatable { case plain, toggle, range }

    /// The selected tabs, or empty (never the active tab alone).
    private(set) var ids: Set<UUID> = []
    /// Where a ⇧-click range starts: the last ⌘-clicked row. Without a selection the active tab is the anchor.
    private(set) var anchor: UUID?
    /// What was selected before the current anchor's range, which a ⇧-click keeps (Finder: ⌘-click a few, ⇧-click a
    /// run, ⇧-click a different end: the run changes, the others stay).
    private var base: Set<UUID> = []

    var isEmpty: Bool { ids.isEmpty }
    func contains(_ id: UUID) -> Bool { ids.contains(id) }

    /// A click's kind from the keys held: ⇧ wins over ⌘ (⇧⌘-click extends, as in Finder).
    static func click(for flags: NSEvent.ModifierFlags) -> Click {
        if flags.contains(.shift) { return .range }
        if flags.contains(.command) { return .toggle }
        return .plain
    }

    /// The click's kind from the event being handled now (a tap gesture has no event of its own).
    @MainActor static var currentClick: Click { click(for: NSApp.currentEvent?.modifierFlags ?? []) }

    /// The unit that holds `id`.
    static func unit(of id: UUID, in units: [[UUID]]) -> [UUID]? { units.first { $0.contains(id) } }

    /// Apply a click on the row holding `id`. `active` is the active tab (the selection when there is none).
    mutating func click(_ id: UUID, _ kind: Click, units: [[UUID]], active: UUID?) {
        guard kind != .plain, let clicked = Self.unit(of: id, in: units) else { clear(); return }
        let implicit = active.flatMap { Self.unit(of: $0, in: units) } ?? []
        switch kind {
        case .plain: break
        case .toggle:
            var now = ids.isEmpty ? Set(implicit) : ids
            if clicked.allSatisfy(now.contains) { now.subtract(clicked); base = now } else { base = now; now.formUnion(clicked) }
            ids = now
            anchor = id
        case .range:
            let from = (ids.isEmpty ? nil : anchor.flatMap { a in Self.unit(of: a, in: units) }) ?? (implicit.isEmpty ? clicked : implicit)
            if ids.isEmpty { base = []; anchor = from.first }
            guard let i = units.firstIndex(of: from), let j = units.firstIndex(of: clicked) else { return }
            ids = base.union(units[min(i, j)...max(i, j)].flatMap { $0 })
        }
        normalize(units: units, active: active)
    }

    mutating func clear() { ids = []; base = []; anchor = nil }

    /// Forget tabs that aren't rows any more (closed, moved to another Space, into a closed folder or the Favorites).
    mutating func prune(units: [[UUID]], active: UUID?) {
        let shown = Set(units.joined())
        guard !ids.isSubset(of: shown) || !base.isSubset(of: shown) else { return }
        ids.formIntersection(shown); base.formIntersection(shown)
        if let a = anchor, !shown.contains(a) { anchor = nil }
        normalize(units: units, active: active)
    }

    /// Nothing, or the active tab's row alone, isn't a selection.
    private mutating func normalize(units: [[UUID]], active: UUID?) {
        let touched = units.filter { $0.contains(where: ids.contains) }
        if touched.isEmpty || (touched.count == 1 && active.map(touched[0].contains) == true) { ids = []; base = [] }
    }

    /// How many rows (a split counts once) the selection holds.
    func rowCount(units: [[UUID]]) -> Int { units.filter { $0.contains(where: ids.contains) }.count }

    /// The selected tabs in the order the sidebar shows them.
    func ordered(units: [[UUID]]) -> [UUID] { units.joined().filter(ids.contains) }
}

/// Where a move of several sidebar tabs lands.
enum SidebarDestination: Equatable {
    /// Inside `parent` of the Pinned section (nil: its top level), just before `before` (nil: last).
    case pinned(parent: UUID?, before: UUID?)
    /// Today, just before `before` (nil: last).
    case today(before: UUID?)
    /// The Favorites grid, at its end.
    case favorites
}

enum MultiMove {
    /// `line` with `moving` (in the order given) put just before `before`, or at the end when that's nil. When `before`
    /// is itself one of the moving ids (the drop was on a selected row), they land before the first row after it that
    /// stays. Ids of `moving` that aren't in `line` join it; the rest of the line keeps its order.
    static func line<ID: Hashable>(_ line: [ID], moving: [ID], before: ID?) -> [ID] {
        let set = Set(moving)
        let anchor = resolve(before, in: line, moving: set)
        var out = line.filter { !set.contains($0) }
        out.insert(contentsOf: moving, at: anchor.flatMap { out.firstIndex(of: $0) } ?? out.endIndex)
        return out
    }

    /// The row a drop "before `before`" lands in front of, once the moving rows are taken out: `before` itself, or the
    /// first row after it that isn't moving (nil: the end).
    static func resolve<ID: Hashable>(_ before: ID?, in line: [ID], moving: Set<ID>) -> ID? {
        guard let before else { return nil }
        guard moving.contains(before) else { return before }
        guard let i = line.firstIndex(of: before) else { return nil }
        return line[(i + 1)...].first { !moving.contains($0) }
    }
}
