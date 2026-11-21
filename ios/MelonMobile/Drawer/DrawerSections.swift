import Foundation
import MelonKit

/// A synced Space's sidebar as the drawer shows it, mirroring the desktop's SidebarView: favorites, the Pinned section
/// (folders and pinned tabs mixed, in the desktop's order), then Tabs (Today). The layout itself is MelonKit's
/// `SpaceSidebar` (tested there); this reads it off a directory.
typealias DrawerSections = SpaceSidebar

extension SpaceSidebar {
    @MainActor
    static func build(directory: any SpaceDirectory, spaceId: String) -> SpaceSidebar {
        build(tabs: directory.tabs(in: spaceId), folders: directory.folders(in: spaceId),
              split: { directory.split(of: $0) }, leaves: { directory.leaves(of: $0) })
    }
}
