import Foundation
import Observation
#if canImport(SwiftUI)
import SwiftUI
#endif
import MelonKit

/// The drawer's rules, free of UI, so the Android app's drawer runs the same ones (it links this file).

// MARK: - Space header and menu

extension AppModel {
    /// The line under a Space's name: where it lives.
    func drawerSubtitle(for spaceId: String) -> String {
        guard let space = directory.space(id: spaceId) else {
            return spaceId == Self.privateSpaceId ? L("Not saved or synced") : (ThisDevice.isPad ? (ThisDevice.isApple ? L("On this iPad only") : L("On this tablet only")) : L("On this phone only"))
        }
        return directory.place(of: space).title
    }

    /// The Space's connection; none for a Space with no folder, which has no server to be connected to.
    func drawerStatus(for spaceId: String) -> EnvironmentStatus? {
        directory.space(id: spaceId).flatMap { $0.hasNoFolder ? nil : directory.status(for: spaceId) }
    }

    /// "Connect" / "Reconnect" while the Space's server isn't connected (Space Settings always has it).
    func drawerConnectTitle(for spaceId: String) -> String? {
        guard let space = directory.space(id: spaceId), space.hasServer else { return nil }
        let status = directory.status(for: spaceId)
        switch status {
        case .connected, .connecting, .notShared, .requestingAccess, .waitingForServer: return nil
        default: return EnvironmentStatusText.connectTitle(status)
        }
    }

    func reconnect(spaceId: String) {
        Task {
            await directory.reconnectAll()
            // A Space never connected has no link to re-probe yet: open one.
            _ = try? await directory.session(for: spaceId)
        }
    }

    // MARK: - Rows

    func isShowing(tabId: String) -> Bool { route == .web(.synced(tabId)) || route == .tool(tabId: tabId) }

    /// A synced row's second line.
    func drawerSubtitle(of tab: SyncedTab) -> String? {
        if let url = tab.webURL, HostLocalURL.isHostLocal(url) { return URLInput.display(url) }
        // Phone-only tool tabs sit with the synced ones: say so, or a phone Terminal reads as a duplicate of the Mac's.
        if tab.isPhoneOnly { return (ThisDevice.isPad ? (ThisDevice.isApple ? L("Opened on this iPad") : L("Opened on this tablet")) : L("Opened on this phone")) }
        return nil
    }

    /// Whether a synced row has a ✕ (a tool with no phone view belongs to the computer).
    func drawerCanClose(_ tab: SyncedTab) -> Bool {
        tab.toolKind == nil || tab.isPhoneOnly || tab.toolKind?.hasMobileView != false
    }

    /// The badge of the session an agent tab shows (the one started here, else the desktop's).
    func agentBadge(of tab: SyncedTab) -> AgentBadge {
        guard tab.toolKind == .agents, let run = AgentTabRuns.run(for: tab.id) ?? tab.content.agentRunId else { return AgentBadge() }
        return agentActivity.badge(forThread: run)
    }

    /// A tool tab: a synced one closes on every device, like a web tab; one kept on the phone closes here only.
    func closeSyncedTool(_ tab: SyncedTab) {
        let showing = route == .tool(tabId: tab.id)
        close(.synced(tab.id))
        if showing { goHome() }
    }

    // MARK: - This Phone

    func closeAllPhoneTabs() {
        phone.closeAllTabs()
        if case .web(.phone(let id)) = route, !exists(.phone(id)) { goHome() }
    }

    func archivePhoneTab(id: String) {
        let ref = TabRef.phone(id)
        if currentRef == ref, let tab = phone.tabs.first(where: { $0.id == id }) {
            // Closing the current tab takes it off the list; the Archive still needs it there.
            close(ref)
            phone.reinsert(tab)
        }
        phone.archiveTab(id: id)
        snapshots.remove(id)
    }

    // MARK: - Folders

    /// Forgets this phone's fold choices for folders deleted elsewhere, once the Space's list is known to be current
    /// (never from a cache still loading, which would forget them all).
    func pruneFolds(spaceId: String) {
        guard case .upToDate = directory.syncStatus, directory.space(id: spaceId) != nil else { return }
        folds.prune(spaceId: spaceId, keepingFolders: Set(directory.folders(in: spaceId).map(\.id)))
    }

    /// Fold choices of Spaces that stopped syncing go too, once the list is current.
    func pruneFoldSpaces() {
        if case .upToDate = directory.syncStatus { folds.prune(keepingSpaces: Set(directory.spaces.map(\.id))) }
    }
}

// MARK: - Sliding along the Space selector

