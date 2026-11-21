import Foundation

/// A synced Space's sidebar laid out as the desktop's SidebarView shows it: the Favorites, the Pinned section (folders,
/// nested, and pinned tabs mixed in one order, as in Arc), then Today. A split group is ONE row, placed where its first
/// view sits. Orders come from the records' `order` values, which the desktop writes top to bottom in that layout.
public struct SpaceSidebar: Equatable, Sendable {
    public indirect enum Row: Identifiable, Hashable, Sendable {
        case tab(SyncedTab)
        case split(SplitLayout, leaves: [SyncedTab])
        case folder(SyncedFolder, children: [Row])

        public var id: String {
            switch self {
            case .tab(let t): "tab-\(t.id)"
            case .split(let s, _): "split-\(s.id)"
            case .folder(let f, _): "folder-\(f.id)"
            }
        }

        /// The tab ids this row stands for (a folder: none of its own).
        public var tabIds: [String] {
            switch self {
            case .tab(let t): [t.id]
            case .split(_, let leaves): leaves.map(\.id)
            case .folder: []
            }
        }
    }

    public var favorites: [SyncedTab] = []
    /// The Pinned section: top-level folders and pinned tabs, in one order.
    public var pinned: [Row] = []
    /// Today: the Space's other tabs.
    public var tabs: [Row] = []
    /// Rows a user would count as tabs (a split group is one).
    public var rowCount = 0

    /// Single tabs in the order the drawer shows them: Favorites, the Pinned section (folders' tabs in place, nested
    /// folders included), then Today. Split groups are left out (they open as a split, not by swiping).
    public var tabsInDisplayOrder: [SyncedTab] {
        func walk(_ rows: [Row]) -> [SyncedTab] {
            rows.flatMap { r -> [SyncedTab] in
                switch r {
                case .tab(let t): [t]
                case .split: []
                case .folder(_, let children): walk(children)
                }
            }
        }
        return favorites + walk(pinned) + walk(tabs)
    }

    public init() {}

    /// One positioned entry before it's placed into a section/folder.
    private struct Entry {
        var row: Row
        var order: Double
        var folderId: String?
        var listPinned: Bool
        var favorite: Bool
    }

    /// `tabs` and `folders` are one Space's. `split` gives a tab's split group, `leaves` a group's tabs in layout order.
    public static func build(tabs all: [SyncedTab], folders: [SyncedFolder], split: (SyncedTab) -> SplitLayout?,
                             leaves: (SplitLayout) -> [SyncedTab]) -> SpaceSidebar {
        var entries: [Entry] = []
        var seenSplits = Set<String>()
        for tab in all {
            if let layout = split(tab) {
                guard seenSplits.insert(layout.id).inserted else { continue }
                let views = leaves(layout)
                guard views.count > 1 else {
                    // A split that lost all but one view reads as a plain tab.
                    if let only = views.first {
                        entries.append(Entry(row: .tab(only), order: only.order, folderId: only.folderId, listPinned: only.listPinned,
                                             favorite: false))
                    }
                    continue
                }
                let first = views.min { $0.order < $1.order } ?? views[0]
                entries.append(Entry(row: .split(layout, leaves: views), order: first.order, folderId: first.folderId,
                                     listPinned: views.contains(where: \.listPinned), favorite: false))
            } else {
                entries.append(Entry(row: .tab(tab), order: tab.order, folderId: tab.folderId, listPinned: tab.listPinned,
                                     favorite: tab.pinned && !tab.listPinned))
            }
        }

        let folderIds = Set(folders.map(\.id))
        /// Sorted by order; equal orders keep the order they came in.
        func ordered(_ items: [(Double, Row)]) -> [Row] {
            items.enumerated().sorted { ($0.element.0, $0.offset) < ($1.element.0, $1.offset) }.map(\.element.1)
        }
        // As on the desktop: a tab is in the Pinned section when it sits in a folder (that's here) or is pinned at its
        // top level; every folder is in the Pinned section; everything else is Today.
        let inFolder = { (e: Entry) in e.folderId.map(folderIds.contains) ?? false }
        let rest = entries.filter { !$0.favorite }
        func pinnedRows(in folderId: String?, depth: Int) -> [Row] {
            let childFolders = folders.filter { f in
                folderId == nil ? (f.parentId.map { !folderIds.contains($0) } ?? true) : f.parentId == folderId
            }
            var items: [(Double, Row)] = childFolders.map { f in
                (f.order, .folder(f, children: depth < 24 ? pinnedRows(in: f.id, depth: depth + 1) : []))
            }
            items += rest.filter { e in folderId == nil ? (!inFolder(e) && e.listPinned) : e.folderId == folderId }
                .map { ($0.order, $0.row) }
            return ordered(items)
        }

        var s = SpaceSidebar()
        s.favorites = ordered(entries.filter(\.favorite).map { ($0.order, $0.row) }).compactMap { if case .tab(let t) = $0 { t } else { nil } }
        s.pinned = pinnedRows(in: nil, depth: 0)
        s.tabs = ordered(rest.filter { !inFolder($0) && !$0.listPinned }.map { ($0.order, $0.row) })
        s.rowCount = entries.count
        return s
    }
}
