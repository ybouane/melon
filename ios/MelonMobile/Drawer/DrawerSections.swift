import Foundation
import MelonKit

/// A synced Space's sidebar as the drawer shows it, mirroring the desktop's SidebarView: favorites, the Pinned section,
/// then Tabs with (nested) folders. A split group is ONE row, placed where its first view sits.
struct DrawerSections {
    indirect enum Row: Identifiable, Hashable {
        case tab(SyncedTab)
        case split(SplitLayout, leaves: [SyncedTab])
        case folder(SyncedFolder, children: [Row])

        var id: String {
            switch self {
            case .tab(let t): "tab-\(t.id)"
            case .split(let s, _): "split-\(s.id)"
            case .folder(let f, _): "folder-\(f.id)"
            }
        }

        /// The tab ids this row stands for (a folder: none of its own).
        var tabIds: [String] {
            switch self {
            case .tab(let t): [t.id]
            case .split(_, let leaves): leaves.map(\.id)
            case .folder: []
            }
        }
    }

    var favorites: [SyncedTab] = []
    var pinned: [Row] = []
    var tabs: [Row] = []
    /// Rows a user would count as tabs (a split group is one).
    var rowCount = 0

    /// One positioned entry before it's placed into a section/folder.
    private struct Entry {
        var row: Row
        var order: Double
        var folderId: String?
        var listPinned: Bool
        var favorite: Bool
    }

    @MainActor
    static func build(directory: any SpaceDirectory, spaceId: String) -> DrawerSections {
        let all = directory.tabs(in: spaceId)
        var entries: [Entry] = []
        var seenSplits = Set<String>()
        for tab in all {
            if let layout = directory.split(of: tab) {
                guard seenSplits.insert(layout.id).inserted else { continue }
                let leaves = directory.leaves(of: layout)
                guard leaves.count > 1 else {
                    // A split that lost all but one view reads as a plain tab.
                    if let only = leaves.first { entries.append(Entry(row: .tab(only), order: only.order, folderId: only.folderId, listPinned: only.listPinned, favorite: false)) }
                    continue
                }
                let first = leaves.min { $0.order < $1.order } ?? leaves[0]
                entries.append(Entry(row: .split(layout, leaves: leaves), order: first.order, folderId: first.folderId,
                                     listPinned: leaves.contains(where: \.listPinned), favorite: false))
            } else {
                entries.append(Entry(row: .tab(tab), order: tab.order, folderId: tab.folderId, listPinned: tab.listPinned,
                                     favorite: tab.pinned && !tab.listPinned))
            }
        }

        var s = DrawerSections()
        s.favorites = entries.filter(\.favorite).compactMap { if case .tab(let t) = $0.row { t } else { nil } }
        s.pinned = entries.filter { $0.listPinned && !$0.favorite }.sorted { $0.order < $1.order }.map(\.row)
        let loose = entries.filter { !$0.listPinned && !$0.favorite }

        let folders = directory.folders(in: spaceId)
        let folderIds = Set(folders.map(\.id))
        func rows(in folderId: String?, depth: Int) -> [Row] {
            let childFolders = folders.filter { f in
                folderId == nil ? (f.parentId == nil || !folderIds.contains(f.parentId!)) : f.parentId == folderId
            }
            var items: [(Double, Row)] = childFolders.map { f in
                (f.order, .folder(f, children: depth < 8 ? rows(in: f.id, depth: depth + 1) : []))
            }
            items += loose.filter { e in
                folderId == nil ? (e.folderId == nil || !folderIds.contains(e.folderId!)) : e.folderId == folderId
            }.map { ($0.order, $0.row) }
            return items.sorted { $0.0 < $1.0 }.map(\.1)
        }
        s.tabs = rows(in: nil, depth: 0)
        s.rowCount = entries.count
        return s
    }
}