/// A finger on the Space selector: sideways travel picks the Space linearly from the one selected when the slide started
/// (`SpaceScrub`), and the lift that ends a slide over another chip isn't a tap on it.
struct SpaceScrubGesture {
    /// The slide in progress (nil before it moved far enough sideways, or for a drag that went up or down instead).
    private var slide: SpaceScrub?
    /// This drag went up or down first: it never becomes a slide.
    private var notASlide = false
    private var slideEndedAt = Date.distantPast

    /// The Space the finger is on now (nil: no change). `dx`, `dy`: travel since the finger went down.
    mutating func changed(dx: Double, dy: Double, ids: [String], selected: String) -> String? {
        if slide == nil {
            guard !notASlide else { return nil }
            if SpaceScrub.begins(dx: dx, dy: dy) {
                slide = SpaceScrub(start: ids.firstIndex(of: selected) ?? 0, count: ids.count)
            } else {
                if abs(dy) >= SpaceScrub.startDistance { notASlide = true }
                return nil
            }
        }
        guard let slide else { return nil }
        // Like paging: swiping left (content moves left) brings in the next Space on the right.
        let i = slide.index(forTravel: -dx)
        guard ids.indices.contains(i), ids[i] != selected else { return nil }
        return ids[i]
    }

    mutating func ended() {
        if slide != nil { slideEndedAt = .now }
        slide = nil
        notASlide = false
    }

    var allowsTap: Bool { slide == nil && Date.now.timeIntervalSince(slideEndedAt) > 0.3 }
}

// MARK: - Reordering

/// Long-press and drag to reorder a synced Space's rows (Favorites, the Pinned section and its folders, Today). A row
/// only moves among its own group; the new place is written as `order` values (`SidebarMove`), so the computers follow.
@Observable @MainActor
final class SidebarDragState {
    struct Row: Equatable {
        var spaceId: String
        var group: SidebarMove.Group
        var id: String
    }
    /// Where the dragged row would land: before or after this row.
    struct Mark: Equatable {
        var row: Row
        var after: Bool
    }
    /// The row picked up last (kept after a cancelled drag; the next one replaces it).
    @ObservationIgnored var dragged: Row?
    var mark: Mark?
}

extension AppModel {
    /// Moves a sidebar row before (or after) another of its group.
    func moveRow(_ moving: String, to target: String, after: Bool, group: SidebarMove.Group, spaceId: String) {
        let rows = DrawerSections.build(directory: directory, spaceId: spaceId).rows(in: group)
        let changes = SidebarMove.changes(rows: rows, moving: moving, target: target, after: after)
        guard !changes.isEmpty else { return }
        withAnimation(.snappy) { directory.reorder(spaceId: spaceId, changes) }
        Haptics.success()
    }

    /// One place up or down within its group (the accessibility actions).
    func stepRow(_ row: SidebarDragState.Row, by offset: Int) {
        let rows = DrawerSections.build(directory: directory, spaceId: row.spaceId).rows(in: row.group)
        guard let i = rows.firstIndex(where: { $0.id == row.id }), rows.indices.contains(i + offset) else { return }
        moveRow(row.id, to: rows[i + offset].id, after: offset > 0, group: row.group, spaceId: row.spaceId)
    }

    /// Where the dragged row would land over `row` (`after`: on its far half): beside this row when they share a group,
    /// or after the folder around this row when the dragged one is from that folder's group. `folders`: the folder rows
    /// around `row`, innermost first.
    func sidebarLanding(_ d: SidebarDragState.Row, over row: SidebarDragState.Row, folders: [SidebarDragState.Row],
                        after: Bool) -> SidebarDragState.Mark? {
        guard d.spaceId == row.spaceId else { return nil }
        if d.group == row.group { return d.id == row.id ? nil : .init(row: row, after: after) }
        if let folder = folders.first(where: { $0.group == d.group }) { return .init(row: folder, after: true) }
        // Another section: a web tab dropped on a row of Favorites, Pinned or Today moves into that section.
        guard d.id.hasPrefix("tab-"), directory.tab(id: String(d.id.dropFirst(4)))?.webURL != nil,
              row.id.hasPrefix("tab-") else { return nil }
        switch row.group {
        case .favorites, .today, .pinned(folderId: nil): break
        default: return nil
        }
        return .init(row: row, after: after)
    }

    func sidebarDrop(_ d: SidebarDragState.Row, at mark: SidebarDragState.Mark) {
        if d.group != mark.row.group, !mark.row.id.hasPrefix("folder-") {
            let placement: SidebarPlacement = switch mark.row.group {
            case .favorites: .favorite
            case .today: .today
            default: .pinned
            }
            directory.setPlacement(id: String(d.id.dropFirst(4)), placement)
        }
        moveRow(d.id, to: mark.row.id, after: mark.after, group: mark.row.group, spaceId: mark.row.spaceId)
    }
}
