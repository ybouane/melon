import SwiftUI
import Combine
import UniformTypeIdentifiers

/// What the command bar should open as.
enum CommandBarMode { case newTab, editURL }

/// The id of the tab currently being dragged, set synchronously in `.onDrag`. Drops read this DIRECTLY
/// instead of awaiting `NSItemProvider.loadDataRepresentation` (which is async and was firing too late /
/// not at all → reorder silently did nothing). The async path remains a fallback for foreign drags.
/// The id of the tab currently being dragged — set synchronously when a drag starts (in the sidebar rows'
/// `.onDrag`, or in `DragHostingView` when a pane header is dragged) so drop targets resolve it instantly
/// instead of awaiting the async item-provider load.
enum TabDragState {   // touched only on the main thread
    nonisolated(unsafe) static var dragged: UUID?
    /// The split group being dragged by its pill (`dragged` is nil then): drops move the whole group.
    nonisolated(unsafe) static var group: UUID?
    /// The group a drop should move: only while no single tab drag has started since.
    static var draggedGroup: UUID? { dragged == nil ? group : nil }
    /// The Pinned-section folder being dragged by its row.
    nonisolated(unsafe) static var folder: UUID?
    /// The sidebar's selection being dragged (a selected row was grabbed): every selected tab, in sidebar order.
    /// `dragged` is the grabbed one meanwhile.
    nonisolated(unsafe) static var many: [UUID]?
}

/// What is being dragged over the sidebar. The drag's own types say which kind it is, so a drag state left over from an
/// earlier, cancelled drag can't be mistaken for this one.
enum SidebarDragged: Equatable {
    /// Several selected tabs, in sidebar order (a selected split's tabs among them).
    case tab(UUID), folder(UUID), group(UUID), tabs([UUID])
    var id: UUID { switch self { case .tab(let i), .folder(let i), .group(let i): return i; case .tabs(let ids): return ids[0] } }
    /// Whether the drag carries `id` (a row can't take what's being dragged off it).
    func carries(_ id: UUID) -> Bool { if case .tabs(let ids) = self { return ids.contains(id) }; return self.id == id }

    @MainActor static func current(_ has: (UTType) -> Bool) -> SidebarDragged? {
        if has(.melonFolder), let f = TabDragState.folder { return .folder(f) }
        if has(.melonSplitGroup), let g = TabDragState.group { return .group(g) }
        if has(.melonTab), let ids = TabDragState.many, !ids.isEmpty { return .tabs(ids) }
        if let t = TabDragState.dragged { return .tab(t) }
        return nil
    }
    @MainActor static func current(_ info: DropInfo) -> SidebarDragged? { current { info.hasItemsConforming(to: [$0]) } }
    @MainActor static func current(_ providers: [NSItemProvider]) -> SidebarDragged? {
        current { t in providers.contains { $0.hasItemConformingToTypeIdentifier(t.identifier) } }
    }
    /// The drag is over: forget it.
    static func finish() { TabDragState.dragged = nil; TabDragState.group = nil; TabDragState.folder = nil; TabDragState.many = nil }
}

/// What a sidebar row does with a drop. The top and bottom bands of the row put the dragged item before or after it;
/// the middle band, when `middle` gives a mode for the item, splits with a tab or goes into a folder.
struct RowDrop {
    var accepts: (SidebarDragged) -> Bool = { _ in true }
    var middle: (SidebarDragged) -> TabDropMode? = { _ in nil }
    /// How far in the insertion bar sits for a drop after the row, with the pointer at x (nil: the row's own depth).
    var afterDepth: (CGFloat) -> Int? = { _ in nil }
    /// The drag, where it lands, the pointer's x, and for a split (the middle) whether the dragged tab goes on the
    /// left of this one (pointer over the row's left half) or the right.
    var perform: (SidebarDragged, SidebarDropZone, CGFloat, Bool) -> Void
}

/// Catches ONLY the middle mouse button (button 2) — SwiftUI has no middle-click gesture. hitTest
/// returns self only while a middle-click is being routed, so left/right clicks, drags and hover pass
/// straight through to the SwiftUI row underneath. Used to close a tab on middle-click (Chrome parity).
final class MiddleClickNSView: NSView {
    var onMiddleClick: () -> Void = {}
    override func hitTest(_ point: NSPoint) -> NSView? {
        switch NSApp.currentEvent?.type {
        case .otherMouseDown, .otherMouseUp: return self
        default: return nil  // pass everything else through to the row below
        }
    }
    override func otherMouseUp(with event: NSEvent) {
        if event.buttonNumber == 2 { onMiddleClick() } else { super.otherMouseUp(with: event) }
    }
}
struct MiddleClick: NSViewRepresentable {
    var action: () -> Void
    func makeNSView(context: Context) -> MiddleClickNSView { let v = MiddleClickNSView(); v.onMiddleClick = action; return v }
    func updateNSView(_ v: MiddleClickNSView, context: Context) { v.onMiddleClick = action }
}

extension View {
    /// A middle-click (button 2) on this view; every other click passes through to it as usual.
    func onMiddleClick(_ action: @escaping () -> Void) -> some View { overlay(MiddleClick(action: action)) }
    /// A native menu on right-click (or control-click), built when it opens: for menus whose items need more than a
    /// SwiftUI context menu offers (item views that see which button clicked them).
    func nativeContextMenu(_ make: @escaping () -> NSMenu) -> some View { overlay(NativeContextMenu(make: make)) }
}

/// Catches right-clicks (and control-clicks) only, like MiddleClickNSView, and pops up the menu `make` builds.
final class NativeContextMenuNSView: NSView {
    var make: () -> NSMenu = { NSMenu() }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let e = NSApp.currentEvent else { return nil }
        switch e.type {
        case .rightMouseDown, .rightMouseUp: return self
        case .leftMouseDown where e.modifierFlags.contains(.control): return self
        default: return nil
        }
    }
    override func rightMouseDown(with event: NSEvent) { NSMenu.popUpContextMenu(make(), with: event, for: self) }
    override func mouseDown(with event: NSEvent) { NSMenu.popUpContextMenu(make(), with: event, for: self) }
}
struct NativeContextMenu: NSViewRepresentable {
    var make: () -> NSMenu
    func makeNSView(context: Context) -> NativeContextMenuNSView { let v = NativeContextMenuNSView(); v.make = make; return v }
    func updateNSView(_ v: NativeContextMenuNSView, context: Context) { v.make = make }
}

/// Chrome's rule for the toolbar's Back / Forward / Reload: a middle-click or ⌘-click opens the page in a new tab
/// behind this one instead of navigating it.
enum NavClick {
    static var wantsNewTab: Bool { NSEvent.modifierFlags.contains(.command) }
}

/// The active Space's accent hex, pushed into the environment so every sidebar row can auto-adapt its
/// text/pill colors to the space color's luminance (feature §11) without threading params everywhere.
private struct SpaceAccentKey: EnvironmentKey { static let defaultValue: String? = nil }
private struct TabPillNamespaceKey: EnvironmentKey { static let defaultValue: Namespace.ID? = nil }
extension EnvironmentValues {
    var spaceAccentHex: String? {
        get { self[SpaceAccentKey.self] }
        set { self[SpaceAccentKey.self] = newValue }
    }
    /// Shared by every tab row so the active pill slides between rows instead of blinking.
    var tabPillNamespace: Namespace.ID? {
        get { self[TabPillNamespaceKey.self] }
        set { self[TabPillNamespaceKey.self] = newValue }
    }
}

/// The sidebar — NATIVE SwiftUI, styled to match Arc exactly. Top: traffic-light
/// inset + pinned favicon tiles. Middle: the space header + the vertical tab list (soft translucent
/// active pill, no accent bar). Bottom: the Space switcher (the project switcher, §1.1).
struct SidebarView: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var a11yState = A11yState.shared   // re-render on Increase Contrast / Reduce Motion toggles
    @ObservedObject var model: AppModel
    @ObservedObject private var downloads = DownloadsManager.shared

    var openCommandBar: (CommandBarMode) -> Void
    var onNewSpace: () -> Void
    var onToggleSidebar: () -> Void = {}
    /// The copy that slides in over the page: always the whole sidebar.
    var floating = false
    /// Full screen has no traffic lights, so the toggle moves to the left edge.
    @ObservedObject var chrome = WindowChromeState()

    @Namespace private var tabPillNS

    private var addressInSidebar: Bool { Theme.look.address == .sidebar }
    private var activeSpace: Space? { model.spaces.first { $0.id == model.activeSpaceId } }
    private var accent: Color { Theme.accent(spaceAccent) }
    /// A private window has no Space; its chrome wears a fixed color instead.
    private var spaceAccent: String? {
        if browser.isPrivateWindow { return Theme.privateAccent }
        // While the Space editor previews a color, text and pills adapt to it along with the frame.
        if let p = model.livePreviewAccent, p.id == model.activeSpaceId { return p.hex }
        return activeSpace?.accent
    }

    var body: some View {
        Group {
            if chrome.railOnly && !floating && spaceRail { railOnlyBody } else { fullBody }
        }
        // Transparent: the SeamlessSplitView behind every pane paints ONE continuous space-color frame
        // + grain for the whole window, so the sidebar shares it seamlessly.
        .ignoresSafeArea(.container, edges: .top)
        .environment(\.spaceAccentHex, spaceAccent)   // rows auto-adapt text contrast (§11)
        .environment(\.tabPillNamespace, tabPillNS)
    }

    /// The top strip spans the whole sidebar, Spaces column included, so the toggle lines up with its left edge.
    private var fullBody: some View {
        VStack(spacing: 0) {
            titleStrip
            HStack(spacing: 0) {
                if spaceRail {
                    rail.padding(.top, 8).padding(.leading, ChromeMetrics.railInset).padding(.bottom, 8).zIndex(1)
                }
                sidebarColumn
            }
        }
        // Esc ends a selection of several tabs (the key still goes on to whatever has focus).
        .background(EscapeKeyWatcher(active: !browser.sidebarSelection.isEmpty) { browser.clearSidebarSelection() })
    }

    /// The sidebar hidden but for its Spaces. The toggle is the window's own (beside the traffic lights).
    private var railOnlyBody: some View {
        VStack(spacing: 0) {
            Color.clear.frame(height: stripHeight + 8).background(WindowDragArea())
            // Exactly where the whole sidebar has it, so showing and hiding the rest doesn't move it.
            rail.padding(.top, 8).padding(.leading, ChromeMetrics.railInset).padding(.bottom, 8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The Spaces as a column down the left edge, under the traffic-light strip.
    private var rail: some View {
        SpaceSwitcher(
            model: model, accentHex: spaceAccent, vertical: true, compact: chrome.railOnly && !floating,
            select: { id in model.activeSpaceId = id; browser.currentSpaceId = id },
            onNew: onNewSpace,
            browser: browser,
            edit: { editSpace($0) },
            // With no header to type in, a rename is asked for in a sheet.
            rename: { sp in sp.id == model.activeSpaceId && (floating || !chrome.railOnly) ? startSpaceRename() : promptRenameSpace(sp) },
            delete: { confirmDeleteSpace($0) })
    }

    /// Ends right under the toggle (centered on the traffic lights' line), so the Favorites start 44 points from the top
    /// of the window, as in Arc, instead of a full address-row height down.
    private var stripHeight: CGFloat { Theme.chromeCenterY + ChromeMetrics.sidebarButton / 2 - 8 }

    /// Where the toggle starts in full screen: centred over the Spaces column, else on the favicons' left edge.
    static func fullScreenToggleX(rail: Bool) -> CGFloat {
        rail ? ChromeMetrics.railInset + (ChromeMetrics.railColumn - ChromeMetrics.sidebarButton) / 2 : Theme.chromeLeading
    }

    /// Traffic-light strip: everything here sits on the same line as the traffic lights and the pane headers.
    private var titleStrip: some View {
        HStack(spacing: 0) {
            if chrome.fullScreen { Spacer().frame(width: Self.fullScreenToggleX(rail: spaceRail) - ChromeMetrics.edge) }
            else if addressInSidebar { Spacer().frame(width: 72) } else { Spacer() }
            Button(action: onToggleSidebar) {
                Image(systemName: "sidebar.left").font(.system(size: ChromeMetrics.icon, weight: .medium))
                    .foregroundStyle(Theme.frameText(spaceAccent).opacity(0.75))
                    .frame(width: ChromeMetrics.sidebarButton, height: ChromeMetrics.sidebarButton).contentShape(Rectangle())
            }
            .buttonStyle(ChromeButtonStyle(accentHex: spaceAccent))
            .help(L10n.t("Hide Sidebar") + Shortcuts.shared.hint("toggleSidebar")).accessibilityLabel(L10n.t("Hide Sidebar"))
            // Downloads, right beside the toggle (Windows / Linux put it on the toggle's left).
            SidebarDownloadsButton(browser: browser, accentHex: spaceAccent).background(NoWindowDrag())
            if chrome.fullScreen && !addressInSidebar { Spacer() }
            if addressInSidebar {
                Spacer(minLength: 0)
                // Back/forward/reload are buttons, not title bar: a press on one, enabled or not, never moves the window.
                SidebarNavCluster(browser: browser, accentHex: spaceAccent).background(NoWindowDrag())
            }
        }
        .frame(height: stripHeight, alignment: .bottom)
        .padding(.horizontal, ChromeMetrics.edge).padding(.top, 8)
        .background(WindowDragArea())
    }

    /// The Space switcher is a left-edge column (the setting), not the bottom row; not in a private window (no Spaces).
    private var spaceRail: Bool { Theme.look.switcherPosition == .left && !browser.isPrivateWindow }

    private var sidebarColumn: some View {
        // The sidebar is three vertical zones: PINNED tabs (always-loaded app grid, capped
        // at half the sidebar so the regular list always has room) · BOOKMARKS/favorites · the REGULAR
        // tab list. GeometryReader gives us the total height to cap the pinned zone at 50%.
        GeometryReader { geo in
            VStack(spacing: 0) {
                if addressInSidebar {
                    SidebarAddressField(browser: browser, accentHex: spaceAccent,
                                        open: { openCommandBar($0) })
                        .padding(.horizontal, 8).padding(.bottom, 2)
                }

                if browser.isPrivateWindow {
                    privateHeader.padding(.top, 8)
                    tabList
                    privateFootnote
                } else {
                    // Everything that belongs to a Space slides together as the background cross-fades, like Arc.
                    ZStack(alignment: .top) {
                        spaceContents(pinnedMax: geo.size.height * 0.5)
                            .id(browser.currentSpaceId ?? "none")
                            .transition(.asymmetric(
                                insertion: .move(edge: model.spaceSlideForward ? .trailing : .leading).combined(with: .opacity),
                                removal: .move(edge: model.spaceSlideForward ? .leading : .trailing).combined(with: .opacity)))
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .clipped()
                    .animation(Motion.anim(.spring(response: 0.34, dampingFraction: 0.92)), value: browser.currentSpaceId)
                    CoreStatusBanner(model: model)
                    NowPlayingCard(media: MediaController.shared, accentHex: spaceAccent)
                    CloudNoticeCard(messages: CloudMessages.shared, browser: browser, accentHex: spaceAccent)
                    if spaceRail { railFooter } else { spaceBar }
                }
            }
        }
        .frame(minWidth: Self.columnMinWidth)
    }

    /// The narrowest the column of tabs lays out at (the Spaces column is beside it).
    static let columnMinWidth: CGFloat = 230

    /// The zones, as in Arc: the Favorites grid (capped so the list always has room), then the Space's
    /// Pinned section (tabs and folders) and its Today tabs.
    private func spaceContents(pinnedMax: CGFloat) -> some View {
        VStack(spacing: 0) {
            pinnedZone(maxHeight: pinnedMax)
            // The Space's name labels the tabs under it, so it sits with them rather than above the pins.
            spaceHeader.padding(.top, 8)
            tabList
        }
    }

    private var privateHeader: some View {
        HStack(spacing: TabDensity.iconGap) {
            Image(systemName: "eyeglasses").font(.system(size: 13, weight: .medium)).frame(width: 16)
            Text(L10n.t("Private window")).font(.system(size: 12, weight: .semibold))
            Spacer()
        }
        .foregroundStyle(Theme.frameTextMuted(spaceAccent))
        .padding(.leading, 8 + TabDensity.rowInset).padding(.trailing, 16).padding(.top, 4).padding(.bottom, 5)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var privateFootnote: some View {
        Text(L10n.t("History, cookies and site data are deleted when you close all private windows."))
            .font(.system(size: 11)).foregroundStyle(Theme.frameTextFaint(spaceAccent))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Pinned favicon tiles (Arc top grid of large icons)

    /// PERSISTENT split groups in this Space's ungrouped list, keyed by splitId — any splitId shared by
    /// 2+ open tabs. The sidebar groups them into one pill whether or not that split is the active view,
    /// so switching tabs never flattens a split back into separate rows. §8/§11.
    private var splitGroups: [UUID: [TabInfo]] {
        var m: [UUID: [TabInfo]] = [:]
        for t in ungrouped { if let s = t.splitId { m[s, default: []].append(t) } }
        return m.filter { $0.value.count >= 2 }
    }
    /// Tabs that live inside a split pill (excluded from rendering as their own row).
    private var paneIds: Set<UUID> { Set(splitGroups.values.flatMap { $0 }.map { $0.id }) }
    /// Splits in the Pinned section, keyed by splitId: 2+ tabs of one split in the same container (the top of the section
    /// or one folder). Each shows as one pill there, like a split in Today.
    private var pinnedSplitGroups: [UUID: [TabInfo]] {
        var m: [UUID: [TabInfo]] = [:]
        for t in open where t.listPinned || t.folderId != nil { if let s = t.splitId { m[s, default: []].append(t) } }
        return m.compactMapValues { ts in
            let here = ts.filter { $0.folderId == ts[0].folderId }
            return here.count >= 2 ? here : nil
        }
    }

    private var pinned: [TabInfo] { browser.visibleTabs.filter { $0.pinned } }
    // Open tabs INCLUDE split-pane tabs (so the split pill renders IN PLACE where those tabs sit, not
    // jumping above the New Tab button). The list rendering collapses the panes into one pill at the
    // first pane's position and skips the rest.
    private var open: [TabInfo] { browser.visibleTabs.filter { !$0.pinned } }

    @State private var pinDropTargeted = false
    @ObservedObject private var favoritesDrop = FavoritesDropIndicator.shared
    @ObservedObject private var favoritesReorder = FavoritesReorderState.shared
    @State private var favoritesGridWidth: CGFloat = 0
    /// The Favorites as the grid shows them: a drag's live order while a Favorite is dragged over it.
    private var shownPinned: [TabInfo] {
        let tabs = pinned
        let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return favoritesReorder.shown(model: tabs.map(\.id)).compactMap { byId[$0] }
    }

    private static let pinTileHeight: CGFloat = 47   // Arc's
    private static let pinTileSpacing: CGFloat = 8
    /// Arc's grid: up to four Favorites share one row, wider as there are fewer; more wrap in rows of four, or three
    /// when that fills the rows better (5, 6 and 9).
    private var pinnedColumns: Int {
        let n = pinned.count
        if n <= 4 { return max(1, n) }
        return [5, 6, 9].contains(n) ? 3 : 4
    }

    /// Zone 1: pinned tabs as a grid of LARGE favicon tiles (the always-loaded "apps"). The grid grows in
    /// rows but is CAPPED at `maxHeight` (≤ 50% of the sidebar) and scrolls past that, so a big pinned
    /// set never starves the regular tab list. 3–4 columns depending on how many are pinned. Drop a tab
    /// here to pin it; drop a pinned tab into the regular list below to unpin (handled there).
    @ViewBuilder private func pinnedZone(maxHeight: CGFloat) -> some View {
        // No spacing between the cells: each cell carries half the gap on every side, so the whole grid is drop targets.
        let cols = Array(repeating: GridItem(.flexible(), spacing: 0), count: pinnedColumns)
        let rows = pinned.isEmpty ? 0 : Int(ceil(Double(pinned.count) / Double(pinnedColumns)))
        // Deterministic natural height (tiles are fixed-height) → cap at maxHeight, scroll beyond it.
        let natural = CGFloat(rows) * (Self.pinTileHeight + Self.pinTileSpacing)
        let height = min(natural, maxHeight)
        Group {
            if !pinned.isEmpty {
                ScrollView(.vertical, showsIndicators: false) {
                    LazyVGrid(columns: cols, spacing: 0) {
                        ForEach(shownPinned) { tab in
                            FavoriteCell(id: tab.id, gap: Self.pinTileSpacing) {
                                PinnedTile(tab: tab, active: tab.id == browser.activeTabId,
                                           live: browser.awakeTabs.contains(tab.id),
                                           select: { browser.select(tab.id) },
                                           unpin: { browser.setPinned(tab.id, false) },
                                           remove: { browser.requestCloseTab(tab.id, force: true) },
                                           menu: { AnyView(favoriteMenu(tab)) })
                            }
                            .simultaneousGesture(TapGesture().onEnded { browser.clearSidebarSelection() })
                        }
                    }
                    .background(GeometryReader { g in
                        Color.clear.onAppear { favoritesGridWidth = g.size.width }.onChange(of: g.size.width) { favoritesGridWidth = $0 }
                    })
                    // One drop target for the whole grid: which tile the pointer is over comes from where it is.
                    .onDrop(of: [.melonTab], delegate: FavoritesGridDropDelegate(browser: browser, geometry: FavoritesGridGeometry(
                        columns: pinnedColumns, count: pinned.count, width: favoritesGridWidth,
                        rowHeight: Self.pinTileHeight + Self.pinTileSpacing)))
                    // The margin sits inside the scroll view, so the active tile's shadow isn't cut off at the sides.
                    .padding(.horizontal, 4)
                }
                .frame(height: height)
                .scrollDisabled(natural <= maxHeight)
            } else {
                // No Favorites yet: a thin strip at the top still takes a dragged tab, and opens into a target with a
                // hint while one is over it (the zone would otherwise have no height to drop on).
                Text(pinDropTargeted ? L10n.t("Drop to add to Favorites") : "")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Theme.frameTextMuted(spaceAccent))
                    .frame(maxWidth: .infinity)
                    .frame(height: pinDropTargeted ? 44 : 12)
                    .contentShape(Rectangle())
                    .accessibilityHidden(!pinDropTargeted)
            }
        }
        // The grid keeps the tab list's 8-point margin, so the tiles' edges line up with the rows' pills.
        .padding(.top, 1)
        .onChange(of: pinDropTargeted) { over in
            if over { favoritesReorder.entered("zone") } else { favoritesReorder.exited("zone") }
        }
        // A drag that ends somewhere else (a file dropped into a page after passing over the grid) never tells the grid it
        // left: once the mouse button is up, the outline goes.
        .task(id: pinDropTargeted || favoritesDrop.target != nil) {
            guard pinDropTargeted || favoritesDrop.target != nil else { return }
            try? await Task.sleep(nanoseconds: 400_000_000)
            while !Task.isCancelled {
                if NSEvent.pressedMouseButtons == 0 {
                    try? await Task.sleep(nanoseconds: 150_000_000)   // a drop on the grid handles itself first
                    if NSEvent.pressedMouseButtons == 0 {
                        pinDropTargeted = false
                        FavoritesDropIndicator.shared.clear()
                        favoritesReorder.exited("zone")
                        return
                    }
                }
                try? await Task.sleep(nanoseconds: 200_000_000)
            }
        }
        // Outlined while a tab from the list is over the grid (over a tile too, so it doesn't blink between tiles).
        .background(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Theme.accent(spaceAccent).opacity(pinDropTargeted || favoritesDrop.target != nil ? 0.8 : 0), lineWidth: 1.5)
                .padding(.horizontal, 4)
        )
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: pinDropTargeted || favoritesDrop.target != nil)
        .contentShape(Rectangle())
        .onDrop(of: [.melonTab], isTargeted: $pinDropTargeted) { providers in
            FavoritesDropIndicator.shared.clear()
            if case .tabs(let ids)? = SidebarDragged.current(providers) {
                SidebarDragged.finish(); browser.moveTabs(ids, to: .favorites); return true
            }
            // A Favorite being reordered, dropped in the grid's margin: the order the grid shows.
            if TabDragState.many == nil, let d = TabDragState.dragged, favoritesReorder.session?.dragged == d,
               let order = favoritesReorder.commit(model: pinned.map(\.id)) {
                SidebarDragged.finish(); browser.setFavoritesOrder(order); return true
            }
            // Past the tiles: a tab from the list becomes the last Favorite.
            return TabRow.loadDraggedID(providers) { id in
                SidebarDragged.finish()
                guard browser.info(id)?.pinned != true else { return }
                Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
                    browser.setPinned(id, true)
                    browser.moveTab(id, before: nil)
                }
            }
        }
    }

    // MARK: - Space header

    @State private var renamingSpace = false
    @State private var spaceDraft = ""
    @FocusState private var spaceNameFocused: Bool

    private func startSpaceRename() {
        guard let sp = activeSpace else { return }
        spaceDraft = sp.name; renamingSpace = true
        DispatchQueue.main.async { spaceNameFocused = true }
    }
    private func commitSpaceRename() {
        guard renamingSpace else { return }
        renamingSpace = false
        let name = spaceDraft.trimmingCharacters(in: .whitespaces)
        if let sp = activeSpace, !name.isEmpty, name != sp.name { model.renameSpace(sp.id, to: name) }
    }

    private var spaceHeader: some View {
        HStack(spacing: TabDensity.iconGap) {
            SpaceIconView(icon: activeSpace.flatMap(model.shownIcon), size: 16).frame(width: Theme.look.density.iconSize)
            if renamingSpace {
                TextField(L10n.t("Space name"), text: $spaceDraft)
                    .textFieldStyle(.plain).font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.frameText(spaceAccent))
                    .focused($spaceNameFocused)
                    .onSubmit { commitSpaceRename() }
                    .onExitCommand { renamingSpace = false }
                    .onChange(of: spaceNameFocused) { f in if !f { commitSpaceRename() } }
            } else {
                // Double-click the name to rename the Space in place, like a tab or a folder.
                Text(activeSpace?.name ?? "Melon")
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.frameTextMuted(spaceAccent))
                    .lineLimit(1)
                    .onTapGesture(count: 2) { startSpaceRename() }
                    .help(L10n.t("Double-click to rename"))
            }
            Spacer(minLength: 4)
            if let sp = activeSpace, sp.folder?.ssh != nil || sp.folder?.environmentId != nil {
                RemoteStatusPill(conn: model.remoteConn[sp.id], accentHex: spaceAccent,
                                 connect: { model.connectSpace(sp.id) }, disconnect: { model.disconnectSpace(sp.id) },
                                 live: (model, sp.id))
            }
        }
        // In line with the tab icons below it: the list's 8-point margin plus a row's inset. Arc gives the Space's name a
        // 36-point row, so the first tab sits a little apart from it.
        .padding(.leading, 8 + TabDensity.rowInset).padding(.trailing, 16).padding(.top, 4).padding(.bottom, 12)
        .contentShape(Rectangle())
        .contextMenu { sidebarMenu }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityLabel(L10n.t("Space: {name}", ["name": activeSpace?.name ?? "Melon"]))
        .accessibilityAction(named: L10n.t("Rename Space")) { startSpaceRename() }
    }

    /// Right-click on the sidebar's empty space (Arc): make things in this Space, or change the Space itself.
    @ViewBuilder private var sidebarMenu: some View {
        Button(L10n.t("New Tab")) { openCommandBar(.newTab) }
        if !browser.isPrivateWindow {
            Button(L10n.t("New Folder")) { browser.newFolder() }
            Button(L10n.t("New Split View")) { browser.toggleSplit() }
            Divider()
            if let sp = activeSpace {
                Button(L10n.t("Edit Space…")) { editSpace(sp) }
                Button(L10n.t("Rename Space")) { startSpaceRename() }
                if sp.folder?.ssh != nil || sp.folder?.environmentId != nil {
                    Divider()
                    let st = model.remoteConn[sp.id]?.state
                    if st == .connected || st == .connecting || st == .reconnecting {
                        Button(st == .connected ? L10n.t("Disconnect from Server") : L10n.t("Stop Connecting")) { model.disconnectSpace(sp.id) }
                    } else {
                        Button(L10n.t("Connect to Server")) { model.connectSpace(sp.id) }
                    }
                }
            }
            Button(L10n.t("New Space…"), action: onNewSpace)
            Divider()
            Button(L10n.t("Archived Tabs…")) { NotificationCenter.default.post(name: .melonShowArchive, object: browser) }
        }
        Divider()
        Button(L10n.t("Hide Sidebar"), action: onToggleSidebar)
    }

    // MARK: - Tab list

    /// Today: the Space's open tabs outside the Pinned section.
    private var ungrouped: [TabInfo] { open.filter { $0.folderId == nil && !$0.listPinned } }
    /// The Pinned section's loose tabs (not in a folder).
    private var loosePinned: [TabInfo] { open.filter { $0.folderId == nil && $0.listPinned } }

    /// How many tabs each folder holds, counting the folders inside it.
    private func folderCounts() -> [UUID: Int] {
        var direct: [UUID: Int] = [:]
        for t in open { if let f = t.folderId { direct[f, default: 0] += 1 } }
        let folders = browser.visibleFolders
        var memo: [UUID: Int] = [:]
        func total(_ id: UUID, _ depth: Int) -> Int {
            if let m = memo[id] { return m }
            guard depth < 32 else { return 0 }
            let n = (direct[id] ?? 0) + folders.filter { $0.parentId == id }.reduce(0) { $0 + total($1.id, depth + 1) }
            memo[id] = n
            return n
        }
        for f in folders { _ = total(f.id, 0) }
        return memo
    }

    /// One line of the Pinned section: a folder, or a tab at its nesting depth.
    private enum PinnedLine: Identifiable {
        case folder(TabFolder, depth: Int)
        case tab(TabInfo, depth: Int)
        /// A split, at its first tab's place.
        case split(UUID, [TabInfo], depth: Int)
        var id: UUID {
            switch self { case .folder(let f, _): return f.id; case .tab(let t, _): return t.id; case .split(let g, _, _): return g }
        }
        var depth: Int { switch self { case .folder(_, let d), .tab(_, let d), .split(_, _, let d): return d } }
    }

    /// The Pinned section as one flat list, so the lazy tab list only builds the lines on screen (a nested stack per
    /// folder would be built whole): each container's folders and tabs in their mixed order, an open folder's contents
    /// right under it, a level in.
    private func pinnedLines() -> [PinnedLine] {
        let rank = PinnedOrder.rank(browser.pinnedOrder)
        let tabsById = Dictionary(open.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let foldersById = Dictionary(browser.visibleFolders.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let splits = pinnedSplitGroups
        var shownSplits = Set<UUID>()
        var lines: [PinnedLine] = []
        func add(_ parent: UUID?, _ depth: Int) {
            for item in browser.pinnedChildren(of: parent, rank: rank) {
                switch item {
                case .folder(let id):
                    guard let f = foldersById[id] else { continue }
                    lines.append(.folder(f, depth: depth))
                    if !f.collapsed && depth < 24 { add(id, depth + 1) }
                case .tab(let id):
                    guard let t = tabsById[id] else { continue }
                    if let gid = t.splitId, let members = splits[gid], members.contains(where: { $0.id == id }) {
                        if shownSplits.insert(gid).inserted { lines.append(.split(gid, members, depth: depth)) }
                    } else {
                        lines.append(.tab(t, depth: depth))
                    }
                }
            }
        }
        add(nil, 0)
        return lines
    }

    /// Today's rows in order: each tab, and each split once (by its first tab).
    private var todayLine: [UUID] {
        ungrouped.compactMap { t in
            guard let gid = t.splitId, let members = splitGroups[gid] else { return t.id }
            return t.id == members.first?.id ? t.id : nil
        }
    }

    /// The level a drop just after `line` moves out to, when the pointer is left of the row's indent and `line` ends its
    /// folder (so the dragged item can land after the folder instead of inside it).
    private func outdent(_ line: UUID, in container: UUID?, depth: Int, x: CGFloat) -> Int? {
        // A split is one line: it ends its folder when its last tab does.
        guard container != nil, depth > 0, let last = browser.pinnedChildren(of: container).last?.id,
              last == line || browser.info(line)?.splitId.map({ $0 == browser.info(last)?.splitId }) == true else { return nil }
        let level = max(0, Int((x - 4) / 14))
        return level < depth ? level : nil
    }

    /// What a drop on a Pinned-section row does: a tab, a split (by its first tab) or a folder (`id`) in `container`,
    /// `depth` folders deep. A split dragged by its pill lands as a whole and stays a split.
    private func pinnedDrop(_ id: UUID, in container: UUID?, depth: Int, isFolder: Bool, expanded: Bool, isSplit: Bool = false) -> RowDrop {
        // An open folder's bottom edge leads into it (to its top), as the rows under it show.
        func firstInside(except x: Set<UUID>) -> UUID? { browser.pinnedChildren(of: id).map(\.id).first { !x.contains($0) } }
        let opensInto = isFolder && expanded && !browser.pinnedChildren(of: id).isEmpty
        return RowDrop(
            accepts: { d in
                switch d {
                case .group(let g): return browser.info(id)?.splitId != g
                case .tab: return true
                // Not onto a row that's part of the selection being dragged.
                case .tabs(let ids): return !ids.contains(id)
                // A folder can't go inside itself or anything in it.
                case .folder(let f): return !browser.folder(container, isInside: f) && !(isFolder && browser.folder(id, isInside: f))
                }
            },
            middle: { d in
                // An open folder shows its tabs right under it: its lower half leads to the top of them (the insertion
                // bar says so) and there's no "into" band, which put the drop at the END of the folder, far from where
                // it was aimed. A closed (or empty) folder takes a drop on its middle.
                if isFolder { return SidebarDropZone.folderTakesMiddle(open: expanded, hasChildren: opensInto) ? .into : nil }
                if case .tab = d, !isSplit { return .split }
                return nil
            },
            afterDepth: { x in opensInto ? depth + 1 : outdent(id, in: container, depth: depth, x: x) ?? depth },
            perform: { d, zone, x, leading in
                guard d.id != id else { return }
                // The tabs that move: a split's all go together.
                let moving: Set<UUID> = {
                    switch d {
                    case .group(let g): return Set(browser.splitGroupTabs(g))
                    case .tabs(let ids): return Set(ids)
                    default: return [d.id]
                    }
                }()
                @MainActor func place(in parent: UUID?, before sibling: UUID?) {
                    switch d {
                    case .group(let g): browser.placeSplitGroupInPinned(g, in: parent, before: sibling)
                    case .tabs(let ids): browser.moveTabs(ids, to: .pinned(parent: parent, before: sibling))
                    default: browser.placeInPinned(d.id, in: parent, before: sibling)
                    }
                }
                @MainActor func place(in parent: UUID?, after sibling: UUID) {
                    switch d {
                    case .group(let g): browser.placeSplitGroupInPinned(g, in: parent, after: sibling)
                    case .tabs(let ids):
                        browser.moveTabs(ids, to: .pinned(parent: parent, before: browser.pinnedItem(after: sibling, in: parent, ignoring: moving)))
                    default: browser.placeInPinned(d.id, in: parent, after: sibling)
                    }
                }
                Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
                    if case .tab(let t) = d, zone == .middle, !isFolder { browser.splitTabs(t, with: id, leading: leading); return }
                    switch zone {
                    case .before: place(in: container, before: id)
                    case .middle: place(in: id, before: nil)
                    case .after:
                        if opensInto {
                            place(in: id, before: firstInside(except: moving))
                        } else if let level = outdent(id, in: container, depth: depth, x: x), var folder = container {
                            // After the folder `level` deep that holds this row.
                            for _ in 0..<max(0, depth - 1 - level) { folder = browser.pinnedParent(of: folder) ?? folder }
                            place(in: browser.pinnedParent(of: folder), after: folder)
                        } else {
                            place(in: container, after: id)
                        }
                    }
                }
            })
    }

    /// What a drop on a Today row (a tab, or a split by its first tab) does.
    private func todayDrop(_ id: UUID, splits: Bool = true) -> RowDrop {
        RowDrop(
            accepts: { d in
                switch d {
                case .folder: return false
                case .tabs(let ids): return !ids.contains(id)
                default: return true
                }
            },
            middle: { d in if splits, case .tab = d { return .split }; return nil },
            perform: { d, zone, _, leading in
                let line = todayLine
                let next = line.firstIndex(of: id).flatMap { $0 + 1 < line.count ? line[$0 + 1] : nil }
                let target = zone == .after ? next : id
                switch d {
                case .tab(let t): if zone == .middle { browser.splitTabs(t, with: id, leading: leading) } else { browser.placeInToday(t, before: target) }
                case .group(let g): browser.placeSplitGroupInToday(g, before: target)
                case .tabs(let ids): browser.moveTabs(ids, to: .today(before: target))
                case .folder: break
                }
            })
    }

    private func folderRow(_ folder: TabFolder, depth: Int, counts: [UUID: Int]) -> some View {
        FolderRow(folder: folder, count: counts[folder.id] ?? 0, depth: depth, browser: browser,
                  toggle: { withAnimation(Motion.anim(.easeOut(duration: 0.18))) { browser.toggleFolder(folder.id) } },
                  delete: { browser.deleteFolder(folder.id) },
                  newTabInside: { let id = browser.newTab(); browser.placeInPinned(id, in: folder.id, before: nil) },
                  newFolderInside: { browser.newFolder(in: folder.id) },
                  drop: pinnedDrop(folder.id, in: folder.parentId.flatMap { p in browser.isFolder(p) ? p : nil }, depth: depth,
                                   isFolder: true, expanded: !folder.collapsed))
    }

    @State private var dividerHover = false
    @State private var dividerDropTargeted = false
    @State private var newTabDropTargeted = false

    /// Arc's line between the Pinned section and Today, with its "Clear" on hover: every web page in Today goes to the
    /// archive (tool tabs stay).
    private var pinnedDivider: some View {
        let clearable = ungrouped.contains { $0.kind == .web && $0.url.hasPrefix("http") && !$0.incognito }
        return HStack(spacing: 8) {
            Rectangle().fill(Theme.frameText(spaceAccent).opacity(0.12)).frame(height: 1)
            if clearable && dividerHover {
                Button {
                    withAnimation(Motion.anim(.easeOut(duration: 0.18))) { for t in ungrouped { browser.archiveTab(t.id) } }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.down").font(.system(size: 9, weight: .semibold))
                        Text(L10n.t("Clear")).font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(Theme.frameTextMuted(spaceAccent))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(L10n.t("Archive the tabs under this line"))
                .transition(.opacity)
            }
        }
        .padding(.horizontal, TabDensity.rowInset).frame(height: 14).padding(.vertical, 2)
        .contentShape(Rectangle())
        // Dropping on the line pins at the end of the Pinned section (the way in when it's empty).
        .overlay(alignment: .top) { if dividerDropTargeted { DropBar() } }
        .onDrop(of: TabDropDelegate.types, isTargeted: $dividerDropTargeted) { providers in
            guard let d = SidebarDragged.current(providers) else {
                return TabRow.loadDraggedID(providers) { browser.placeInPinned($0, in: nil, before: nil) }
            }
            SidebarDragged.finish()
            dropOnDivider(d)
            return true
        }
        .onHover { h in withAnimation(Motion.anim(.easeOut(duration: 0.12))) { dividerHover = h } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n.t("Today"))
        .accessibilityAction(named: L10n.t("Clear Today")) { for t in ungrouped { browser.archiveTab(t.id) } }
    }

    /// A drop on the line: last in the Pinned section's top level (a split stays a split).
    private func dropOnDivider(_ d: SidebarDragged) {
        Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
            switch d {
            case .group(let g): browser.placeSplitGroupInPinned(g, in: nil, before: nil)
            case .tabs(let ids): browser.moveTabs(ids, to: .pinned(parent: nil, before: nil))
            default: browser.placeInPinned(d.id, in: nil, before: nil)
            }
        }
    }

    /// A drop under the list: into Today ⇒ out of the Favorites and the Pinned section, out of any split (a split dragged
    /// by its pill stays one), at the end.
    @discardableResult
    private func dropAtEnd(_ d: SidebarDragged) -> Bool {
        switch d {
        case .tab(let id): browser.placeInToday(id, before: nil)
        case .group(let g): browser.placeSplitGroupInToday(g, before: nil)
        case .tabs(let ids): browser.moveTabs(ids, to: .today(before: nil))
        case .folder: return false
        }
        return true
    }

    @State private var endDropTargeted = false
    /// The tab list's scroll position, for the thin scroller and the arrow. Held, not observed: only those two redraw
    /// as it changes. As state of this view, every frame of a scroll rebuilt the whole sidebar.
    @State private var listScroll = TabListScroll()

    /// Scroll ids for the rows, so the list can bring the active tab into view.
    static func rowID(tab: UUID) -> String { "tab-\(tab.uuidString)" }
    /// A split's pill has its own id in the Pinned section: with the one it had in Today, a pill moved from Today into the
    /// Pinned section (or back) kept its old, frozen look (no indent, a stale selection ring) until the next launch.
    static func rowID(split: UUID, pinned: Bool = false) -> String { "\(pinned ? "psplit" : "split")-\(split.uuidString)" }

    /// The row showing `id`: its split's pill when it's in one, else its own row.
    private func revealRowID(_ id: UUID) -> String {
        if let t = browser.info(id), let gid = t.splitId, browser.splitGroupTabs(gid).count >= 2 {
            return Self.rowID(split: gid, pinned: t.listPinned || t.folderId != nil)
        }
        return Self.rowID(tab: id)
    }

    private var tabList: some View {
        GeometryReader { geo in
          ScrollViewReader { proxy in
            // The system scroller is thick when macOS always shows scroll bars; Arc draws a thin one only while scrolling.
            ScrollView(.vertical, showsIndicators: false) {
                VStack(spacing: 0) {
                    // Lazy: only the rows on screen exist. With hundreds of tabs, every resize step otherwise has SwiftUI walk
                    // them all (the title bar's drag region and the window's key-view question), a full core while resizing.
                    LazyVStack(alignment: .leading, spacing: Theme.look.density.rowGap) {
                        // The Pinned section: folders (nested as made), then the loose pinned tabs.
                        let counts = folderCounts()
                        ForEach(pinnedLines()) { line in
                            Group {
                                switch line {
                                case .folder(let f, let depth): folderRow(f, depth: depth, counts: counts)
                                case .tab(let t, let depth): tabRow(t, depth: depth).id(Self.rowID(tab: t.id)).activeRowProbe(activeRow == Self.rowID(tab: t.id), report: reportActiveRow)
                                case .split(let gid, let members, let depth):
                                    let lead = browser.splitGroupTabs(gid).first { id in members.contains { $0.id == id } } ?? members[0].id
                                    splitGroupPill(members, gid: gid, depth: depth, inPinned: true,
                                                   drop: pinnedDrop(lead, in: members[0].folderId, depth: depth, isFolder: false,
                                                                    expanded: false, isSplit: true))
                                        .id(Self.rowID(split: gid, pinned: true))
                                        .activeRowProbe(activeRow == Self.rowID(split: gid, pinned: true), report: reportActiveRow)
                                }
                            }
                            .transition(line.depth > 0 ? .opacity.combined(with: .move(edge: .top)) : .identity)
                        }
                        // Always there in a Space, as in Arc: it is where Today starts and where Clear lives.
                        if !browser.isPrivateWindow { pinnedDivider }
                        newTabButton
                        // Ungrouped tabs. A split collapses its panes into ONE pill rendered IN PLACE at the
                        // first pane tab's position (so a tab joining a split doesn't jump to the top); the
                        // other pane tabs are skipped here (they live in the pill).
                        ForEach(ungrouped) { tab in
                            if let gid = tab.splitId, let members = splitGroups[gid] {
                                // Render the group's combined pill once, at its first member's position.
                                if tab.id == members.first?.id {
                                    splitGroupPill(members, gid: gid, drop: todayDrop(tab.id, splits: false)).id(Self.rowID(split: gid))
                                        .activeRowProbe(activeRow == Self.rowID(split: gid), report: reportActiveRow)
                                }
                            } else {
                                tabRow(tab, depth: 0).id(Self.rowID(tab: tab.id)).activeRowProbe(activeRow == Self.rowID(tab: tab.id), report: reportActiveRow)
                            }
                        }
                    }
                    // The whole empty area below the last tab is a "move to the end" drop target — not a
                    // thin sliver — so dropping anywhere under the list reliably reorders to the end. Outside the lazy
                    // stack, which would give it only its minimum height.
                    // Like a title bar, it moves the window when dragged and zooms it on a double-click; a plain click
                    // ends a selection.
                    WindowDragArea(onClick: { browser.clearSidebarSelection() })
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .frame(minHeight: 40)
                        .contentShape(Rectangle())
                        .contextMenu { sidebarMenu }
                        .overlay(alignment: .top) {
                            if endDropTargeted {
                                Capsule().fill(Color.white.opacity(0.85)).frame(height: 2.5)
                                    .padding(.horizontal, 6).shadow(color: Color.black.opacity(0.25), radius: 2)
                            }
                        }
                        .onDrop(of: TabDropDelegate.types, isTargeted: $endDropTargeted) { providers in
                            guard let d = SidebarDragged.current(providers) else {
                                return TabRow.loadDraggedID(providers) { browser.placeInToday($0, before: nil) }
                            }
                            if case .folder = d { return false }
                            SidebarDragged.finish()
                            return dropAtEnd(d)
                        }
                }
                .frame(minHeight: geo.size.height, alignment: .top)
                .coordinateSpace(name: activeRowSpace)
                // Smooth reorder when Today's rows change (a tab opened, closed or moved). Keyed on the rows shown, not
                // the tab list: sync re-sorting that list (the Pinned section's tabs follow `pinnedOrder`, not it)
                // played the spring on whatever else changed in that update, with nothing moving.
                .animation(Motion.anim(.spring(response: 0.32, dampingFraction: 0.82)), value: todayLine)
                .padding(.horizontal, 8)
                .background(ScrollObserver { [listScroll] in listScroll.update($0) })
            }
            .overlay(alignment: .topTrailing) {
                ThinScroller(scroll: listScroll, viewport: geo.size.height, color: Theme.frameText(spaceAccent))
            }
            .overlay {
                ActiveRowArrow(scroll: listScroll, viewport: geo.size.height, row: activeRow, light: Theme.frameIsLight(spaceAccent)) { row in
                    Motion.with(.easeInOut(duration: 0.3)) { proxy.scrollTo(row, anchor: .center) }
                }
            }
            // Switching to a tab (⌃Tab, the command bar, ⌘1…9, another Space) scrolls its row into view; a row
            // already on screen doesn't move. After a Space switch or a folder opening, the row appears a beat later.
            .onChange(of: browser.activeTabId) { id in
                listScroll.report(nil)
                guard let id else { return }
                let row = revealRowID(id)
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    Motion.with(.easeInOut(duration: 0.25)) { proxy.scrollTo(row) }
                }
            }
          }
        }
    }

    /// The scroll id of the row showing the active tab.
    private var activeRow: String? { browser.activeTabId.map(revealRowID) }

    private func reportActiveRow(_ f: CGRect) { listScroll.report(f) }

    /// A persistent split group, surfaced in the sidebar as ONE combined pill. How it draws inside is the Split tabs
    /// setting (SplitTabStyle): a mini-map of chips, a group of rows, or a grid card, with Hybrid choosing per layout.
    /// Tapping a pane selects it (restoring the split + focusing that pane). Shown whether or not the split is the active
    /// view, so switching tabs never flattens the group. The focused pane is highlighted; the whole pill is tinted when
    /// this split is the active content.
    @ViewBuilder private func splitGroupPill(_ members: [TabInfo], gid: UUID, depth: Int = 0, inPinned: Bool = false,
                                             drop: RowDrop) -> some View {
        let isActiveSplit = browser.isSplit && members.contains { $0.id == browser.activeTabId }
        let tree = browser.paneTreeForGroup(gid, members: members.map { $0.id })
            ?? PaneNode.flat(members.map(\.id), axis: .horizontal)
        // The pane the group reopens on: the active one, else the member used most recently.
        let ids = Set(members.map(\.id))
        let focused = browser.mru.first(where: ids.contains) ?? tree?.readingOrder.first ?? members[0].id
        let name = browser.splitGroupName(gid), icon = browser.splitGroupIcon(gid)
        let selected = members.contains { browser.sidebarSelection.contains($0.id) }
        VStack(alignment: .leading, spacing: 2) {
            // A split the user named or gave an icon shows them above its panes.
            if name != nil || icon != nil {
                HStack(spacing: TabDensity.iconGap) {
                    if let icon { Text(icon).font(.system(size: 12)).frame(width: 16) }
                    else { Image(systemName: "rectangle.split.2x1").font(.system(size: 11)).frame(width: 16) }
                    Text(name ?? L10n.t("Split View")).font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.frameTextMuted(spaceAccent))
                .padding(.leading, TabDensity.rowInset - 3).frame(height: 20)
            }
            if let tree { SplitGroupBody(tree: tree, focused: focused, browser: browser) }
        }
        .padding(3)
        // A split that isn't on screen (and isn't selected) has no fill at all, like any other tab that isn't current.
        .background(RoundedRectangle(cornerRadius: 11)
            .fill(isActiveSplit || selected ? Theme.framePill(spaceAccent, active: true) : Color.clear))
        .overlay { if selected { SelectedRowRing(accentHex: spaceAccent, radius: 11) } }
        .contentShape(Rectangle())
        // Nested under its folders, like a tab row.
        .padding(.leading, CGFloat(depth) * 14)
        // Clicking the pill WRAPPER (anywhere not on a chip) switches to this split — restoring it + focusing
        // a member. Chips keep their own tap (the inner gesture wins), so a chip still focuses just that pane.
        // ⌘/⇧-click selects the whole split with other rows.
        .onTapGesture {
            if browser.sidebarClick(focused) { return }
            if !members.contains(where: { $0.id == browser.activeTabId }) { browser.select(focused) }
        }
        // Dropping a tab or another split here puts it just above this split.
        .overlay(alignment: .top) { SplitDropBar(gid: gid, depth: depth) }
        // Dragging the pill moves the whole split up or down the list, into the Pinned section or a folder; dragging a
        // pane's icon (in the pill) takes just that tab.
        .onDrag {
            SidebarDragged.finish()
            // A selected split drags the whole selection, as one of the selected tabs would.
            if let ids = dragSelection(grabbing: focused) {
                TabDragState.dragged = focused; TabDragState.many = ids
                return TabRow.dragProvider(for: focused)
            }
            TabDragState.group = gid
            return Self.groupDragProvider(gid)
        } preview: {
            if let tab = browser.info(focused) {
                TabEntryDragView(tab: tab, accentHex: spaceAccent, extra: members.count - 1,
                                 count: selected ? browser.sidebarSelection.ids.count : 0)
            }
        }
        .onDrop(of: TabDropDelegate.types, delegate: TabDropDelegate(size: RowSize(height: 0), targetId: gid, drop: drop))
        .padding(.vertical, 3)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name.map { L10n.t("Split view {value} with {count} tabs", ["value": $0, "count": members.count]) } ?? L10n.t("Split view with {count} tabs", ["count": members.count]))
        .contextMenu {
            if selected { selectionMenu() } else { splitMenu(gid: gid, tree: tree, members: members, inPinned: inPinned) }
        }
    }

    /// A split's right-click menu, as in Arc: the split as a whole, then each of its tabs in a submenu.
    @ViewBuilder private func splitMenu(gid: UUID, tree: PaneNode?, members: [TabInfo], inPinned: Bool) -> some View {
        let order = (tree?.readingOrder ?? members.map(\.id)).compactMap { browser.info($0) }
        // Melon's "horizontal" axis puts panes side by side: Arc calls that a vertical split view.
        let sideBySide = (tree.map { !$0.isLeaf && $0.axis == .horizontal }) ?? true
        Button { browser.separateSplitGroup(gid) } label: { Label(L10n.t("Separate All Tabs"), systemImage: "rectangle.split.2x1.slash") }
        Button {
            if browser.addTabToSplitGroup(gid) != nil { openCommandBar(.editURL) }
        } label: { Label(L10n.t("Add Tab…"), systemImage: "plus.rectangle.on.rectangle") }
        .disabled(!browser.canAddTabToSplitGroup(gid))
        Button { browser.transposeSplitGroup(gid) } label: {
            Label(sideBySide ? L10n.t("Convert to Horizontal Split View") : L10n.t("Convert to Vertical Split View"),
                  systemImage: sideBySide ? "rectangle.split.1x2" : "rectangle.split.2x1")
        }
        Divider()
        Button(L10n.t("Tab Options")) {}.disabled(true)
        ForEach(order, id: \.id) { t in
            Menu {
                splitTabMenu(t)
            } label: {
                Label { Text(t.displayTitle) } icon: { Image(nsImage: Self.menuIcon(for: t)) }
            }
        }
        Divider()
        Button { promptSplitIcon(gid) } label: { Label(L10n.t("Change Icon…"), systemImage: "face.smiling") }
        Button { promptRenameSplit(gid, members: order) } label: { Label(L10n.t("Rename…"), systemImage: "pencil") }
        Divider()
        Button { browser.duplicateSplitGroup(gid) } label: { Label(L10n.t("Duplicate"), systemImage: "plus.square.on.square") }
        // Only the Spaces every tab of the split can go to (a tool stays with the computer it runs on).
        let others = model.spaces.filter { sp in sp.id != members.first?.spaceId && members.allSatisfy { browser.canMove($0.id, toSpace: sp.id) } }
        if others.isEmpty {
            Button {} label: { Label(L10n.t("Move to"), systemImage: "arrow.forward.square") }.disabled(true)
        } else {
            Menu {
                ForEach(others, id: \.id) { sp in
                    Button { browser.moveSplitGroup(gid, toSpace: sp.id, follow: true) } label: { SpaceMenuLabel(name: sp.name, icon: model.shownIcon(sp)) }
                }
            } label: { Label(L10n.t("Move to"), systemImage: "arrow.forward.square") }
        }
        Divider()
        Button { browser.archiveSplitGroup(gid) } label: { Label(L10n.t("Archive Item"), systemImage: "archivebox") }
        Button { browser.archiveTabs(belowSplit: gid) } label: { Label(L10n.t("Archive Tabs Below"), systemImage: "arrow.down.to.line") }
            .disabled(inPinned || browser.todayTabs(belowSplit: gid).isEmpty)
        Divider()
        // Every tab of the split closes (pages are asked first); Separate All Tabs keeps them.
        Button(role: .destructive) { browser.closeTabsFromSidebar(order.map(\.id)) } label: { Label(L10n.t("Close Split"), systemImage: "xmark") }
    }

    /// One tab of a split, in its submenu of the split's menu.
    @ViewBuilder private func splitTabMenu(_ t: TabInfo) -> some View {
        let url = t.url.hasPrefix("http") ? URL(string: t.url) : nil
        Button { browser.separateTabFromSplitView(t.id) } label: {
            Label(L10n.t("Separate from Split View"), systemImage: "rectangle.badge.minus")
        }
        Divider()
        // Share ▸ lists the Mac's sharing services for the page, as in Arc.
        let services = url.map { NSSharingService.sharingServices(forItems: [$0]) } ?? []
        if let url, !services.isEmpty {
            Menu {
                ForEach(services, id: \.title) { svc in
                    Button { svc.perform(withItems: [url]) } label: { Label { Text(svc.menuItemTitle) } icon: { Image(nsImage: svc.image) } }
                }
            } label: { Label(L10n.t("Share"), systemImage: "square.and.arrow.up") }
        } else {
            Button {} label: { Label(L10n.t("Share"), systemImage: "square.and.arrow.up") }.disabled(true)
        }
        Button { browser.toggleMute(t.id) } label: {
            Label(t.muted ? L10n.t("Unmute") : L10n.t("Mute"), systemImage: t.muted ? "speaker.wave.2" : "speaker.slash")
        }
        .disabled(!t.audible && !t.muted)
        if browser.hasShareableLink(t.id) {   // a Melon tool has no link to copy
            Button { browser.copyLink(t.id) } label: { Label(L10n.t("Copy Link"), systemImage: "link") }
            Button { browser.copyLinkAsMarkdown(t.id) } label: { Label(L10n.t("Copy Link as Markdown"), systemImage: "text.badge.plus") }
        }
        Button { browser.toggleHeader(t.id) } label: {
            Label(t.hideHeader ? L10n.t("Show Address Bar") : L10n.t("Hide Address Bar"), systemImage: t.hideHeader ? "eye" : "eye.slash")
        }
        Divider()
        Button { browser.archiveTab(t.id) } label: { Label(L10n.t("Archive Item"), systemImage: "archivebox") }
            .disabled(!(t.kind == .web && t.url.hasPrefix("http") && !t.incognito))
    }

    /// A tab's icon for a menu: its favicon (or its tool's symbol), menu-sized.
    static func menuIcon(for tab: TabInfo) -> NSImage {
        let size = NSSize(width: 16, height: 16)
        if tab.kind != .tool, let src = PageIconImages.shared.tabIcon(tab, remember: false)?.image {
            return NSImage(size: size, flipped: false) { r in
                NSGraphicsContext.current?.imageInterpolation = .high
                src.draw(in: r); return true
            }
        }
        let symbol = tab.kind == .tool ? ToolHeader.icon(tab.toolKind ?? BrowserModel.toolKind(for: tab.url) ?? "") : "globe"
        return NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ?? NSImage(size: size)
    }

    private func promptRenameSplit(_ gid: UUID, members: [TabInfo]) {
        let start = browser.splitGroupName(gid) ?? ""
        let alert = NSAlert(); alert.messageText = L10n.t("Rename Split View")
        alert.informativeText = L10n.t("Leave it empty to show the tabs' titles.")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 22)); field.stringValue = start
        field.placeholderString = members.map(\.displayTitle).joined(separator: " | ")
        alert.accessoryView = field
        alert.addButton(withTitle: L10n.t("OK")); alert.addButton(withTitle: L10n.t("Cancel"))
        alert.window.initialFirstResponder = field
        if alert.runModal() == .alertFirstButtonReturn { browser.renameSplitGroup(gid, to: field.stringValue) }
    }

    /// Change Icon…: an emoji for the split. The field opens with the Character Palette; Remove Icon clears it.
    private func promptSplitIcon(_ gid: UUID) {
        let alert = NSAlert(); alert.messageText = L10n.t("Change Icon")
        alert.informativeText = L10n.t("Type or pick an emoji for this split view.")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 80, height: 28))
        field.stringValue = browser.splitGroupIcon(gid) ?? ""
        field.font = .systemFont(ofSize: 18); field.alignment = .center
        alert.accessoryView = field
        alert.addButton(withTitle: L10n.t("OK")); alert.addButton(withTitle: L10n.t("Cancel"))
        if browser.splitGroupIcon(gid) != nil { alert.addButton(withTitle: L10n.t("Remove Icon")) }
        alert.window.initialFirstResponder = field
        DispatchQueue.main.async { NSApp.orderFrontCharacterPalette(field) }
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            // One emoji: the last character typed or picked wins.
            let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            browser.setSplitGroupIcon(gid, text.last.map(String.init))
        case .alertThirdButtonReturn: browser.setSplitGroupIcon(gid, nil)
        default: break
        }
    }

    private static func groupDragProvider(_ gid: UUID) -> NSItemProvider {
        let s = gid.uuidString
        let p = NSItemProvider()
        p.registerDataRepresentation(forTypeIdentifier: UTType.melonSplitGroup.identifier, visibility: .ownProcess) { done in
            done(Data(s.utf8), nil); return nil
        }
        return p
    }

    /// A pane header's right-click menu: what right-clicking its tab in the sidebar gives.
    @ViewBuilder func headerMenu(_ id: UUID) -> some View {
        if let tab = browser.info(id) {
            if browser.sidebarSelection.contains(id) {
                selectionMenu()
            } else if let gid = tab.splitId {
                let members = browser.splitGroupTabs(gid).compactMap { browser.info($0) }
                splitMenu(gid: gid, tree: browser.paneTreeForGroup(gid, members: members.map(\.id)), members: members,
                          inPinned: members.contains { $0.listPinned || $0.folderId != nil })
            } else if tab.pinned {
                favoriteMenu(tab)
            } else {
                // The row's own menu; with no row to type in, a rename is asked for in a sheet.
                tabRow(tab, depth: 0).menuItems(onRename: { promptRenameTab(tab) })
            }
        }
    }

    private func tabRow(_ tab: TabInfo, depth: Int) -> TabRow {
        let inPinned = tab.listPinned || tab.folderId != nil
        let selected = browser.sidebarSelection.contains(tab.id)
        return TabRow(tab: tab, active: tab.id == browser.activeTabId, depth: depth, inPinnedSection: inPinned,
               canMoveUp: browser.canMoveTab(tab.id, by: -1),
               canMoveDown: browser.canMoveTab(tab.id, by: 1),
               folders: browser.visibleFolders,
               select: { browser.select(tab.id) },
               close: { browser.closeFromSidebar(tab.id) },
               closeAction: SidebarCloseAction.of(inPinnedSection: inPinned, asleep: !browser.awakeTabs.contains(tab.id),
                                                  active: tab.id == browser.activeTabId),
               pin: { Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) { browser.togglePinnedSection(tab.id) } },
               favorite: { browser.togglePin(tab.id) },
               everywhere: tab.kind == .web && !tab.incognito && !browser.isPrivateWindow
                   ? ({ browser.setEverywhere(tab.id, !tab.everywhere) } as () -> Void) : nil,
               remove: { browser.requestCloseTab(tab.id, force: true) },
               duplicate: { browser.duplicate(tab.id) },
               reload: browser.awakeTabs.contains(tab.id) ? ({ browser.reload(tab.id) } as () -> Void) : nil,
               copyLink: browser.hasShareableLink(tab.id) ? ({ browser.copyLink(tab.id) } as () -> Void) : nil,
               closeOthers: { browser.closeOthers(tab.id) },
               sleepMenu: tab.kind == .web ? TabSleepMenu(browser: browser, id: tab.id) : nil,
               moveUp: { browser.moveTab(tab.id, by: -1) },
               moveDown: { browser.moveTab(tab.id, by: 1) },
               drop: inPinned ? pinnedDrop(tab.id, in: tab.folderId, depth: depth, isFolder: false, expanded: false) : todayDrop(tab.id),
               mute: { browser.toggleMute(tab.id) },
               archive: { browser.archiveTab(tab.id) },
               otherSpaces: model.spaces.filter { $0.id != tab.spaceId && browser.canMove(tab.id, toSpace: $0.id) }.map { (id: $0.id, name: $0.name, icon: model.shownIcon($0)) },
               moveToSpace: { browser.moveTab(tab.id, toSpace: $0, follow: true) },
               toggleHeader: { browser.toggleHeader(tab.id) },
               addToNewFolder: { browser.newFolder(containing: tab.id) },
               moveToFolder: { f in Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) { browser.moveToFolder(tab.id, f) } },
               rename: { browser.renameTab(tab.id, to: $0) },
               selected: selected,
               selectionCount: selected ? browser.sidebarSelection.ids.count : 0,
               modifierClick: { browser.sidebarClick(tab.id) },
               dragSelection: { dragSelection(grabbing: tab.id) },
               selectionMenu: selected ? { AnyView(selectionMenu()) } : nil,
               backToPinned: { browser.backToPinnedURL(tab.id) },
               separateFromPinned: { Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) { browser.separateFromPinned(tab.id) } },
               replacePinnedURL: { browser.replacePinnedURLWithCurrent(tab.id) },
               editPinnedPage: { editPinnedPage(tab.id) },
               selectNeighbor: { d in
                   let list = open
                   guard let i = list.firstIndex(where: { $0.id == tab.id }), list.indices.contains(i + d) else { return }
                   TabKeyNav.pending = list[i + d].id
                   browser.select(list[i + d].id)
                   DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { TabKeyNav.pending = nil }
               })
    }

    /// A drag starting on `id`: the selection when `id` is in it, else just that row (and the selection goes, as in
    /// Finder and Arc).
    private func dragSelection(grabbing id: UUID) -> [UUID]? {
        if let ids = browser.selectedTabs(including: id) { return ids }
        browser.clearSidebarSelection()
        return nil
    }

    /// The right-click menu of a row in the selection: it acts on every selected tab (a selected split's too).
    @ViewBuilder private func selectionMenu() -> some View {
        let ids = browser.selectedTabsInOrder
        let n = ids.count
        let tabs = ids.compactMap { browser.info($0) }
        let allPinned = !tabs.isEmpty && tabs.allSatisfy { $0.listPinned || $0.folderId != nil }
        let archivable = tabs.filter { $0.kind == .web && $0.url.hasPrefix("http") && !$0.incognito && !$0.listPinned && $0.folderId == nil }
        let noun = n
        Button(allPinned ? L10n.tn(noun, "Unpin Tab", "Unpin {count} Tabs") : L10n.tn(noun, "Pin Tab", "Pin {count} Tabs")) {
            Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
                if allPinned { browser.moveTabs(ids, to: .today(before: todayLine.first)) }
                else { browser.moveTabs(ids, to: .pinned(parent: nil, before: nil)) }
            }
        }
        Button(L10n.t("Add {noun} to Favorites", ["noun": noun])) { browser.moveTabs(ids, to: .favorites) }
        Menu(L10n.t("Move to Folder")) {
            Button(L10n.t("New Folder…")) {
                let f = browser.newFolder()
                browser.moveTabs(ids, to: .pinned(parent: f, before: nil))
            }
            if !browser.visibleFolders.isEmpty { Divider() }
            ForEach(browser.visibleFolders) { f in
                Button(f.name) { browser.moveTabs(ids, to: .pinned(parent: f.id, before: nil)) }
                    .disabled(tabs.allSatisfy { $0.folderId == f.id })
            }
            if tabs.contains(where: { $0.folderId != nil }) {
                Divider()
                Button(L10n.t("Remove from Folder")) {
                    browser.moveTabs(tabs.filter { $0.folderId != nil }.map(\.id), to: .pinned(parent: nil, before: nil))
                }
            }
        }
        let others = model.spaces.filter { sp in sp.id != browser.currentSpaceId && ids.contains { browser.canMove($0, toSpace: sp.id) } }
        if !others.isEmpty {
            Menu(L10n.t("Move to Space")) {
                ForEach(others, id: \.id) { sp in
                    Button { browser.moveTabs(ids, toSpace: sp.id, follow: true) } label: { SpaceMenuLabel(name: sp.name, icon: model.shownIcon(sp)) }
                }
            }
        }
        Button(L10n.t("Duplicate {noun}", ["noun": noun])) { browser.performBatch { for id in ids { browser.duplicate(id) } } }
        // Every selected page's link, one per line (tools have none).
        let links = tabs.filter { $0.kind == .web && !$0.url.isEmpty && !$0.url.hasPrefix("melon:") }.map(\.url)
        if !links.isEmpty {
            Button(L10n.tn(links.count, "Copy Link", "Copy {count} Links")) { NSPasteboard.general.copyURLs(links) }
        }
        Divider()
        if !archivable.isEmpty {
            Button(L10n.tn(archivable.count, "Archive Tab", "Archive {count} Tabs")) {
                browser.performBatch { for t in archivable { browser.archiveTab(t.id) } }
                browser.clearSidebarSelection()
            }
        }
        Button(L10n.t("Close {noun}", ["noun": noun])) { browser.closeTabsFromSidebar(ids) }
        Divider()
        Button(L10n.t("Deselect All")) { browser.clearSidebarSelection() }
    }

    /// A Favorite's right-click menu: what a tab row offers, minus what only makes sense in a list (moving up and down,
    /// folders).
    @ViewBuilder private func favoriteMenu(_ tab: TabInfo) -> some View {
        // Its own page (Arc's pinned URL), as a Pinned tab has: go back to it, keep the page it browsed to, or change it.
        if tab.pinnedURL != nil {
            let away = tab.splitId == nil && tab.isAwayFromPinned
            if away {
                Button(L10n.t("Back to Pinned URL")) { browser.backToPinnedURL(tab.id) }
                Button(L10n.t("Separate From Pinned Tab")) {
                    Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) { browser.separateFromPinned(tab.id) }
                }
            }
            if tab.kind == .web {
                Menu(L10n.t("Edit Pinned Page")) {
                    Button(L10n.t("Replace Pinned URL with Current")) { browser.replacePinnedURLWithCurrent(tab.id) }.disabled(!away)
                    Button(L10n.t("Edit…")) { editPinnedPage(tab.id) }
                }
            } else if away {
                // A tool's address isn't shown or typed: only what it shows now can become its pinned page.
                Button(L10n.t("Replace Pinned URL with Current")) { browser.replacePinnedURLWithCurrent(tab.id) }
            }
            Divider()
        }
        Button(L10n.t("Reload")) { browser.reload(tab.id) }.disabled(!browser.awakeTabs.contains(tab.id))
        Divider()
        Button(L10n.t("Rename…")) { promptRenameTab(tab) }
        if tab.kind == .web && !browser.isPrivateWindow {
            Toggle(L10n.t("Show in All Spaces"), isOn: Binding(get: { tab.everywhere }, set: { browser.setEverywhere(tab.id, $0) }))
        }
        Button(L10n.t("Remove from Favorites")) { browser.setPinned(tab.id, false) }
        Button(L10n.t("Move to Pinned")) { browser.placeInPinned(tab.id, in: nil, before: nil) }
        Button(tab.muted ? L10n.t("Unmute Tab") : L10n.t("Mute Tab")) { browser.toggleMute(tab.id) }
        Button(tab.hideHeader ? L10n.t("Show Address Bar") : L10n.t("Hide Address Bar")) { browser.toggleHeader(tab.id) }
        Button(L10n.t("Duplicate")) { browser.duplicate(tab.id) }
        if browser.hasShareableLink(tab.id) { Button(L10n.t("Copy Link")) { browser.copyLink(tab.id) } }
        let others = tab.everywhere ? [] : model.spaces.filter { $0.id != tab.spaceId && browser.canMove(tab.id, toSpace: $0.id) }
        if !others.isEmpty {
            Menu(L10n.t("Move to Space")) {
                ForEach(others, id: \.id) { sp in
                    Button { browser.moveTab(tab.id, toSpace: sp.id, follow: true) } label: { SpaceMenuLabel(name: sp.name, icon: model.shownIcon(sp)) }
                }
            }
        }
        Divider()
        Button(L10n.t("Close Tab")) { browser.requestCloseTab(tab.id) }
        Button(L10n.t("Remove from Sidebar"), role: .destructive) { browser.requestCloseTab(tab.id, force: true) }
        Button(L10n.t("Close Other Tabs")) { browser.closeOthers(tab.id) }
        if tab.kind == .web {
            Divider()
            TabSleepMenu(browser: browser, id: tab.id)
        }
    }

    private func promptRenameTab(_ tab: TabInfo) {
        let start = tab.customTitle ?? tab.displayTitle
        // OK on the unchanged name sets nothing, so the tab keeps following the page's title.
        if let name = textPrompt(L10n.t("Rename Tab"), L10n.t("Leave it empty to use the page's title."), start),
           name.trimmingCharacters(in: .whitespacesAndNewlines) != start.trimmingCharacters(in: .whitespacesAndNewlines) {
            browser.renameTab(tab.id, to: name)
        }
    }

    private func textPrompt(_ title: String, _ info: String, _ initial: String) -> String? {
        let alert = NSAlert(); alert.messageText = title; alert.informativeText = info
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 22)); field.stringValue = initial
        alert.accessoryView = field
        alert.addButton(withTitle: L10n.t("OK")); alert.addButton(withTitle: L10n.t("Cancel"))
        return alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil
    }
    /// Edit Pinned Page ▸ Edit…: the pinned tab's name and its pinned URL, in a small sheet on the window.
    private func editPinnedPage(_ id: UUID) {
        guard let t = browser.info(id) else { return }
        let alert = NSAlert()
        alert.messageText = L10n.t("Edit Pinned Page")
        alert.informativeText = L10n.t("The page this pinned tab goes back to. Leave the name empty to use the page's title.")
        let name = NSTextField(frame: NSRect(x: 0, y: 30, width: 300, height: 22))
        name.stringValue = t.customTitle ?? ""
        name.placeholderString = t.pinnedTitle ?? t.title
        let url = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 22))
        url.stringValue = t.pinnedURL ?? t.url
        url.placeholderString = L10n.t("URL")
        let box = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 52))
        box.addSubview(name); box.addSubview(url)
        alert.accessoryView = box
        alert.addButton(withTitle: L10n.t("Save")); alert.addButton(withTitle: L10n.t("Cancel"))
        alert.window.initialFirstResponder = url
        let save = { [browser] (r: NSApplication.ModalResponse) in
            guard r == .alertFirstButtonReturn else { return }
            browser.setPinnedURL(id, to: url.stringValue, name: name.stringValue)
        }
        if let w = NSApp.keyWindow ?? NSApp.mainWindow { alert.beginSheetModal(for: w, completionHandler: save) } else { save(alert.runModal()) }
    }

    private func promptRenameSpace(_ space: Space) {
        if let n = textPrompt(L10n.t("Rename Space"), "", space.name) { model.renameSpace(space.id, to: n) }
    }
    private func editSpace(_ space: Space) {
        guard let w = NSApp.keyWindow ?? NSApp.mainWindow else { return }
        SpaceEditor.present(space: space, model: model, over: w)
    }
    private func confirmDeleteSpace(_ space: Space) {
        SpaceDeleteDialog.present(space: space, tabCount: browser.tabs.filter { $0.spaceId == space.id }.count, model: model,
                                  over: browser.hostView?.window)
    }

    private var newTabButton: some View {
        Button { openCommandBar(.newTab) } label: {
            HStack(spacing: TabDensity.iconGap) {
                Image(systemName: "plus").font(.system(size: 12, weight: .semibold)).frame(width: Theme.look.density.iconSize)
                Text(L10n.t("New Tab")).font(.system(size: Theme.look.density.titleSize))
                Spacer()
            }
            .foregroundStyle(Theme.frameTextMuted(spaceAccent))
            .padding(.leading, TabDensity.rowInset).padding(.trailing, 8).frame(height: Theme.look.density.rowHeight)
            .contentShape(Rectangle())
            .modifier(ChromeHover(accentHex: spaceAccent, radius: 8))
        }
        .buttonStyle(.plain)
        // Dropping here puts a tab (or a split) at the top of Today.
        .overlay(alignment: .bottom) { if newTabDropTargeted { DropBar().offset(y: 2) } }
        .onDrop(of: TabDropDelegate.types, isTargeted: $newTabDropTargeted) { providers in
            let first = todayLine.first
            switch SidebarDragged.current(providers) {
            case .tab(let id)?: SidebarDragged.finish(); browser.placeInToday(id, before: first); return true
            case .group(let g)?: SidebarDragged.finish(); browser.placeSplitGroupInToday(g, before: first); return true
            case .tabs(let ids)?: SidebarDragged.finish(); browser.moveTabs(ids, to: .today(before: first)); return true
            case .folder?: return false
            case nil: return TabRow.loadDraggedID(providers) { browser.placeInToday($0, before: first) }
            }
        }
        .accessibilityLabel(L10n.t("New Tab"))
        .accessibilityHint(L10n.t("Opens the address bar to start a new tab"))
    }

    // MARK: - Bottom spaces bar

    /// With the Spaces in a column, the bar's update / crash notices still sit at the bottom of the tab list.
    private var railFooter: some View {
        VStack(spacing: 0) {
            CrashNoticeRow(accentHex: spaceAccent).padding(.horizontal, 8).padding(.top, 6)
            UpdateReadyRow(accentHex: spaceAccent).padding(.horizontal, 8).padding(.vertical, 6)
        }
    }

    private var spaceBar: some View {
        VStack(spacing: 0) {
            CrashNoticeRow(accentHex: spaceAccent).padding(.horizontal, 8).padding(.top, 6)
            UpdateReadyRow(accentHex: spaceAccent).padding(.horizontal, 8).padding(.top, 6)
            SpaceSwitcher(
                model: model, accentHex: spaceAccent,
                select: { id in model.activeSpaceId = id; browser.currentSpaceId = id },
                onNew: onNewSpace,
                browser: browser,
                edit: { editSpace($0) }, rename: { sp in sp.id == model.activeSpaceId ? startSpaceRename() : promptRenameSpace(sp) }, delete: { confirmDeleteSpace($0) })
            .padding(.horizontal, 8).padding(.vertical, 9)
        }
    }
}

/// Shown above the Space switcher once an update is downloaded and verified (Arc puts "Update" in the same spot).
private struct UpdateReadyRow: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var updater = Updater.shared
    var accentHex: String?

    var body: some View {
        if updater.phase == .ready, updater.release != nil {
            HStack(spacing: 7) {
                Image(systemName: "arrow.down.circle.fill").font(.system(size: 12))
                Text(L10n.t("New Melon Version Available")).font(.system(size: 12, weight: .medium)).lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .foregroundStyle(Theme.frameText(accentHex))
            .frame(maxWidth: .infinity).frame(height: 30)
            .sidebarGlass(RoundedRectangle(cornerRadius: 9, style: .continuous), light: Theme.frameIsLight(accentHex), shadow: false)
            .contentShape(Rectangle())
            .modifier(ChromeHover(accentHex: accentHex, radius: 9))
            .onTapGesture { updater.restartToUpdate() }
            .help(L10n.t("Restart Melon to install the update"))
            .a11yButton(L10n.t("New Melon version available. Restart to update"), activate: { updater.restartToUpdate() })
        }
    }
}

/// After a crash in an earlier run (official builds, automatic reports off): ask once whether to send the report.
private struct CrashNoticeRow: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var diagnostics = Diagnostics.shared
    var accentHex: String?

    var body: some View {
        if diagnostics.pendingCrash != nil {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.bubble").font(.system(size: 11.5))
                Text(L10n.t("Melon quit unexpectedly")).font(.system(size: 11.5, weight: .medium)).lineLimit(1).minimumScaleFactor(0.85)
                Spacer(minLength: 2)
                Button(diagnostics.sendingCrash ? L10n.t("Sending…") : L10n.t("Send Report")) { diagnostics.sendPendingCrash() }
                    .buttonStyle(.plain).font(.system(size: 11.5, weight: .semibold))
                    .disabled(diagnostics.sendingCrash)
                    .help(L10n.t("Send the crash report to Melon, without your pages, tabs or files"))
                Button { diagnostics.dismissPendingCrash() } label: {
                    Image(systemName: "xmark").font(.system(size: 9.5, weight: .semibold)).frame(width: 16, height: 16)
                }
                .buttonStyle(.plain).help(L10n.t("Don't send")).accessibilityLabel(L10n.t("Don't send"))
            }
            .foregroundStyle(Theme.frameText(accentHex))
            .padding(.leading, 10).padding(.trailing, 7)
            .frame(maxWidth: .infinity).frame(height: 30)
            .sidebarGlass(RoundedRectangle(cornerRadius: 9, style: .continuous), light: Theme.frameIsLight(accentHex), shadow: false)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L10n.t("Melon quit unexpectedly"))
        }
    }
}

// MARK: - Space switcher

extension Notification.Name {
    /// Asks the window's sidebar to show the archived tabs (the object is that window's BrowserModel).
    static let melonShowArchive = Notification.Name("melonShowArchive")
}

/// The bottom Space switcher: one evenly spaced, centred row of Spaces, with New Space at the end. Each Space shows its
/// icon when it has one; one without an icon is a small dot (Icons style shows its initial instead). The current Space
/// sits on a raised plate, or in Orbs style becomes an orb of its own colors. The spacing opens up when there are few
/// Spaces and tightens when there are many; past what fits, the row scrolls sideways, keeps the current Space in view
/// and fades at its edges. Items drag to reorder.
private struct SpaceSwitcher: View {
    @ObservedObject var model: AppModel
    @ObservedObject private var badges = AgentBadges.shared
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the switcher style
    var accentHex: String?
    /// A column down the sidebar's left edge instead of the row along its bottom.
    var vertical = false
    /// The column is all the sidebar shows: no room beside a tile for the name bubble, so the system tooltip names it.
    var compact = false
    var select: (String) -> Void
    var onNew: () -> Void
    @ObservedObject var browser: BrowserModel
    @State private var archiveAnchor = PanelAnchor()
    var edit: (Space) -> Void
    var rename: (Space) -> Void
    var delete: (Space) -> Void

    private let slot: CGFloat = 38
    private static let railTile: CGFloat = 34
    private static let railGap: CGFloat = 8
    /// With many Spaces the tiles shrink down to this before the row starts scrolling.
    private let minSlot: CGFloat = 30
    /// The least room between two tiles, so the row never looks packed (and a tile's badges have room).
    private let minGap: CGFloat = 6
    /// New Space: it slides in on the right while the pointer is over the switcher, and the row gives up that room
    /// (faded at its edge). The rest of the time the Spaces have the whole width.
    private let plusW: CGFloat = 30
    /// How far in from a cut edge the row fades out.
    private let fadeW: CGFloat = 22
    @State private var switcherHovered = false
    /// The switcher row's scroll view, for a smooth scroll to the active Space (see `SwitcherScroller`).
    @State private var scroller = SwitcherScroller()

    /// Arc-style name bubble: the Space under the pointer, and the one whose name is showing.
    @State private var hovered: String?
    @State private var tipShown: String?
    @State private var tipHiddenAt = Date.distantPast
    @State private var tipWidth: CGFloat = 60
    /// The scrolling row is at its start / end (no fade on that side).
    @State private var atStart = true
    @State private var atEnd = false
    @State private var scrollWidth: CGFloat = 0

    private func spaceA11yLabel(_ space: Space) -> String {
        var l = space.name
        if space.folder?.ssh != nil { l += L10n.t(", remote, ") + RemoteStatusPill.label(model.remoteConn[space.id]) }
        let b = badges.badge(space: space.id)
        if !b.isEmpty { l += ", " + b.label }
        return l
    }

    /// The left-edge column: tiles stacked top to bottom (scrolling when there are many), New Space under them.
    private var verticalBody: some View {
        VStack(spacing: 4) {
            GeometryReader { geo in
                ScrollViewReader { proxy in
                    ScrollView(.vertical, showsIndicators: false) {
                        row(model.spaces, gap: Self.railGap, size: Self.railTile)
                            .padding(.vertical, 6).padding(.horizontal, 4)
                            .frame(maxWidth: .infinity)
                            .background(EnclosingScrollViewFinder { sv in
                                scroller.vertical = true
                                scroller.attach(sv) { start, end in
                                    if start != atStart || end != atEnd {
                                        Motion.with(.easeOut(duration: 0.15)) { atStart = start; atEnd = end }
                                    }
                                }
                            })
                    }
                    // Past what fits, it fades at the cut edges and keeps the current Space in view, like the row.
                    .mask(edgeFade(length: geo.size.height, leading: !atStart, trailing: !atEnd, axis: .vertical))
                    .onAppear { proxy.scrollTo(model.activeSpaceId) }
                    .onChange(of: model.activeSpaceId) { id in
                        guard let i = model.spaces.firstIndex(where: { $0.id == id }) else { return }
                        let center = 6 + CGFloat(i) * (Self.railTile + Self.railGap) + Self.railTile / 2
                        if !scroller.glide(toCenter: center, animated: !A11y.reduceMotion) { proxy.scrollTo(id) }
                    }
                }
            }
            newSpaceButton.frame(width: Self.railTile, height: Self.railTile)
        }
        .frame(width: ChromeMetrics.railColumn)
        .background(PanelAnchorReader(anchor: archiveAnchor))
        .overlayPreferenceValue(SpaceTileAnchors.self) { anchors in
            GeometryReader { proxy in
                if let id = tipShown, let a = anchors[id], let space = model.spaces.first(where: { $0.id == id }) {
                    let r = proxy[a]
                    SpaceNameBubble(name: space.name, detail: space.folder?.ssh != nil ? RemoteStatusPill.label(model.remoteConn[id]) : nil)
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { tipWidth = $0 }
                        // To the right of the tile, over the tab list.
                        .position(x: r.maxX + 8 + tipWidth / 2, y: r.midY)
                        .transition(.opacity)
                }
            }
            .allowsHitTesting(false)
            .animation(Motion.anim(.spring(response: 0.22, dampingFraction: 0.86)), value: tipShown)
        }
        .onReceive(NotificationCenter.default.publisher(for: .melonShowArchive)) { note in
            if (note.object as? BrowserModel) === browser { showArchive() }
        }
    }

    var body: some View {
        if vertical { verticalBody } else { horizontalBody }
    }

    private var horizontalBody: some View {
        GeometryReader { geo in
            let spaces = model.spaces
            let full = geo.size.width
            let avail = max(slot, full - 12)
            let n = CGFloat(spaces.count)
            // Tiles keep their full size while they fit with snug gaps, then shrink (down to minSlot) so more Spaces
            // fit before the row has to scroll.
            let size = n > 0 ? min(slot, max(minSlot, (avail - max(0, n - 1) * minGap) / n)) : slot
            // Room per gap if the row filled the width, kept between comfortable and airy.
            let gap = n > 1 ? min(14, max(minGap, (avail - n * size) / (n - 1))) : 0
            let overflows = n * size + max(0, n - 1) * gap > avail + 0.5
            // The part of the width the row shows: all of it, less the + while hovered.
            let shown = full - (switcherHovered ? plusW : 0)
            ZStack(alignment: .trailing) {
                Group {
                    if overflows {
                        ScrollViewReader { proxy in
                            ScrollView(.horizontal, showsIndicators: false) {
                                row(spaces, gap: minGap, size: size)
                                    .padding(.horizontal, 6)
                                    // Room above and below the tiles so their status dots aren't cut off by the scroll view.
                                    .padding(.vertical, 6)
                                    .background(EnclosingScrollViewFinder { sv in
                                        scroller.attach(sv) { start, end in
                                            if start != atStart || end != atEnd {
                                                Motion.with(.easeOut(duration: 0.15)) { atStart = start; atEnd = end }
                                            }
                                        }
                                    })
                                    .background(GeometryReader { g in
                                        Color.clear.preference(key: SwitcherScrollEdges.self,
                                                               value: g.frame(in: .named("spaceSwitcherScroll")))
                                    })
                            }
                            .coordinateSpace(name: "spaceSwitcherScroll")
                            // Fade only the side that has more Spaces to scroll to.
                            .mask(edgeFade(length: shown, leading: !atStart, trailing: !atEnd))
                            // The mask covers the room above and below the tiles too, so badges aren't cut off.
                            .padding(.vertical, -6)

                            .background(GeometryReader { g in Color.clear.onAppear { scrollWidth = g.size.width }
                                .onChange(of: g.size.width) { scrollWidth = $0 } })
                            .onAppear { proxy.scrollTo(model.activeSpaceId, anchor: .center) }
                            .onChange(of: model.activeSpaceId) { id in
                                // SwiftUI's scrollTo jumps on macOS whatever the animation: the scroll view itself glides
                                // to the new Space's tile (centred), as the sidebar slides over to it.
                                guard let i = spaces.firstIndex(where: { $0.id == id }) else { return }
                                let center = 6 + CGFloat(i) * (size + minGap) + size / 2
                                if !scroller.glide(toCenter: center, animated: !A11y.reduceMotion) { proxy.scrollTo(id, anchor: .center) }
                            }
                        }
                        .frame(width: shown)
                    } else {
                        // Laid out across the whole width (it doesn't reflow on hover); the + trims its right end, faded.
                        row(spaces, gap: gap, size: size)
                            .frame(width: full)
                            .padding(.vertical, 6)
                            .frame(width: shown, alignment: .leading)
                            .mask(edgeFade(length: shown, leading: false, trailing: switcherHovered))
                            .padding(.vertical, -6)
                    }
                }
                .frame(width: full, alignment: .leading)
                newSpaceButton
                    .opacity(switcherHovered ? 1 : 0)
                    .offset(x: switcherHovered ? 0 : 8)
            }
            .animation(.easeOut(duration: 0.18), value: switcherHovered)
            .background(PanelAnchorReader(anchor: archiveAnchor))
            .frame(width: geo.size.width, height: geo.size.height)
            .contentShape(Rectangle())
            .onHover { switcherHovered = $0 }
        }
        .frame(height: 40)
        .overlayPreferenceValue(SpaceTileAnchors.self) { anchors in
            GeometryReader { proxy in
                if let id = tipShown, let a = anchors[id], let space = model.spaces.first(where: { $0.id == id }) {
                    let r = proxy[a]
                    let half = tipWidth / 2
                    SpaceNameBubble(name: space.name, detail: space.folder?.ssh != nil ? RemoteStatusPill.label(model.remoteConn[id]) : nil)
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { tipWidth = $0 }
                        // Above the tile, kept inside the sidebar at either end of the row.
                        .position(x: min(max(r.midX, half + 2), proxy.size.width - half - 2), y: r.minY - 19)
                        .transition(.opacity.combined(with: .scale(scale: 0.92, anchor: .bottom)))
                }
            }
            .allowsHitTesting(false)
            .animation(Motion.anim(.spring(response: 0.22, dampingFraction: 0.86)), value: tipShown)
        }
        .onReceive(NotificationCenter.default.publisher(for: .melonShowArchive)) { note in
            if (note.object as? BrowserModel) === browser { showArchive() }
        }
        .onAppear {
            // Dev: `-melonTestSpaceTip <n>` shows the n-th Space's name bubble (screenshots without moving the pointer).
            // Dev: `-melonTestSwitcherHover YES` shows the switcher as hovered (the + in, the row trimmed).
            if UserDefaults.standard.bool(forKey: "melonTestSwitcherHover") { switcherHovered = true }
            let n = UserDefaults.standard.integer(forKey: "melonTestSpaceTip")
            if n > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { if model.spaces.indices.contains(n - 1) { tipShown = model.spaces[n - 1].id } } }
        }
    }

    /// Arc's timing: the first name waits a moment; once one is up, moving along the row shows the next at once.
    private func hoverChanged(_ id: String, _ inside: Bool) {
        if inside {
            hovered = id
            if tipShown != nil || Date().timeIntervalSince(tipHiddenAt) < 0.6 {
                tipShown = id
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { if hovered == id, SpaceDragState.dragged == nil { tipShown = id } }
            }
        } else if hovered == id {
            hovered = nil
            // A short grace period, so passing over the gap between two Spaces doesn't blink the bubble.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                if hovered == nil, tipShown != nil { tipShown = nil; tipHiddenAt = Date() }
            }
        }
    }

    private func hideTip() {
        if tipShown != nil { tipHiddenAt = .distantPast }
        tipShown = nil
    }

    private func row(_ spaces: [Space], gap: CGFloat, size: CGFloat) -> some View {
        let layout = vertical ? AnyLayout(VStackLayout(spacing: gap)) : AnyLayout(HStackLayout(spacing: gap))
        return layout {
            ForEach(spaces) { space in
                let isActive = space.id == model.activeSpaceId
                SpaceTile(space: { var s = space; s.icon = model.shownIcon(space); return s }(), active: isActive, size: size,
                          badge: badges.badge(space: space.id),
                          remote: space.folder?.ssh != nil,
                          conn: model.remoteConn[space.id]?.state,
                          accentHex: accentHex,
                          onHover: { if !compact { hoverChanged(space.id, $0) } })
                    .help(compact ? space.name : "")
                    .id(space.id)
                    // A tile's badges stick out past its corner: keep them above the next tile.
                    .zIndex(!badges.badge(space: space.id).isEmpty || space.folder?.ssh != nil ? 1 : 0)
                    .anchorPreference(key: SpaceTileAnchors.self, value: .bounds) { [space.id: $0] }
                    .contentShape(Rectangle())
                    .onTapGesture { hideTip(); select(space.id) }
                    .a11yButton(spaceA11yLabel(space), value: isActive ? L10n.t("Current space") : nil,
                                hint: L10n.t("Switch to this space"), selected: isActive, activate: { select(space.id) },
                                actions: [A11yAction(L10n.t("Edit Space")) { edit(space) }, A11yAction(L10n.t("Rename Space")) { rename(space) }])
                    .a11yKeyboard(cornerRadius: 9, activate: { select(space.id) })
                    .contextMenu {
                        Button(L10n.t("Edit Space…")) { edit(space) }
                        Button(L10n.t("Rename…")) { rename(space) }
                        if space.folder?.ssh != nil {
                            Divider()
                            if model.isDisconnected(space.id) {
                                Button(L10n.t("Connect")) { model.connectSpace(space.id) }
                            } else {
                                Button(L10n.t("Disconnect")) { model.disconnectSpace(space.id) }
                            }
                        }
                        Divider()
                        Button(L10n.t("Archived Tabs…")) { showArchive() }
                        Divider()
                        Button(L10n.t("Delete Space"), role: .destructive) { delete(space) }.disabled(model.spaces.count <= 1)
                    }
                    // No drag image: the tile itself moves through the switcher as you drag (a copy under the pointer
                    // showed the Space twice). A clear 1-point preview, since an empty one makes AppKit draw a default.
                    .onDrag { hideTip(); SpaceDragState.dragged = space.id; return Self.dragProvider(for: space.id) } preview: {
                        Color.clear.frame(width: 1, height: 1)
                    }
                    .onDrop(of: SpaceDropDelegate.types, delegate: SpaceDropDelegate(targetId: space.id, model: model,
                                                                                     springOpen: { hideTip(); select(space.id) }))
            }
        }
        .animation(Motion.anim(.spring(response: 0.32, dampingFraction: 0.85)), value: model.spaces.map(\.id))
        // Let go between two tiles (or past the ends): keep the order the drag got to.
        .onDrop(of: [.melonSpace], delegate: SpaceDropDelegate(targetId: nil, model: model))
    }

    /// The drag carries the switcher's own private type: the drop targets only accept `surf.melon.space` (a plain
    /// string never reached them, so Spaces couldn't be reordered), and web views ignore it.
    static func dragProvider(for id: String) -> NSItemProvider {
        let p = NSItemProvider()
        p.registerDataRepresentation(forTypeIdentifier: UTType.melonSpace.identifier, visibility: .ownProcess) { done in
            done(Data(id.utf8), nil); return nil
        }
        return p
    }

    private var newSpaceButton: some View {
        Image(systemName: "plus")
            .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.frameTextMuted(accentHex))
            .frame(width: plusW - 4, height: slot)
            .contentShape(Rectangle())
            .modifier(ChromeHover(accentHex: accentHex, radius: 9))
            .onTapGesture { onNew() }
            .help(L10n.t("New Space"))
            .a11yButton(L10n.t("New Space"), activate: onNew)
            .a11yKeyboard(cornerRadius: 9, activate: onNew)
            .contextMenu { Button(L10n.t("Archived Tabs…")) { showArchive() } }
    }

    /// A mask that fades the row out over `fadeW` at a cut edge instead of clipping it hard.
    private func edgeFade(length: CGFloat, leading: Bool, trailing: Bool, axis: Axis = .horizontal) -> some View {
        let f = min(0.45, fadeW / max(length, 1))
        return LinearGradient(stops: [.init(color: leading ? .clear : .black, location: 0),
                                      .init(color: .black, location: f),
                                      .init(color: .black, location: 1 - f),
                                      .init(color: trailing ? .clear : .black, location: 1)],
                              startPoint: axis == .horizontal ? .leading : .top, endPoint: axis == .horizontal ? .trailing : .bottom)
    }

    private func showArchive() {
        ArchivePopover.toggle(from: archiveAnchor, store: ArchiveStore.shared, spaceId: browser.currentSpaceId) { browser.restoreArchived($0) }
    }
}

/// The scrolling Space row's content frame in its scroll view, to tell when it's at either end.
private struct SwitcherScrollEdges: PreferenceKey {
    static var defaultValue: CGRect = .zero
    static func reduce(value: inout CGRect, nextValue: () -> CGRect) { value = nextValue() }
}

/// Where each Space tile sits, for placing the name bubble over the right one.
private struct SpaceTileAnchors: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] = [:]
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

/// Arc's Space tooltip: a small dark label right above the Space, instead of the system's yellow tooltip.
private struct SpaceNameBubble: View {
    let name: String
    var detail: String?

    var body: some View {
        HStack(spacing: 5) {
            Text(name).font(.system(size: 12, weight: .semibold))
            if let detail {
                Text(detail).font(.system(size: 11)).foregroundStyle(.white.opacity(0.6))
            }
        }
        .lineLimit(1)
        .foregroundStyle(.white)
        .padding(.horizontal, 9)
        .frame(height: 24)
        .modifier(BubbleSurface())
        .shadow(color: .black.opacity(0.25), radius: 6, y: 2)
        .fixedSize()
    }
}

/// The round button that scrolls the sidebar back to the current tab: the system's glass button on macOS 26, a white
/// disc before it.
private struct ScrollToTabButton: View {
    let up: Bool
    let light: Bool
    let action: () -> Void

    var body: some View {
        let icon = Image(systemName: up ? "arrow.up" : "arrow.down").font(.system(size: 13, weight: .semibold))
        if #available(macOS 26, *) {
            Button(action: action) { icon.frame(width: 16, height: 16) }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
                .environment(\.colorScheme, light ? .light : .dark)
        } else {
            Button(action: action) {
                icon.foregroundStyle(Color.black.opacity(0.78))
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(Color.white.opacity(0.96)))
                    .shadow(color: Color.black.opacity(0.22), radius: 6, y: 2)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
        }
    }
}

/// The Space name bubble's surface: dark Liquid Glass, or the dark rounded label before macOS 26.
private struct BubbleSurface: ViewModifier {
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        if #available(macOS 26, *) {
            content.glassEffect(.regular.tint(Color.black.opacity(0.6)), in: shape).environment(\.colorScheme, .dark)
        } else {
            content.background(shape.fill(Color(white: 0.12).opacity(0.94)))
                .overlay(shape.strokeBorder(Color.white.opacity(0.1), lineWidth: 0.5))
        }
    }
}

/// Reorders spaces when one is dropped onto another, then persists the new order.
private struct SpaceDropDelegate: DropDelegate {
    /// The tile it's over; nil for the row itself, which only finishes the drop.
    let targetId: String?
    let model: AppModel
    /// Anything else dragged (a tab, a file, a link, text, an image) held over a Space for a second switches to it, so
    /// it can be dropped among that Space's tabs.
    var springOpen: (() -> Void)?

    static let types: [UTType] = [.melonSpace, .melonTab] + TabDropDelegate.springTypes

    func dropExited(info: DropInfo) { if let targetId { SpaceSpring.cancel(targetId) } }

    func dropEntered(info: DropInfo) {
        if SpaceDragState.dragged == nil {
            if let targetId, let springOpen, targetId != model.activeSpaceId { SpaceSpring.arm(targetId, run: springOpen) }
            return
        }
        guard let targetId, let dragged = SpaceDragState.dragged, dragged != targetId else { return }
        var ids = model.spaces.map(\.id)
        guard let from = ids.firstIndex(of: dragged), let to = ids.firstIndex(of: targetId) else { return }
        ids.remove(at: from)
        ids.insert(dragged, at: to)
        model.reorderSpacesLocal(ids)   // in-memory only — live feedback without spamming the Core
    }
    func performDrop(info: DropInfo) -> Bool {
        guard SpaceDragState.dragged != nil else { return false }
        SpaceDragState.dragged = nil
        model.reorderSpaces(model.spaces.map(\.id))   // persist the final order
        return true
    }
    func validateDrop(info: DropInfo) -> Bool { SpaceDragState.dragged != nil || (targetId != nil && springOpen != nil) }
    // Only a Space can be dropped here; anything else just hovers (to switch Spaces).
    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: SpaceDragState.dragged != nil ? .move : .forbidden)
    }
}

/// The pending switch to a Space something is held over (one at a time).
@MainActor enum SpaceSpring {
    private static var target: String?
    private static var work: DispatchWorkItem?
    static func arm(_ id: String, run: @escaping () -> Void) {
        guard target != id else { return }
        work?.cancel()
        target = id
        let w = DispatchWorkItem {
            guard target == id else { return }
            target = nil
            run()
        }
        work = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: w)
    }
    static func cancel(_ id: String) {
        guard target == id else { return }
        work?.cancel(); work = nil; target = nil
    }
}

/// One Space in the switcher, with its status and remote badges. Its icon when it has one; without one, a small dot
/// (or its initial, in Icons style). The current Space sits on a raised plate, or in Orbs style is an orb of its colors.
private struct SpaceTile: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the tab look
    let space: Space
    let active: Bool
    let size: CGFloat
    let badge: AgentBadge
    let remote: Bool
    let conn: RemoteConn.State?
    let accentHex: String?
    var onHover: (Bool) -> Void = { _ in }
    @State private var hover = false

    private var hasIcon: Bool {
        guard let icon = space.icon, !icon.isEmpty else { return false }
        return !icon.hasPrefix("img:") || SpaceIcons.image(for: icon) != nil
    }
    private var orbs: Bool { Theme.look.switcher == .orbs }
    private var ink: Color { Theme.frameText(accentHex) }

    var body: some View {
        ZStack {
            plate
            glyph
        }
        .frame(width: size, height: size)
        .scaleEffect(hover && !active ? 1.06 : 1)
        .overlay(alignment: .topTrailing) { badges }
        .onHover { hover = $0; onHover($0) }
        .animation(Motion.anim(.spring(response: 0.28, dampingFraction: 0.75)), value: active)
        .animation(Motion.anim(.easeOut(duration: 0.14)), value: hover)
    }

    /// The current Space's plate (and a faint one on hover), unless it is shown as an orb.
    @ViewBuilder private var plate: some View {
        let shape = RoundedRectangle(cornerRadius: min(9, size * 0.3), style: .continuous)
        if active && !(orbs && !hasIcon) {
            shape.fill(Theme.framePill(accentHex, active: true))
                .overlay(shape.strokeBorder(Color.white.opacity(Theme.frameIsLight(accentHex) ? 0.4 : 0.1), lineWidth: 0.5))
                .shadow(color: .black.opacity(Theme.frameIsLight(accentHex) ? 0.08 : 0.22), radius: 3, y: 1)
        } else if hover && !active {
            shape.fill(Theme.framePill(accentHex, active: false))
        }
    }

    @ViewBuilder private var glyph: some View {
        if hasIcon {
            SpaceIconView(icon: space.icon, size: max(14, size * 0.56))
                .saturation(active ? 1 : 0.85)
                .opacity(active ? 1 : hover ? 0.9 : 0.62)
        } else if active && orbs {
            if let img = Theme.meshImage(space.accent, hex2: space.accent2) {
                Image(decorative: img, scale: 1).resizable().scaledToFill()
                    .frame(width: 18, height: 18).clipShape(Circle())
                    .overlay(Circle().strokeBorder(Color.white.opacity(0.25), lineWidth: 0.5))
                    .padding(3)
                    .overlay(Circle().strokeBorder(ink.opacity(0.85), lineWidth: 1.5))
                    .transition(.scale.combined(with: .opacity))
            }
        } else if orbs || !active {
            // No icon: a quiet dot, filled in for the current Space.
            Circle().fill(ink.opacity(active ? 0.95 : hover ? 0.7 : 0.42))
                .frame(width: active ? 9 : 7, height: active ? 9 : 7)
                .overlay(Circle().strokeBorder(remoteRing ?? .clear, lineWidth: 1.5).padding(-2.5))
        } else {
            Text(String(space.name.prefix(1)).uppercased())
                .font(.system(size: size * 0.42, weight: .semibold, design: .rounded)).foregroundStyle(ink)
        }
    }

    private var remoteRing: Color? { connectionProblem.flatMap(RemoteStatusPill.color) }

    /// A remote Space whose connection is down or coming back: that is what its badge shows (its agents can't be reached
    /// meanwhile). A first connect at launch isn't a problem yet; a Space disconnected on purpose isn't one either.
    private var connectionProblem: RemoteConn.State? {
        guard remote, let conn, conn == .reconnecting || conn == .offline else { return nil }
        return conn
    }

    @ViewBuilder private var badges: some View {
        // One badge, top-right: the connection when it has a problem, else the agents' (a healthy connection shows
        // nothing: the sidebar's connection pill says where the Space runs).
        if let problem = connectionProblem {
            ConnectionBadgeView(state: problem, size: max(10, size * 0.38)).offset(x: 3, y: -3)
        } else if !badge.isEmpty {
            AgentBadgeView(badge: badge, size: max(10, size * 0.38)).offset(x: 3, y: -3)
        }
    }
}

/// A remote Space's connection trouble in the agent badge's place and style: amber while it reconnects, red when it's
/// offline, the network glyph on it. White ring, soft shadow, never the Space's colour.
struct ConnectionBadgeView: View {
    let state: RemoteConn.State
    var size: CGFloat = 10

    var body: some View {
        let offline = state == .offline
        ZStack {
            Circle().fill(offline ? AgentBadgeView.failed : AgentBadgeView.needsYou)
            Image(systemName: "network")
                .font(.system(size: size * 0.6, weight: .bold))
                .foregroundStyle(offline ? Color.white : Color.black.opacity(0.85))
        }
        .frame(width: size, height: size)
        .background(Circle().fill(Color.white).padding(-1.5))
        .shadow(color: .black.opacity(0.28), radius: 1.5, y: 0.5)
        .allowsHitTesting(false)
        .help(offline ? L10n.t("Its computer is offline: Melon keeps trying") : L10n.t("Reconnecting to its computer"))
        .accessibilityHidden(true)
    }
}

/// The agent badge on a tab or Space icon: a spinning ring while an agent works, an orange dot when it waits on you
/// (a permission, a question, or an error), a green dot when a finished turn hasn't been looked at yet.
/// The agent badge, the same on every icon (tab, Space, Dock; the iPhone follows it): top-right, its colour says what
/// happened — amber waiting for you, red stopped with an error, green finished and not seen — never the Space's colour;
/// white (with a black spinner) while it only works. The same in light and dark mode. The glyph says what's going on now: "!" when it waits for you, a spinner while any
/// agent runs, "!" on red. A ring in the surface's colour keeps it apart from the icon under it.
struct AgentBadgeView: View {
    let badge: AgentBadge
    var size: CGFloat = 9
    /// The white ring around it (off where the badge sits on nothing, like the Dock's).
    var ringed = true
    /// False when something else goes on the circle (the Dock's count).
    var glyph = true
    static let needsYou = Color(red: 1, green: 0.624, blue: 0.039)      // #FF9F0A
    static let failed = Color(red: 1, green: 0.271, blue: 0.227)        // #FF453A
    static let done = Color(red: 0.188, green: 0.820, blue: 0.345)      // #30D158

    private var fill: Color {
        switch badge.attention {
        case .needsYou: Self.needsYou
        case .failed: Self.failed
        case .done: Self.done
        case .none: .white
        }
    }

    /// Ink on the fill: black on white, amber and green, white on red — never by light or dark mode.
    private var ink: Color {
        switch badge.attention {
        case .needsYou, .done: Color.black.opacity(0.85)
        case .failed: .white
        case .none: .black
        }
    }

    var body: some View {
        if !badge.isEmpty {
            ZStack {
                Circle().fill(fill)
                // A white circle needs an edge to read on a light surface.
                if badge.attention == .none { Circle().strokeBorder(Color.black.opacity(0.18), lineWidth: 0.5) }
                if !glyph {
                    EmptyView()
                } else if badge.attention == .needsYou || (badge.attention == .failed && !badge.running) {
                    Text("!").font(.system(size: size * 0.72, weight: .heavy, design: .rounded)).foregroundStyle(ink)
                } else if badge.running {
                    BadgeSpinner(color: ink, lineWidth: max(1.1, size * 0.15)).frame(width: size * 0.58, height: size * 0.58)
                }
            }
            .frame(width: size, height: size)
            // The same on every surface: a white ring and a soft shadow, never the Space's colour or the appearance's.
            .background(Circle().fill(ringed ? Color.white : .clear).padding(-1.5))
            .shadow(color: .black.opacity(0.28), radius: 1.5, y: 0.5)
            .allowsHitTesting(false)
            .help(badge.label.prefix(1).uppercased() + badge.label.dropFirst())
            .accessibilityHidden(true)
        }
    }
}

/// The badge's spinner: an open arc turning about once a second (still under Reduce Motion). The turn is a Core
/// Animation layer animation, which the render server runs on its own: a SwiftUI repeating animation redrew the whole
/// sidebar every frame for as long as an agent worked (a steady share of the main thread, felt as general slowness).
private struct BadgeSpinner: NSViewRepresentable {
    let color: Color
    let lineWidth: CGFloat

    final class SpinnerView: NSView {
        let arc = CAShapeLayer()
        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            arc.fillColor = nil
            arc.lineCap = .round
            arc.strokeEnd = 0.72
            layer?.addSublayer(arc)
        }
        required init?(coder: NSCoder) { fatalError() }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func layout() {
            super.layout()
            CATransaction.begin(); CATransaction.setDisableActions(true)
            arc.frame = bounds
            let inset = arc.lineWidth / 2
            arc.path = CGPath(ellipseIn: bounds.insetBy(dx: inset, dy: inset), transform: nil)
            CATransaction.commit()
            spinIfNeeded()
        }
        override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); spinIfNeeded() }
        /// A layer animation is dropped when the layer leaves the window: add it back when it returns.
        func spinIfNeeded() {
            guard window != nil, arc.animation(forKey: "spin") == nil else { return }
            let a = CABasicAnimation(keyPath: "transform.rotation.z")
            a.fromValue = 0
            a.toValue = -2 * Double.pi   // clockwise, as the SwiftUI one turned
            a.duration = 0.9
            a.repeatCount = .infinity
            a.isRemovedOnCompletion = false
            arc.add(a, forKey: "spin")
        }
    }

    func makeNSView(context: Context) -> SpinnerView { SpinnerView() }
    func updateNSView(_ v: SpinnerView, context: Context) {
        CATransaction.begin(); CATransaction.setDisableActions(true)
        v.arc.strokeColor = NSColor(color).cgColor
        v.arc.lineWidth = lineWidth
        CATransaction.commit()
        v.needsLayout = true
    }
}

// MARK: - Rows / tiles

extension UTType {
    /// Private drag type for a Melon tab. Using a CUSTOM type (not `public.text`) is what lets a tab be
    /// dragged onto the CONTENT area to split: the Chromium web view accepts `public.text` and swallows
    /// the drag, but it ignores `surf.melon.tab`, so the drag falls through to `TabHostView`. The sidebar
    /// reorder/pin/folder drops use the same type, so one drag serves every destination.
    static let melonTab = UTType(exportedAs: "surf.melon.tab")
    /// Private drag type for reordering Spaces in the bottom switcher (declared in Info.plist alongside
    /// surf.melon.tab). Custom (not public.text) so a space drag never leaks into web/text drop targets.
    static let melonSpace = UTType(exportedAs: "surf.melon.space")
    /// A whole split group dragged by its sidebar pill (declared in Info.plist too). Its own type, so pane edges and
    /// web pages, which take `surf.melon.tab`, ignore it.
    static let melonSplitGroup = UTType(exportedAs: "surf.melon.splitgroup")
    /// A Pinned-section folder dragged in the sidebar.
    static let melonFolder = UTType(exportedAs: "surf.melon.folder")
}

/// The space being dragged in the switcher — set synchronously in `.onDrag` (the async item-provider load
/// is unreliable), read by the drop target to compute the new order.
@MainActor enum SpaceDragState { static var dragged: String? }

/// How a tab-drop over a row is being interpreted, for live visual feedback.
enum TabDropMode { case none, reorder, after, split, into }

/// Shared drop-indicator state for the whole tab list — exactly ONE row shows an insertion bar / split
/// ring at a time. Per-row `@State` was unreliable: SwiftUI's `dropExited` is NOT guaranteed to fire
/// when a drag is cancelled (Esc), dropped outside any row, or torn down mid-flight, so the indicator
/// would get "stuck". This coordinator fixes that with a SAFETY DEBOUNCE: every `dropUpdated` refreshes
/// a short timer; once the drag ends (no more updates arrive) the timer clears the indicator within a
/// few hundred ms, guaranteeing it always disappears. A direct drop / exit clears it immediately.
@MainActor
final class TabDropIndicator {
    static let shared = TabDropIndicator()

    /// What one row shows.
    struct Shown: Equatable {
        var mode: TabDropMode = .none
        /// How far in an insertion bar sits, when not at its row's depth.
        var depth: Int?
        /// For a split: the dragged tab lands on the left of the row's tab (else the right).
        var leading = false
    }

    private let state = CurrentValueSubject<(target: UUID?, shown: Shown), Never>((nil, Shown()))
    private var clearTask: Task<Void, Never>?

    /// What the row `id` shows, sent only when that changes: a moving drop target redraws the row it leaves and the row
    /// it reaches, not every row in the list.
    func changes(for id: UUID) -> AnyPublisher<Shown, Never> {
        state.map { $0.target == id ? $0.shown : Shown() }.removeDuplicates().eraseToAnyPublisher()
    }

    func set(_ id: UUID, _ m: TabDropMode, depth: Int? = nil, leading: Bool = false) {
        state.send((id, Shown(mode: m, depth: depth, leading: leading)))
        clearTask?.cancel()
        clearTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)   // self-heals a stuck indicator
            if !Task.isCancelled { self?.clear() }
        }
    }
    func clear() {
        clearTask?.cancel(); clearTask = nil
        if state.value.target != nil { state.send((nil, Shown())) }
    }
}

/// A row's measured size, read when something is dragged over it. A plain object, not view state: storing the size in
/// state drew every row a second time just after it appeared.
private final class RowSize {
    var height: CGFloat
    var width: CGFloat = 0
    init(height: CGFloat = 32) { self.height = height }
}

/// Drop handling for a sidebar row (a tab, a folder, a split): see `RowDrop`. The row shows an insertion bar above or
/// below it, or a ring for its middle, before you let go.
private struct TabDropDelegate: DropDelegate {
    let size: RowSize
    private var rowHeight: CGFloat { size.height }
    private var rowWidth: CGFloat { size.width }
    let targetId: UUID
    let drop: RowDrop
    /// Shows this row's tab: a file, link, text or image dragged from elsewhere that rests on the row for a second
    /// opens its tab (spring-loading), so it can be dropped into that page. Nil for rows that aren't one tab.
    var springOpen: (() -> Void)? = nil

    static let types: [UTType] = [.melonTab, .melonSplitGroup, .melonFolder]
    /// Drags from outside the sidebar that only spring-load (the row never takes them).
    static let springTypes: [UTType] = [.fileURL, .url, .image, .plainText, .utf8PlainText]
    static var allTypes: [UTType] { types + springTypes }

    private func isOutside(_ info: DropInfo) -> Bool {
        SidebarDragged.current(info) == nil && !info.hasItemsConforming(to: Self.types) && info.hasItemsConforming(to: Self.springTypes)
    }
    func validateDrop(info: DropInfo) -> Bool {
        if let d = SidebarDragged.current(info) { return drop.accepts(d) }
        return info.hasItemsConforming(to: [.melonTab]) || (springOpen != nil && isOutside(info))
    }
    func dropEntered(info: DropInfo) {
        if isOutside(info), let springOpen { SpringLoad.shared.arm(targetId, after: 1.0, run: springOpen); return }
        show(info)
    }
    func dropUpdated(info: DropInfo) -> DropProposal? {
        if isOutside(info) { return DropProposal(operation: .forbidden) }
        show(info)
        guard let d = SidebarDragged.current(info), drop.accepts(d) else { return DropProposal(operation: .forbidden) }
        return DropProposal(operation: .move)
    }
    func dropExited(info: DropInfo) {
        SpringLoad.shared.cancel(targetId)
        TabDropIndicator.shared.clear()
    }

    private func zone(_ info: DropInfo, _ d: SidebarDragged) -> SidebarDropZone {
        // A row can't take itself in its middle (a tab can't split with itself, a folder can't go into itself).
        SidebarDropZone.at(y: info.location.y, height: rowHeight, hasMiddle: !d.carries(targetId) && drop.middle(d) != nil)
    }
    private func show(_ info: DropInfo) {
        guard let d = SidebarDragged.current(info), drop.accepts(d), !d.carries(targetId) else { TabDropIndicator.shared.clear(); return }
        switch zone(info, d) {
        case .before: TabDropIndicator.shared.set(targetId, .reorder)
        case .after: TabDropIndicator.shared.set(targetId, .after, depth: drop.afterDepth(info.location.x))
        case .middle: TabDropIndicator.shared.set(targetId, drop.middle(d) ?? .reorder, leading: leading(info))
        }
    }
    /// A split takes the side of the row the pointer is over.
    private func leading(_ info: DropInfo) -> Bool { rowWidth > 0 && info.location.x < rowWidth / 2 }
    func performDrop(info: DropInfo) -> Bool {
        SpringLoad.shared.cancel(targetId)
        TabDropIndicator.shared.clear()
        if isOutside(info) { return false }
        guard let d = SidebarDragged.current(info) else {
            // A tab from elsewhere whose id only its item provider knows.
            let target = targetId
            return TabRow.loadDraggedID(info.itemProviders(for: [.melonTab])) { id in
                if id != target { drop.perform(.tab(id), .before, 0, false) }
            }
        }
        let z = zone(info, d)
        SidebarDragged.finish()
        guard drop.accepts(d), !d.carries(targetId) else { return false }
        drop.perform(d, z, info.location.x, leading(info))
        return true
    }
}

/// The pending "open this tab" of a drag resting on a sidebar row: one at a time, cancelled when the drag leaves.
@MainActor final class SpringLoad {
    static let shared = SpringLoad()
    private var target: UUID?
    private var work: DispatchWorkItem?
    func arm(_ id: UUID, after delay: TimeInterval, run: @escaping () -> Void) {
        guard target != id else { return }
        cancel(nil)
        target = id
        let w = DispatchWorkItem { [weak self] in
            guard self?.target == id else { return }
            self?.target = nil
            run()
        }
        work = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
    }
    /// Cancel the pending open (only `id`'s, unless nil).
    func cancel(_ id: UUID?) {
        guard id == nil || id == target else { return }
        work?.cancel()
        work = nil
        target = nil
    }
}

/// A tab dropped on a row's middle splits with it: the row's outline, with the half the dragged tab will take filled.
private struct SplitDropHint: View {
    var leading: Bool
    var body: some View {
        GeometryReader { g in
            let half = g.size.width / 2
            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.white.opacity(0.55), lineWidth: 1.5)
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(Color.white.opacity(0.22))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Color.white.opacity(0.9), lineWidth: 2))
                    .frame(width: half, height: g.size.height)
                    .offset(x: leading ? 0 : half)
            }
        }
        .shadow(color: Color.black.opacity(0.2), radius: 2)
        .allowsHitTesting(false)
    }
}

/// While `active`, sees Esc pressed in this view's window and runs `onEscape`, without taking the key from anyone.
private struct EscapeKeyWatcher: NSViewRepresentable {
    var active: Bool
    var onEscape: () -> Void
    func makeNSView(context: Context) -> Watcher { Watcher() }
    func updateNSView(_ v: Watcher, context: Context) { v.onEscape = onEscape; v.setActive(active) }
    static func dismantleNSView(_ v: Watcher, coordinator: ()) { v.setActive(false) }

    final class Watcher: NSView {
        var onEscape: () -> Void = {}
        private var monitor: Any?
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        func setActive(_ on: Bool) {
            if on, monitor == nil {
                monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
                    if e.keyCode == 53, let self, e.window != nil, e.window === self.window { self.onEscape() }
                    return e
                }
            } else if !on, let m = monitor {
                NSEvent.removeMonitor(m); monitor = nil
            }
        }
    }
}

/// A selected row that isn't the active one: a fill between hover and the active pill, so the selection reads apart
/// from the active tab on any Space color.
private struct SelectedRowFill: View {
    @ObservedObject private var a11y = A11yState.shared   // re-render on Increase Contrast
    var accentHex: String?
    var hover = false
    var body: some View {
        let light = Theme.frameIsLight(accentHex)
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill((light ? Color.black : Color.white).opacity((light ? 0.05 : 0.07) + (hover ? 0.03 : 0)))
    }
}

/// The ring every selected row wears (the active one too, when it's part of the selection).
private struct SelectedRowRing: View {
    @ObservedObject private var a11y = A11yState.shared   // re-render on Increase Contrast
    var accentHex: String?
    var radius: CGFloat = 8
    /// Over the white solid pill, where a light ring wouldn't show.
    var onSolid = false
    var body: some View {
        let hc = A11y.increaseContrast
        let ink: Color = onSolid || Theme.frameIsLight(accentHex) ? .black : .white
        RoundedRectangle(cornerRadius: radius, style: .continuous)
            .strokeBorder(ink.opacity(hc ? 0.7 : 0.38), lineWidth: hc ? 1.5 : 1)
            .allowsHitTesting(false)
    }
}

/// The insertion bar a drop shows between rows: white, so it reads on any Space color, indented to where the item lands.
/// The insertion bar above a split's pill. Its own view, so a moving drop target doesn't rebuild the whole sidebar.
private struct SplitDropBar: View {
    let gid: UUID
    let depth: Int
    @State private var drop = TabDropIndicator.Shown()

    var body: some View {
        ZStack { if drop.mode == .reorder { DropBar(depth: depth).offset(y: -2) } }
            .onReceive(TabDropIndicator.shared.changes(for: gid)) { drop = $0 }
    }
}

private struct DropBar: View {
    var depth: Int = 0
    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(Color.white.opacity(0.85)).frame(width: 6, height: 6)
            Capsule().fill(Color.white.opacity(0.85)).frame(height: 2.5)
        }
        .padding(.horizontal, 6).padding(.leading, CGFloat(depth) * 14)
        .shadow(color: Color.black.opacity(0.25), radius: 2)
        .allowsHitTesting(false)
    }
}

/// What a click on a sidebar tab row does beyond opening it.
enum TabRowClick {
    /// Whether a click on the active row renames it: a single click, once the tab has been in front for a moment.
    static func renames(clickCount: Int, activeFor: TimeInterval?) -> Bool {
        clickCount == 1 && (activeFor ?? 0) >= 0.6
    }
}

private struct TabRow: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the tab look
    let tab: TabInfo
    let active: Bool
    /// How many folders deep the row sits in the Pinned section.
    var depth: Int = 0
    /// In the Pinned section (loose or in a folder), as opposed to Today.
    var inPinnedSection: Bool = false
    var canMoveUp: Bool
    var canMoveDown: Bool
    var folders: [TabFolder] = []
    var select: () -> Void
    var close: () -> Void
    /// What `close` does, which picks the hover button's icon: ✕ closes (or removes a sleeping Pinned tab), − unloads.
    var closeAction: SidebarCloseAction = .close
    /// Pin in the Pinned section, or unpin to Today.
    var pin: () -> Void
    /// Add to the Favorites grid, or take out of it.
    var favorite: () -> Void = {}
    /// Make it a Favorite of every Space (nil for tools and private tabs).
    var everywhere: (() -> Void)? = nil
    /// Delete a Pinned-section tab (closing one only puts it to sleep).
    var remove: () -> Void = {}
    var duplicate: () -> Void
    /// Reload the tab's page (web or tool); nil while it's asleep.
    var reload: (() -> Void)? = nil
    var copyLink: (() -> Void)?
    var closeOthers: () -> Void
    var sleepMenu: TabSleepMenu? = nil
    var moveUp: () -> Void
    var moveDown: () -> Void
    /// What a drop on this row does.
    var drop: RowDrop
    var mute: () -> Void = {}
    var archive: () -> Void = {}
    /// Other Spaces this tab can move to, and the move itself.
    var otherSpaces: [(id: String, name: String, icon: String?)] = []
    var moveToSpace: (String) -> Void = { _ in }
    var toggleHeader: () -> Void = {}
    var addToNewFolder: () -> Void = {}
    var moveToFolder: (UUID?) -> Void = { _ in }
    var rename: (String) -> Void = { _ in }
    /// Part of the sidebar's selection of several tabs (⌘/⇧-click).
    var selected = false
    /// How many tabs a drag of this row takes along (the selection's size when the row is in it).
    var selectionCount = 0
    /// A ⌘/⇧-click: changes the selection and returns true (the row isn't opened); a plain click clears it.
    var modifierClick: () -> Bool = { false }
    /// When a drag starts on this row: the selection it drags (nil: just this tab; any selection is dropped).
    var dragSelection: () -> [UUID]? = { nil }
    /// The menu for the whole selection, used when this row is in it.
    var selectionMenu: (() -> AnyView)? = nil
    /// A pinned tab's own page (Arc's pinned URL): back to it, the current page out into Today, a new pinned URL.
    var backToPinned: () -> Void = {}
    var separateFromPinned: () -> Void = {}
    var replacePinnedURL: () -> Void = {}
    var editPinnedPage: () -> Void = {}
    @State private var hover = false
    /// The pointer is on the icon of a pinned tab that browsed away: the row opens to two lines (back, separate) and
    /// stays open while the pointer is on the row.
    @State private var awayOpen = false
    @State private var rowSize = RowSize()
    /// When the row's tab came to the front (nil: it isn't), so only a later, deliberate click renames it.
    @State private var activeSince: Date?
    @State private var dropShown = TabDropIndicator.Shown()
    @Environment(\.spaceAccentHex) private var accentHex
    @State private var editing = false
    @State private var draft = ""
    /// What the field started with: leaving it unchanged sets nothing, so the tab keeps following the page's title.
    @State private var draftStart = ""
    @FocusState private var nameFocused: Bool

    /// This row's live drop mode, from the shared (single-target) coordinator.
    private var dropMode: TabDropMode { dropShown.mode }

    /// Set by the list: selects the previous/next tab (keyboard Up/Down within the tab list).
    var selectNeighbor: ((Int) -> Void)? = nil

    @Environment(\.tabPillNamespace) private var pillNamespace
    private var onSolidPill: Bool { active && Theme.look.pill == .solid }
    private var tabA11yLabel: String { tab.displayTitle.isEmpty ? L10n.t("New Tab") : tab.displayTitle }
    private var tabA11yValue: String? {
        var parts: [String] = []
        if tab.pinned { parts.append("pinned") }
        if tab.incognito { parts.append("private") }
        if tab.isLoading { parts.append("loading") }
        if tab.audible { parts.append(tab.muted ? L10n.t("muted") : L10n.t("playing audio")) } else if tab.muted { parts.append(L10n.t("muted")) }
        if tab.isCapturing { parts.append(L10n.t("using camera, microphone or screen")) }
        if selected { parts.append("selected") }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
    private var tabA11yActions: [A11yAction] {
        [A11yAction(closeAction.title, close), A11yAction(inPinnedSection ? L10n.t("Unpin Tab") : L10n.t("Pin Tab"), pin),
         A11yAction(tab.pinned ? L10n.t("Remove from Favorites") : L10n.t("Add to Favorites"), favorite),
         A11yAction(tab.muted ? L10n.t("Unmute Tab") : L10n.t("Mute Tab"), mute), A11yAction(L10n.t("Duplicate Tab"), duplicate),
         A11yAction(L10n.t("Rename Tab")) { startRename() }]
    }

    /// A Pinned-section tab that browsed away from its pinned URL (not one in a split, which shows as the split's pill).
    private var away: Bool { inPinnedSection && tab.splitId == nil && tab.isAwayFromPinned }

    private var titleInk: Color {
        onSolidPill ? Color.black.opacity(0.88) : active ? Theme.frameText(accentHex) : Theme.frameTextMuted(accentHex)
    }

    /// Titles use the whole row. On hover the end fades out under the close button, rather than re-truncating and jumping.
    private func titleText(_ title: String) -> some View {
        Text(title)
            .font(.system(size: Theme.look.density.titleSize))
            .foregroundStyle(titleInk)
            .lineLimit(1).truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mask {
                HStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: hover ? 18 : 0)
                    Color.clear.frame(width: hover ? 20 : 0)
                }
                .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
            }
    }

    /// The icon of a pinned tab away from its pinned URL: its favicon, and on hover the way back to the pinned page.
    private var awayIcon: some View {
        let size = Theme.look.density.iconSize
        return Button(action: backToPinned) {
            ZStack {
                if awayOpen {
                    Image(systemName: "arrow.uturn.backward").font(.system(size: size * 0.62, weight: .semibold))
                        .foregroundStyle(onSolidPill ? Color.black.opacity(0.7) : Theme.frameText(accentHex))
                        .frame(width: size + 4, height: size + 4)
                        .background(onSolidPill ? Color.black.opacity(0.06) : Theme.framePill(accentHex, active: false),
                                    in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                } else {
                    Favicon(tab: tab, size: size, ink: onSolidPill ? Color.black.opacity(0.6) : nil)
                }
            }
            .frame(width: size, height: size)
            // A row-tall target, so the pointer is on it from anywhere in the icon column (the row stays open after).
            .frame(height: Theme.look.density.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { h in if h && !awayOpen { Motion.with(.easeOut(duration: 0.15)) { awayOpen = true } } }
        .help(L10n.t("Back to Pinned URL"))
        .accessibilityLabel(L10n.t("Back to pinned URL"))
    }

    /// The open row of a pinned tab that browsed away: the page's title, and Arc's "Separate From Pinned Tab".
    private var awayTitles: some View {
        VStack(alignment: .leading, spacing: 1) {
            titleText(tab.title.isEmpty ? tab.displayTitle : tab.title)
            Button(action: separateFromPinned) {
                Text(L10n.t("Separate From Pinned Tab"))
                    .font(.system(size: Theme.look.density.titleSize - 1.5))
                    .foregroundStyle(onSolidPill ? Color.black.opacity(0.5) : Theme.frameTextFaint(accentHex))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(L10n.t("Move this page into its own tab in Today and put the pinned tab back on its pinned URL"))
        }
        .padding(.vertical, 4)
    }

    /// The field starts from the name on screen and is the user's until they're done: the page retitling itself
    /// meanwhile (a `document.title` change) doesn't touch it.
    private func startRename() {
        draft = tab.displayTitle
        draftStart = draft
        editing = true
        DispatchQueue.main.async { nameFocused = true }
    }
    /// Only a real change becomes the tab's name. Emptying the field gives the name back to the page.
    private func commitRename() {
        guard editing else { return }
        editing = false
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed != draftStart.trimmingCharacters(in: .whitespacesAndNewlines) { rename(trimmed) }
    }

    private var closeButton: some View {
        Button(action: close) {
            Image(systemName: closeAction.symbol).font(.system(size: 9, weight: .bold))
                .foregroundStyle(onSolidPill ? Color.black.opacity(0.55) : Theme.frameTextMuted(accentHex))
                .frame(width: 20, height: 20)
                .background(onSolidPill ? Color.black.opacity(0.06) : Theme.framePill(accentHex, active: false),
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(closeAction.help)
        .accessibilityLabel(closeAction.title)
        .padding(.trailing, 6)
    }

    private var rowMarks: some View {
        ZStack {
            if selected { SelectedRowRing(accentHex: accentHex, onSolid: onSolidPill).padding(.leading, CGFloat(depth) * 14) }
            if dropMode == .reorder { DropBar(depth: depth).offset(y: -2).frame(maxHeight: .infinity, alignment: .top) }
            if dropMode == .after { DropBar(depth: dropShown.depth ?? depth).offset(y: 2).frame(maxHeight: .infinity, alignment: .bottom) }
            if dropMode == .split {
                SplitDropHint(leading: dropShown.leading).padding(.leading, CGFloat(depth) * 14)
                    .animation(Motion.anim(.spring(response: 0.22, dampingFraction: 0.9)), value: dropShown.leading)
            }
        }
    }

    var body: some View {
        // A plain tappable row (not a Button) so right-click reliably surfaces the context menu.
        HStack(spacing: TabDensity.iconGap) {
            if tab.incognito {
                Image(systemName: "eyeglasses").font(.system(size: 12))
                    .foregroundStyle(Theme.frameTextMuted(accentHex)).frame(width: Theme.look.density.iconSize).help(L10n.t("Private tab"))
            } else if away {
                awayIcon
            } else {
                Favicon(tab: tab, size: Theme.look.density.iconSize, ink: onSolidPill ? Color.black.opacity(0.6) : nil)
            }
            if away && !editing {
                if awayOpen {
                    awayTitles
                } else {
                    // Arc: the pinned tab's icon, a thin slash, then the page it's on now.
                    Text("/").font(.system(size: Theme.look.density.titleSize + 1, weight: .ultraLight))
                        .foregroundStyle(onSolidPill ? Color.black.opacity(0.4) : Theme.frameTextFaint(accentHex))
                        .accessibilityHidden(true)
                    titleText(tab.title.isEmpty ? tab.displayTitle : tab.title)
                }
            } else if editing {
                TextField("", text: $draft)
                    .textFieldStyle(.plain).font(.system(size: Theme.look.density.titleSize))
                    .foregroundStyle(Theme.frameText(accentHex))
                    .focused($nameFocused)
                    .onSubmit { commitRename() }
                    .onExitCommand { editing = false }   // Esc cancels
                    .onChange(of: nameFocused) { f in if !f { commitRename() } }
                    .endEditingOnOutsideClick(editing) { commitRename() }
            } else {
                titleText(tab.displayTitle)
            }
            // Camera / microphone / screen in-use indicator (privacy dot, like Chrome/Safari).
            if tab.isCapturing {
                Image(systemName: tab.capturingScreen ? "record.circle.fill" : (tab.capturingCamera ? "video.fill" : "mic.fill"))
                    .font(.system(size: 9)).foregroundStyle(Color.red)
                    .frame(width: 16, height: 16)
                    .help([tab.capturingCamera ? L10n.t("camera") : nil, tab.capturingMic ? L10n.t("microphone") : nil,
                           tab.capturingScreen ? L10n.t("screen") : nil].compactMap { $0 }.joined(separator: ", ") + L10n.t(" in use"))
            }
            // Audio indicator / mute toggle — shows when the tab is playing audio or is muted (Arc/Chrome).
            if (tab.audible || tab.muted) && !hover {
                Button(action: mute) {
                    Image(systemName: tab.muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
                        .font(.system(size: 9)).foregroundStyle(Theme.frameTextMuted(accentHex))
                        .frame(width: 16, height: 16).contentShape(Rectangle())
                }.buttonStyle(.plain).help(tab.muted ? L10n.t("Unmute") : L10n.t("Mute"))
                .accessibilityLabel(tab.muted ? L10n.t("Unmute tab") : L10n.t("Mute tab"))
            }
            if tab.isLoading && !hover {
                ProgressView().controlSize(.small).scaleEffect(0.55).frame(width: 20, height: 20)
            }
        }
        .padding(.leading, TabDensity.rowInset).padding(.trailing, 8).frame(minHeight: Theme.look.density.rowHeight)
        // Built only while the pointer is on the row: every row scrolled into view would otherwise pay for it.
        .overlay(alignment: .trailing) {
            Group { if hover && !editing { closeButton } }
                .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
        }
        .padding(.leading, CGFloat(depth) * 14)               // nested under its folders (Arc)
        // Each animation is scoped to the layer it's for: on the whole row, a page reporting a new title, icon or load
        // state in the same update as a click (a woken tab, a tool reconnecting) played the pill's spring on the row's
        // content too (the title sliding, the icon and spinner scaling in).
        .background(
            Group {
                if active {
                    if let ns = pillNamespace {
                        ActiveTabPill(accentHex: accentHex).matchedGeometryEffect(id: "activeTabPill-\(tab.spaceId ?? "")", in: ns)
                    } else { ActiveTabPill(accentHex: accentHex) }
                } else if selected {
                    SelectedRowFill(accentHex: accentHex, hover: hover)
                } else if hover {
                    RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.framePill(accentHex, active: false))
                }
            }
            .padding(.leading, CGFloat(depth) * 14)
            .animation(Motion.anim(.easeOut(duration: 0.12)), value: selected)
            .animation(Motion.anim(.spring(response: 0.28, dampingFraction: 0.86)), value: active)   // the pill slides between rows
            .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
        )
        .background(GeometryReader { g in
            Color.clear.onAppear { rowSize.height = g.size.height; rowSize.width = g.size.width }
                .onChange(of: g.size) { sz in rowSize.height = sz.height; rowSize.width = sz.width }
        })
        // The selection's ring (also on the active row when it's selected with others) and drop feedback: an insertion
        // bar (reorder, dropping near an edge) or, over the row's middle, the half of the row the dragged tab will take in
        // the split. One layer for all of them, with nothing in it on an ordinary row.
        .overlay {
            Group { if selected || dropMode != .none { rowMarks } }
                .animation(Motion.anim(.easeOut(duration: 0.12)), value: selected)
                .animation(Motion.anim(.easeOut(duration: 0.1)), value: dropMode)
        }
        .contentShape(Rectangle())
        .onReceive(TabDropIndicator.shared.changes(for: tab.id)) { dropShown = $0 }
        .a11yButton(tabA11yLabel, value: tabA11yValue, hint: L10n.t("Switch to this tab"), selected: active, activate: select,
                    actions: tabA11yActions, enabled: !editing)
        .a11yKeyboard(cornerRadius: 8, activate: select, arrow: { d in selectNeighbor?(d) },
                      grabFocus: active && TabKeyNav.pending == tab.id)
        // Middle-click closes the tab (Chrome parity); on a Pinned tab it only unloads, never deletes it.
        .overlay(MiddleClick(action: { if closeAction != .remove { close() } }))
        // First click selects; clicking the ALREADY-active tab again enters rename (Arc/Finder style) — a separate, single
        // click once it has been in front a moment, like Finder: a double-click, or a click landing as the tab comes to
        // the front (⌃Tab, a split's pane focus), used to drop the row into its name field.
        // ⌘-click adds the tab to the selection (or takes it out), ⇧-click selects the rows up to it.
        .onTapGesture {
            if editing { return }
            if modifierClick() { return }
            if active {
                if TabRowClick.renames(clickCount: NSApp.currentEvent?.clickCount ?? 1, activeFor: activeSince.map { -$0.timeIntervalSinceNow }) {
                    startRename()
                }
            } else { select() }
        }
        .onAppear { if active && activeSince == nil { activeSince = .distantPast } }
        .onChange(of: active) { activeSince = $0 ? Date() : nil }
        .onHover { h in
            hover = h
            if !h && awayOpen { Motion.with(.easeOut(duration: 0.15)) { awayOpen = false } }
        }
        .onChange(of: away) { if !$0 { awayOpen = false } }
        // A selected row drags the whole selection; any other row drags just itself (and drops the selection, as Finder).
        .onDrag {
            SidebarDragged.finish(); TabDragState.dragged = tab.id
            TabDragState.many = dragSelection()
            return Self.dragProvider(for: tab.id)
        } preview: {
            TabEntryDragView(tab: tab, accentHex: accentHex, count: selected ? selectionCount : 0)
        }
        .onDrop(of: TabDropDelegate.allTypes, delegate: TabDropDelegate(size: rowSize, targetId: tab.id, drop: drop, springOpen: select))
        .contextMenu {
            if selected, let selectionMenu {
                selectionMenu()
            } else {
                menuItems(onRename: startRename)
            }
        }
    }

    /// The row's right-click menu (its tab's pane header shows it too).
    @ViewBuilder func menuItems(onRename: @escaping () -> Void) -> some View {
            if inPinnedSection && tab.pinnedURL != nil {
                if away {
                    Button(L10n.t("Back to Pinned URL"), action: backToPinned)
                    if tab.splitId == nil { Button(L10n.t("Separate From Pinned Tab"), action: separateFromPinned) }
                }
                if tab.kind == .web {
                    Menu(L10n.t("Edit Pinned Page")) {
                        Button(L10n.t("Replace Pinned URL with Current"), action: replacePinnedURL).disabled(!away)
                        Button(L10n.t("Edit…"), action: editPinnedPage)
                    }
                } else if away {
                    // A tool's address isn't shown or typed: only what it shows now can become its pinned page.
                    Button(L10n.t("Replace Pinned URL with Current"), action: replacePinnedURL)
                }
                Divider()
            }
            Button(L10n.t("Reload")) { reload?() }.disabled(reload == nil)
            Divider()
            Button(L10n.t("Rename…"), action: onRename)
            Button(inPinnedSection ? L10n.t("Unpin") : L10n.t("Pin"), action: pin)
            Button(tab.pinned ? L10n.t("Remove from Favorites") : L10n.t("Add to Favorites"), action: favorite)
            if let everywhere, !tab.everywhere { Button(L10n.t("Add to Favorites in All Spaces"), action: everywhere) }
            Button(tab.muted ? L10n.t("Unmute Tab") : L10n.t("Mute Tab"), action: mute)
            Button(tab.hideHeader ? L10n.t("Show Address Bar") : L10n.t("Hide Address Bar"), action: toggleHeader)
            Button(L10n.t("Duplicate"), action: duplicate)
            if let copyLink { Button(L10n.t("Copy Link"), action: copyLink) }
            Divider()
            Button(L10n.t("Move Up"), action: moveUp).disabled(!canMoveUp)
            Button(L10n.t("Move Down"), action: moveDown).disabled(!canMoveDown)
            Menu(L10n.t("Move to Folder")) {
                Button(L10n.t("New Folder…"), action: addToNewFolder)
                if !folders.isEmpty { Divider() }
                ForEach(folders) { f in
                    Button(f.name) { moveToFolder(f.id) }.disabled(f.id == tab.folderId)
                }
                if tab.folderId != nil {
                    Divider()
                    Button(L10n.t("Remove from Folder")) { moveToFolder(nil) }
                }
            }
            if !otherSpaces.isEmpty {
                Menu(L10n.t("Move to Space")) {
                    ForEach(otherSpaces, id: \.id) { sp in
                        Button { moveToSpace(sp.id) } label: { SpaceMenuLabel(name: sp.name, icon: sp.icon) }
                    }
                }
            }
            Divider()
            if inPinnedSection {
                if closeAction == .unload { Button(L10n.t("Unload Tab"), action: close) }
                Button(L10n.t("Remove from Sidebar"), role: .destructive, action: remove)
            } else {
                Button(L10n.t("Archive Tab"), action: archive)
                Button(L10n.t("Close Tab"), action: close)
            }
            Button(L10n.t("Close Other Tabs"), action: closeOthers)
            if let sleepMenu {
                Divider()
                sleepMenu
            }
    }

    /// The drag payload for a sidebar tab: the UUID string under the CUSTOM `surf.melon.tab` type only
    /// (NOT `public.text`). One representation now serves every destination — sidebar reorder/pin/folder
    /// AND content-area split — because all of them match on `surf.melon.tab`, while the Chromium web view
    /// (which only accepts text/url/file) ignores it and lets a content-area drop fall through to split.
    static func dragProvider(for id: UUID) -> NSItemProvider {
        let s = id.uuidString
        let p = NSItemProvider()
        p.registerDataRepresentation(forTypeIdentifier: UTType.melonTab.identifier,
                                     visibility: .all) { completion in
            completion(Data(s.utf8), nil); return nil
        }
        return p
    }

    /// Pull the dragged tab's UUID out of the `surf.melon.tab` drop providers and hand it to `apply` on
    /// the main thread. Returns true synchronously so SwiftUI accepts the drop.
    @discardableResult
    static func loadDraggedID(_ providers: [NSItemProvider], _ apply: @escaping (UUID) -> Void) -> Bool {
        // Fast path: the drag started in-app, so the id is already known synchronously — apply NOW (the
        // async provider load was the reorder bug). Clear it so a later non-tab drop can't reuse it.
        if let id = TabDragState.dragged {
            TabDragState.dragged = nil
            apply(id)
            return true
        }
        guard let p = providers.first(where: { $0.hasItemConformingToTypeIdentifier(UTType.melonTab.identifier) }) ?? providers.first else { return false }
        _ = p.loadDataRepresentation(forTypeIdentifier: UTType.melonTab.identifier) { data, _ in
            guard let data, let s = String(data: data, encoding: .utf8), let id = UUID(uuidString: s) else { return }
            DispatchQueue.main.async { apply(id) }
        }
        return true
    }
}

/// A collapsible Arc-style tab folder header. Click to expand/collapse, double-click the name (or Rename…) to rename it in
/// place; drop a tab onto it to add it.
private struct FolderRow: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let folder: TabFolder
    let count: Int
    /// How many folders this one sits inside.
    var depth: Int = 0
    @ObservedObject var browser: BrowserModel
    var toggle: () -> Void
    var delete: () -> Void
    var newTabInside: () -> Void
    var newFolderInside: () -> Void = {}
    /// What a drop on this row does.
    var drop: RowDrop
    @State private var hover = false
    @State private var rowSize = RowSize()
    @State private var dropShown = TabDropIndicator.Shown()
    private var dropTargeted: Bool { dropShown.mode == .into }
    @State private var draft = ""
    @FocusState private var nameFocused: Bool
    @Environment(\.spaceAccentHex) private var accentHex

    private var editing: Bool { browser.renamingFolderId == folder.id }

    private func startRename() { browser.renamingFolderId = folder.id }
    private func commitRename() {
        guard editing else { return }
        browser.renameFolder(folder.id, to: draft.trimmingCharacters(in: .whitespaces))
        browser.renamingFolderId = nil
    }

    var body: some View {
        // Shaped like a tab row, as in Arc: the folder icon in the favicon column, the name in the title column, no
        // disclosure arrow or count; the icon opens with the folder.
        HStack(spacing: TabDensity.iconGap) {
            Image(systemName: folder.collapsed ? "folder" : "folder.fill").font(.system(size: Theme.look.density.iconSize - 4))
                .foregroundStyle(Theme.frameTextMuted(accentHex)).frame(width: Theme.look.density.iconSize)
            if editing {
                TextField(L10n.t("Folder name"), text: $draft)
                    .textFieldStyle(.plain).font(.system(size: Theme.look.density.titleSize))
                    .foregroundStyle(Theme.frameText(accentHex))
                    .focused($nameFocused)
                    .onSubmit { commitRename() }
                    .onExitCommand { browser.renamingFolderId = nil }   // Esc keeps the old name
                    .onChange(of: nameFocused) { f in if !f { commitRename() } }
                    .endEditingOnOutsideClick(editing) { commitRename() }
                    .onAppear { draft = folder.name; DispatchQueue.main.async { nameFocused = true } }
            } else {
                Text(folder.name).font(.system(size: Theme.look.density.titleSize))
                    .foregroundStyle(Theme.frameTextMuted(accentHex)).lineLimit(1)
                Spacer(minLength: 0)
            }
        }
        .padding(.leading, TabDensity.rowInset).padding(.trailing, 8).frame(minHeight: Theme.look.density.rowHeight)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(dropTargeted || hover || editing ? Theme.framePill(accentHex, active: dropTargeted) : .clear))
        .padding(.leading, CGFloat(depth) * 14)
        .contentShape(Rectangle())
        // One tap handler, so the first click toggles at once (a separate double-tap recognizer made every click wait
        // out the double-click interval). The second click of a double-click puts the folder back and renames it.
        .onTapGesture {
            guard !editing else { return }
            if (NSApp.currentEvent?.clickCount ?? 1) >= 2 { toggle(); startRename() } else { toggle() }
        }
        .a11yButton(L10n.tn(count, "Folder {name}, {count} tab", "Folder {name}, {count} tabs", ["name": folder.name]),
                    value: folder.collapsed ? L10n.t("collapsed") : L10n.t("expanded"), hint: L10n.t("Expands or collapses the folder"),
                    activate: toggle,
                    actions: [A11yAction(L10n.t("New Tab in Folder"), newTabInside), A11yAction(L10n.t("New Folder Inside"), newFolderInside),
                              A11yAction(L10n.t("Rename Folder"), startRename),
                              A11yAction(L10n.t("Delete Folder"), delete)],
                    enabled: !editing)
        .a11yKeyboard(cornerRadius: 8, activate: toggle)
        .onHover { hover = $0 }
        .help(editing ? "" : L10n.t("Double-click to rename"))
        .background(GeometryReader { g in Color.clear.onAppear { rowSize.height = g.size.height } })
        .overlay(alignment: .top) {
            if dropShown.mode == .reorder { DropBar(depth: depth).offset(y: -2) }
        }
        .overlay(alignment: .bottom) {
            if dropShown.mode == .after { DropBar(depth: dropShown.depth ?? depth).offset(y: 2) }
        }
        .animation(Motion.anim(.easeOut(duration: 0.1)), value: dropShown.mode)
        .onReceive(TabDropIndicator.shared.changes(for: folder.id)) { dropShown = $0 }
        // Folders drag like tabs: anywhere in the Pinned section, or into another folder.
        .onDrag {
            SidebarDragged.finish(); TabDragState.folder = folder.id
            let p = NSItemProvider(), s = folder.id.uuidString
            p.registerDataRepresentation(forTypeIdentifier: UTType.melonFolder.identifier, visibility: .ownProcess) { done in
                done(Data(s.utf8), nil); return nil
            }
            return p
        } preview: {
            HStack(spacing: 8) {
                Image(systemName: "folder.fill").font(.system(size: 13))
                Text(folder.name).font(.system(size: 13)).lineLimit(1)
            }
            .foregroundStyle(Theme.frameText(accentHex))
            .padding(.horizontal, 10).frame(height: 30)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.framePill(accentHex, active: true)))
        }
        .onDrop(of: TabDropDelegate.types, delegate: TabDropDelegate(size: rowSize, targetId: folder.id, drop: drop))
        .contextMenu {
            Button(L10n.t("New Tab in Folder"), action: newTabInside)
            Button(L10n.t("New Folder Inside"), action: newFolderInside)
            Button(L10n.t("Rename…"), action: startRename)
            Divider()
            Button(L10n.t("Delete Folder"), action: delete)
        }
    }
}

/// The insertion bar on a Favorite tile while a tab from the list is dragged over the grid (a Favorite being reordered
/// moves live instead).
@MainActor
final class FavoritesDropIndicator: ObservableObject {
    static let shared = FavoritesDropIndicator()
    @Published private(set) var target: UUID?
    @Published private(set) var after = false
    func set(_ id: UUID, after: Bool) {
        if target != id { target = id }
        if self.after != after { self.after = after }
    }
    func clear(_ id: UUID? = nil) {
        guard id == nil || target == id else { return }
        if target != nil { target = nil }
    }
}

/// The live reorder of a Favorite dragged over the grid (`FavoritesReorder`: a preview, the model only takes it on
/// drop). The preview ends when the pointer leaves the grid (the grid shows the model's order again; a drop on the tab
/// list unpins as usual), on ⎋, or when the mouse button is up without a drop on the grid.
@MainActor
final class FavoritesReorderState: ObservableObject {
    static let shared = FavoritesReorderState()
    @Published private(set) var session: FavoritesReorder?
    /// The grid's drop targets the pointer is over (the grid itself, its margin).
    private var over: Set<String> = []
    private var generation = 0
    private var watchdog: Timer?

    func shown(model: [UUID]) -> [UUID] { FavoritesOrder.shown(model: model, preview: session?.order) }

    /// The Favorite `dragged` is over the tile at `index` of the grid as it shows now.
    func hover(_ dragged: UUID, at index: Int, model: [UUID]) {
        entered("grid")
        let current = session?.dragged == dragged ? session?.reconciled(with: model) : nil
        guard var next = current ?? FavoritesReorder(dragged: dragged, order: model) else { return }
        next.hover(at: index)
        if next != session { Motion.with(.spring(response: 0.3, dampingFraction: 0.82)) { session = next } }
        startWatchdog()
    }

    /// The order to save for a drop now (nil: no Favorite is being reordered); the preview ends.
    func commit(model: [UUID]) -> [UUID]? {
        defer { reset() }
        guard let s = session?.reconciled(with: model) else { return nil }
        return s.order
    }

    func reset() {
        generation += 1
        over = []
        watchdog?.invalidate(); watchdog = nil
        if session != nil { session = nil }
    }

    func entered(_ target: String) { over.insert(target) }

    /// Left one of the grid's targets: once it's over none of them (moving between two fires exit and entry in either
    /// order), the preview ends and the tiles slide back.
    func exited(_ target: String) {
        over.remove(target)
        let g = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
            guard let self, g == self.generation, self.over.isEmpty, self.session != nil else { return }
            self.cancel()
        }
    }

    private func cancel() {
        generation += 1
        watchdog?.invalidate(); watchdog = nil
        Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) { session = nil }
    }

    /// A drag cancelled with ⎋ (or dropped where nothing takes it) over the grid may not report leaving it: the mouse
    /// button being up with the preview still showing ends it.
    private func startWatchdog() {
        guard watchdog == nil else { return }
        watchdog = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if NSEvent.pressedMouseButtons & 1 == 0, self.session != nil { self.cancel() }
                if self.session == nil { self.watchdog?.invalidate(); self.watchdog = nil }
            }
        }
    }
}

/// Drops on the Favorites grid. A Favorite dragged by itself reorders live (tiles make room as it passes, like Arc's
/// favorites) and is placed on drop as shown; a tab or a selection from the list shows an insertion bar and is made a
/// Favorite on the side of the tile the pointer is on.
private struct FavoritesGridDropDelegate: DropDelegate {
    let browser: BrowserModel
    let geometry: FavoritesGridGeometry

    private var favorites: [UUID] { browser.visibleTabs.filter(\.pinned).map(\.id) }
    private var shown: [UUID] { FavoritesReorderState.shared.shown(model: favorites) }
    /// A Favorite dragged by itself reorders live; anything else (a tab from the list, a selection) shows the bar.
    private var reordering: UUID? {
        guard TabDragState.many == nil, let id = TabDragState.dragged, browser.info(id)?.pinned == true else { return nil }
        return id
    }

    func validateDrop(info: DropInfo) -> Bool { TabDragState.dragged != nil || info.hasItemsConforming(to: [.melonTab]) }

    func dropEntered(info: DropInfo) { FavoritesReorderState.shared.entered("grid"); update(info) }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        update(info)
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) {
        FavoritesDropIndicator.shared.clear()
        FavoritesReorderState.shared.exited("grid")
    }

    private func update(_ info: DropInfo) {
        guard let i = geometry.index(at: info.location) else { return }
        if let id = reordering {
            FavoritesDropIndicator.shared.clear()
            FavoritesReorderState.shared.hover(id, at: i, model: favorites)
            return
        }
        let order = shown
        guard order.indices.contains(i) else { return }
        let target = order[i]
        if let ids = TabDragState.many, ids == [target] { FavoritesDropIndicator.shared.clear(); return }
        if TabDragState.many == nil, TabDragState.dragged == target { FavoritesDropIndicator.shared.clear(); return }
        Motion.with(.easeOut(duration: 0.1)) {
            FavoritesDropIndicator.shared.set(target, after: geometry.after(at: info.location))
        }
    }

    func performDrop(info: DropInfo) -> Bool {
        FavoritesDropIndicator.shared.clear()
        if reordering != nil {
            // Exactly the order the grid shows (the live preview), saved once.
            SidebarDragged.finish()
            if let order = FavoritesReorderState.shared.commit(model: favorites) { browser.setFavoritesOrder(order) }
            return true
        }
        FavoritesReorderState.shared.reset()
        let order = favorites
        guard let i = geometry.index(at: info.location), order.indices.contains(i) else { return false }
        let target = order[i], after = geometry.after(at: info.location)
        if let ids = TabDragState.many, !ids.isEmpty, info.hasItemsConforming(to: [.melonTab]) {
            // The selection becomes Favorites, together, on the side of this one the pointer was on.
            SidebarDragged.finish()
            let before = FavoritesDrop.before(target, after: after, in: order, moving: Set(ids))
            Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
                browser.moveTabs(ids, to: .favorites)
                for id in ids { browser.moveTab(id, before: before) }
            }
            return true
        }
        return TabRow.loadDraggedID(info.itemProviders(for: [.melonTab])) { id in
            SidebarDragged.finish()
            guard browser.info(id)?.pinned != true else { return }
            let before = FavoritesDrop.before(target, after: after, in: order, moving: [id])
            Motion.with(.spring(response: 0.3, dampingFraction: 0.86)) {
                browser.setPinned(id, true)
                browser.moveTab(id, before: before)
            }
        }
    }
}

/// One cell of the Favorites grid: the tile, with the grid's gap around it counted as the tile's (the grid's drop
/// target has no dead spots between tiles), and the insertion bar in the gap beside it.
private struct FavoriteCell<Tile: View>: View {
    let id: UUID
    let gap: CGFloat
    @ViewBuilder var tile: Tile
    @ObservedObject private var indicator = FavoritesDropIndicator.shared
    @Environment(\.spaceAccentHex) private var accentHex

    var body: some View {
        tile
            .padding(gap / 2)
            .overlay(alignment: indicator.after ? .trailing : .leading) {
                if indicator.target == id {
                    Capsule().fill(Theme.frameText(accentHex).opacity(0.9))
                        .frame(width: 3).padding(.vertical, gap / 2 + 6)
                        .offset(x: indicator.after ? 1.5 : -1.5)
                        .shadow(color: .black.opacity(0.25), radius: 2)
                        .transition(.opacity)
                        .allowsHitTesting(false)
                }
            }
            .contentShape(Rectangle())
    }
}

/// A pinned-tab tile (Arc's "favorites" grid): a LARGE rounded icon showing the favicon only — these
/// are the always-open apps (Gmail, etc.). Pinned tabs are UNCLOSABLE the normal way: there is NO ✕
/// button — ⌘W only hibernates them (keeps the favorite), and you remove one via right-click ▸ Remove.
/// A hibernated (closed-but-kept) tile is dimmed. Active = accent pill + ring. Drag to reorder.
private struct PinnedTile: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the tab look
    let tab: TabInfo
    let active: Bool
    /// Whether its page is loaded; only VoiceOver is told (a sleeping Favorite looks the same).
    var live: Bool
    var select: () -> Void
    var unpin: () -> Void
    var remove: () -> Void
    /// The full right-click menu (built by the sidebar, which has the browser).
    var menu: () -> AnyView = { AnyView(EmptyView()) }
    @State private var hover = false
    @Environment(\.spaceAccentHex) private var accentHex

    private var lightFrame: Bool { Theme.frameIsLight(accentHex) }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 12, style: .continuous) }

    /// Frosted card on the Space color: translucent white that brightens on hover and turns solid when active
    /// (Arc's favorites), instead of a grey overlay that muddies a tinted frame.
    private var fill: Color {
        if lightFrame || (active && Theme.look.pill == .solid) {
            return Color.white.opacity(active ? 0.96 : hover ? 0.72 : 0.5)
        }
        return Color.white.opacity(active ? 0.2 : hover ? 0.12 : 0.07)
    }
    private var rim: LinearGradient {
        let top: Color = lightFrame ? .white.opacity(active ? 1 : 0.7) : .white.opacity(active ? 0.32 : 0.14)
        let bottom: Color = lightFrame ? .black.opacity(active ? 0.07 : 0.04) : .white.opacity(active ? 0.1 : 0.03)
        return LinearGradient(colors: [top, bottom], startPoint: .top, endPoint: .bottom)
    }

    /// Browsed away from its pinned page (not shown for one in a split).
    private var away: Bool { tab.splitId == nil && tab.isAwayFromPinned }
    private var a11yValue: String? {
        let parts = [live ? nil : L10n.t("not loaded"), away ? L10n.t("away from its pinned page") : nil].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    var body: some View {
        // A Favorite looks the same whether its page is loaded or asleep (as in Arc).
        // Only the card animates with hover: the icon a page reports meanwhile (an app reloading) just appears.
        Favicon(tab: tab, size: 22, onLight: lightFrame || (active && Theme.look.pill == .solid))
            .frame(maxWidth: .infinity)
            .frame(height: 46)
            .background(shape.fill(fill).animation(Motion.anim(.easeOut(duration: 0.12)), value: hover))
            .overlay(shape.strokeBorder(rim, lineWidth: 0.75))
            // Away from its pinned page: a short bar under the icon, as Arc hints it. Closing the tab goes back home.
            .overlay(alignment: .bottom) {
                if away {
                    Capsule()
                        .fill(lightFrame || (active && Theme.look.pill == .solid) ? Color.black.opacity(0.32) : Color.white.opacity(0.55))
                        .frame(width: 10, height: 2.5)
                        .padding(.bottom, 5)
                        .allowsHitTesting(false)
                }
            }
            .shadow(color: .black.opacity(active ? (lightFrame ? 0.1 : 0.28) : (lightFrame ? 0.04 : 0)),
                    radius: active ? 6 : 2, y: active ? 2 : 1)
            .contentShape(Rectangle())
            .onTapGesture(perform: select)
            .a11yButton(L10n.t("Pinned tab: ") + tab.displayTitle,
                        value: a11yValue, hint: L10n.t("Switch to this pinned tab"), selected: active,
                        activate: select, actions: [A11yAction(L10n.t("Unpin Tab"), unpin), A11yAction(L10n.t("Remove Pinned Tab"), remove)])
            .a11yKeyboard(cornerRadius: 12, activate: select)
            .onHover { hover = $0 }
            .onDrag {
                SidebarDragged.finish(); FavoritesReorderState.shared.reset(); TabDragState.dragged = tab.id
                return TabRow.dragProvider(for: tab.id)
            } preview: {
                TabEntryDragView(tab: tab, accentHex: accentHex)
            }
            .help((tab.shownTitle.isEmpty ? L10n.t("Pinned") : tab.shownTitle)
                  + (away ? L10n.t(" — away from its pinned page (closing it goes back)") : ""))
            .contextMenu { menu() }
    }
}

/// The inside of a split group's sidebar pill, drawn in the Split tabs style. Hybrid keeps chips for two columns or two
/// rows, where titles still fit, and uses the grid card for three panes or a mixed layout.
private struct SplitGroupBody: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the tab look
    let tree: PaneNode
    /// The pane the group reopens on (the active one when the split is showing).
    let focused: UUID
    @ObservedObject var browser: BrowserModel

    var body: some View {
        switch drawing {
        case .map, .hybrid: SplitMapView(tree: tree, browser: browser)
        case .rows: SplitRowsView(tree: tree, browser: browser)
        case .card: SplitCardView(tree: tree, focused: focused, browser: browser)
        }
    }

    private var drawing: SplitTabStyle {
        let style = Theme.look.splitTabs
        return style == .hybrid ? (tree.isSimplePair ? .map : .card) : style
    }
}

private func paneTitle(_ tab: TabInfo) -> String { tab.displayTitle }

/// A pane's icon inside a split pill drags just that tab (out of the split, to another row or a pane edge); the rest of
/// the pill drags the whole split.
private struct PaneIconDrag: ViewModifier {
    let tab: TabInfo
    @Environment(\.spaceAccentHex) private var accentHex

    func body(content: Content) -> some View {
        content
            .padding(3).contentShape(Rectangle()).padding(-3)   // a slightly bigger grab target than the 13–15 pt icon
            .onDrag {
                SidebarDragged.finish(); TabDragState.dragged = tab.id
                return TabRow.dragProvider(for: tab.id)
            } preview: { TabEntryDragView(tab: tab, accentHex: accentHex) }
    }
}

/// The grid's real shape: each pane a chip in its cell, sized by the split's fractions, so a pane spanning two rows is
/// drawn two rows tall. Rows get a slightly shorter chip once there is more than one.
private struct SplitMapView: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tree: PaneNode
    @ObservedObject var browser: BrowserModel

    var body: some View {
        let rows = tree.rowCount, compact = rows > 1
        let rowHeight: CGFloat = compact ? 26 : 30
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                ForEach(tree.leafRects(in: CGRect(origin: .zero, size: geo.size), gap: 2), id: \.id) { cell in
                    if let tab = browser.info(cell.id) {
                        SplitPaneChip(tab: tab, active: cell.id == browser.activeTabId, height: cell.rect.height, compact: compact,
                                      focus: { if !browser.sidebarClick(cell.id) { browser.select(cell.id) } }, closePane: { browser.closePaneTab(cell.id) })
                            .frame(width: cell.rect.width, height: cell.rect.height)
                            .offset(x: cell.rect.minX, y: cell.rect.minY)
                    }
                }
            }
        }
        .frame(height: CGFloat(rows) * rowHeight + CGFloat(rows - 1) * 2)
    }
}

/// One pane chip in the mini-map: favicon + truncated title + a ✕ on hover that removes just this pane. Collapses
/// with its width so a dense grid never overflows: full → icon + ✕ → icon only.
private struct SplitPaneChip: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tab: TabInfo
    let active: Bool
    var height: CGFloat = 30
    var compact = false
    var focus: () -> Void
    var closePane: () -> Void
    @State private var hover = false
    @Environment(\.spaceAccentHex) private var accentHex

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            // A title needs room for a real word: below ~6 characters a centered icon (with a tooltip) reads better
            // than "Ter…".
            let showTitle = w >= (compact ? 74 : 82)
            let showClose = w >= 46 && hover
            let close = Button(action: closePane) {
                Image(systemName: "xmark").font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Theme.frameTextMuted(accentHex)).frame(width: 16, height: 16)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain).help(L10n.t("Remove from split"))
            .accessibilityLabel(L10n.t("Remove {shownTitle} from split", ["shownTitle": tab.shownTitle.isEmpty ? L10n.t("tab") : tab.shownTitle]))
            Group {
                if showTitle {
                    HStack(spacing: 6) {
                        Favicon(tab: tab, size: compact ? 13 : 15).modifier(PaneIconDrag(tab: tab))
                        Text(paneTitle(tab))
                            .font(.system(size: compact ? 11.5 : 12))
                            .foregroundStyle(active ? Theme.frameText(accentHex) : Theme.frameTextMuted(accentHex))
                            .lineLimit(1).truncationMode(.tail)
                        Spacer(minLength: 0)
                        if showClose { close }
                    }
                    .padding(.leading, compact ? 7 : 8).padding(.trailing, showClose ? 3 : 0)
                    .frame(width: w, height: height, alignment: .leading)
                } else {
                    // Too narrow for a title: the icon stays centered, and the close button comes in over the right edge
                    // on hover (the icon used to jump to the left to make room for it).
                    Favicon(tab: tab, size: compact ? 13 : 15).modifier(PaneIconDrag(tab: tab))
                        .frame(width: w, height: height)
                        .overlay(alignment: .trailing) { if showClose { close.padding(.trailing, 3) } }
                }
            }
            // Only the pane on screen is lit (and one under the pointer): the pill behind already marks the group, and a fill
            // on every chip made a split in the background look as selected as the current tab.
            .background(RoundedRectangle(cornerRadius: compact ? 7 : 8)
                .fill(active || hover ? Theme.framePill(accentHex, active: active) : Color.clear))
            .contentShape(Rectangle())
            .onTapGesture(perform: focus)
            .onHover { hover = $0 }
            .help(paneTitle(tab))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L10n.t("Split pane: ") + paneTitle(tab))
            .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction(.default, focus)
        }
        .frame(height: height)
    }
}

/// The split as a small group, like a folder: a header with the layout, then each pane as a full tab row whose glyph
/// marks where it sits.
private struct SplitRowsView: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tree: PaneNode
    @ObservedObject var browser: BrowserModel
    @Environment(\.spaceAccentHex) private var accentHex

    var body: some View {
        let order = tree.readingOrder
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 7) {
                SplitGlyph(tree: tree, ink: Theme.frameTextMuted(accentHex)).frame(width: 16, height: 12)
                Text(L10n.t("Split · {count} panes", ["count": order.count])).font(.system(size: 11.5)).foregroundStyle(Theme.frameTextFaint(accentHex))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8).frame(height: 24)
            ForEach(order, id: \.self) { id in
                if let tab = browser.info(id) {
                    SplitPaneRow(tab: tab, tree: tree, active: id == browser.activeTabId,
                                 focus: { if !browser.sidebarClick(id) { browser.select(id) } }, closePane: { browser.closePaneTab(id) })
                }
            }
        }
    }
}

private struct SplitPaneRow: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tab: TabInfo
    let tree: PaneNode
    let active: Bool
    var focus: () -> Void
    var closePane: () -> Void
    @State private var hover = false
    @Environment(\.spaceAccentHex) private var accentHex

    var body: some View {
        HStack(spacing: 8) {
            SplitGlyph(tree: tree, lit: tab.id, ink: Theme.frameText(accentHex)).frame(width: 13, height: 10)
            Favicon(tab: tab, size: 15).modifier(PaneIconDrag(tab: tab))
            Text(paneTitle(tab)).font(.system(size: 12.5))
                .foregroundStyle(active ? Theme.frameText(accentHex) : Theme.frameTextMuted(accentHex))
                .lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
            if hover {
                Button(action: closePane) {
                    Image(systemName: "xmark").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.frameTextMuted(accentHex)).frame(width: 18, height: 18)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).help(L10n.t("Remove from split"))
                .accessibilityLabel(L10n.t("Remove {paneTitle} from split", ["paneTitle": paneTitle(tab)]))
            }
        }
        .padding(.leading, 9).padding(.trailing, 4).frame(height: 28)
        .background(RoundedRectangle(cornerRadius: 8)
            .fill(active || hover ? Theme.framePill(accentHex, active: active) : .clear))
        .contentShape(Rectangle())
        .onTapGesture(perform: focus)
        .onHover { hover = $0 }
        .help(paneTitle(tab))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n.t("Split pane: ") + paneTitle(tab))
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction(.default, focus)
    }
}

/// One two-line row for any layout: a tiny grid of the panes' icons in their real positions (each one clickable), the
/// focused pane's title, and the names of the rest.
private struct SplitCardView: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tree: PaneNode
    let focused: UUID
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var badges = AgentBadges.shared
    @Environment(\.spaceAccentHex) private var accentHex

    /// The split's agents combined (the mini-map's cells are too small to carry a dot each).
    private var agentBadge: AgentBadge {
        var b = AgentBadge()
        for id in tree.readingOrder {
            if let t = browser.info(id), let run = BrowserModel.agentRunId(for: t.url) { b.merge(badges.badge(run: run)) }
        }
        return b
    }

    var body: some View {
        let others = tree.readingOrder.filter { $0 != focused }.compactMap { browser.info($0) }.map(paneTitle)
        HStack(spacing: 10) {
            ZStack(alignment: .topLeading) {
                ForEach(tree.leafRects(in: CGRect(x: 0, y: 0, width: 46, height: 34), gap: 2), id: \.id) { cell in
                    if let tab = browser.info(cell.id) {
                        SplitCardCell(tab: tab, size: cell.rect.size, on: cell.id == browser.activeTabId, focus: { if !browser.sidebarClick(cell.id) { browser.select(cell.id) } })
                            .offset(x: cell.rect.minX, y: cell.rect.minY)
                    }
                }
            }
            .frame(width: 46, height: 34, alignment: .topLeading)
            VStack(alignment: .leading, spacing: 1) {
                Text(browser.info(focused).map(paneTitle) ?? L10n.t("Split")).font(.system(size: 12.5))
                    .foregroundStyle(Theme.frameText(accentHex)).lineLimit(1).truncationMode(.tail)
                Text(L10n.t("with ") + others.joined(separator: ", ")).font(.system(size: 11))
                    .foregroundStyle(Theme.frameTextFaint(accentHex)).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 0)
            let badge = agentBadge
            if !badge.isEmpty {
                AgentBadgeView(badge: badge, size: 14)
                    .accessibilityLabel(badge.label)
                    .transition(.opacity)
            }
        }
        .padding(.leading, 4).padding(.trailing, 8).frame(height: 44)
        .contentShape(Rectangle())
        .onTapGesture { if !browser.sidebarClick(focused) { browser.select(focused) } }
    }
}

private struct SplitCardCell: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tab: TabInfo
    let size: CGSize
    let on: Bool
    var focus: () -> Void
    @State private var hover = false
    @Environment(\.spaceAccentHex) private var accentHex

    var body: some View {
        RoundedRectangle(cornerRadius: 4, style: .continuous)
            .fill(Theme.framePill(accentHex, active: on || hover))
            .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous)
                .strokeBorder(Theme.frameTextFaint(accentHex), lineWidth: 1).opacity(on ? 1 : 0))
            .overlay(Favicon(tab: tab, size: max(6, min(12, size.height - 4, size.width - 4)), showsAgentBadge: false))
            .frame(width: size.width, height: size.height)
            .contentShape(Rectangle())
            .modifier(PaneIconDrag(tab: tab))
            .onTapGesture(perform: focus)
            .onHover { hover = $0 }
            .help(paneTitle(tab))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L10n.t("Split pane: ") + paneTitle(tab))
            .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction(.default, focus)
    }
}


private struct Favicon: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let tab: TabInfo
    var size: CGFloat
    var ink: Color? = nil
    /// The icon sits on a light surface (a light frame, or an active pinned tile's white card) — decides which
    /// single-colour glyphs need recolouring to stay visible.
    var onLight: Bool? = nil
    /// False where the icon is too small to carry an agent's status dot (a split's mini-map cell): its row shows it.
    var showsAgentBadge = true
    @Environment(\.spaceAccentHex) private var accentHex
    @ObservedObject private var store = FaviconStore.shared
    @ObservedObject private var pageIcons = PageIconImages.shared
    @ObservedObject private var badges = AgentBadges.shared

    var body: some View {
        Group {
            // Tool tabs ALWAYS use their per-tool SF Symbol (never a derived web favicon).
            if tab.kind == .tool {
                placeholder
            } else if let shown = pageIcons.tabIcon(tab) {
                // The page's own icon first (what it declares or sets from script), then the site's stored icon.
                icon(shown.image, tone: shown.tone)
            } else { placeholder }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 4))
        .overlay(alignment: .topTrailing) {
            if showsAgentBadge, let run = BrowserModel.agentRunId(for: tab.url) {
                AgentBadgeView(badge: badges.badge(run: run), size: max(8, size * 0.5))
                    .offset(x: size * 0.25, y: -size * 0.25)
            }
        }
    }

    @ViewBuilder private func icon(_ image: NSImage, tone: FaviconStore.Tone) -> some View {
        let light = onLight ?? Theme.frameIsLight(accentHex)
        let img = Image(nsImage: image).resizable().interpolation(.high).scaledToFit()
        switch tone {
        case .white where light: img.colorMultiply(Color(white: 0.12))
        case .black where !light: img.colorInvert()
        default: img
        }
    }

    // Adaptive to the space frame (white-with-opacity on dark frames, dark on light) — the flat gray was
    // illegible. Matches the tab title's muted colour.
    private var placeholder: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.78)).foregroundStyle(ink ?? Theme.frameTextMuted(accentHex))
    }
    private var symbol: String {
        switch tab.kind {
        case .web: return "globe"
        case .file: return "doc.text"
        case .tool: return Self.toolIcon(tab.toolKind ?? Self.toolName(for: tab.url))
        }
    }
    /// The tool kind from a tool URL — per-tool origin host or legacy `?tool=` (fallback when `toolKind`
    /// isn't set).
    static func toolName(for url: String) -> String {
        BrowserModel.toolKind(for: url) ?? ""
    }
    /// SF Symbol per internal tool so a terminal tab shows a terminal icon, screenshot a camera, etc.
    static func toolIcon(_ tool: String) -> String { ToolHeader.icon(tool) }
}

/// The floating placeholder shown while dragging a tab — its sidebar "tab entry" (favicon + title in a
/// Space-tinted pill). Used for BOTH the sidebar-row drag and a pane-header drag (rendered to an image),
/// so the drag always looks the same wherever it started.
struct TabEntryDragView: View {
    let tab: TabInfo
    var accentHex: String?
    /// The other tabs coming along (a split dragged by its pill): shown as "+N".
    var extra = 0
    /// Several selected tabs dragged together: their number, in a badge on the corner.
    var count = 0

    var body: some View {
        HStack(spacing: 9) {
            Favicon(tab: tab, size: 16)
            Text(tab.displayTitle)
                .font(.system(size: 13))
                .foregroundStyle(Theme.frameText(accentHex))
                .lineLimit(1).truncationMode(.tail)
            if count > 1 {
                Spacer(minLength: 0)
                Text("\(count)")
                    .font(.system(size: 11, weight: .bold)).monospacedDigit()
                    .foregroundStyle(Theme.frameIsLight(accentHex) ? Color.white : Color.black.opacity(0.85))
                    .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 18)
                    .background(Capsule().fill(Theme.frameIsLight(accentHex) ? Color.black.opacity(0.78) : Color.white.opacity(0.92)))
                    .accessibilityLabel(L10n.t("{count} tabs", ["count": count]))
            } else if extra > 0 {
                Spacer(minLength: 0)
                Text("+\(extra)").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(Theme.frameTextMuted(accentHex))
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .frame(width: 210, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.frame(accentHex)))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.white.opacity(0.14), lineWidth: 1))
        .environment(\.spaceAccentHex, accentHex)
    }
}

/// Swallows the presses its area gets (on a disabled button, or between buttons) so they never reach the window drag
/// strip underneath.
private struct NoWindowDrag: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { Swallow() }
    func updateNSView(_ nsView: NSView, context: Context) {}
    private final class Swallow: NSView {
        override var mouseDownCanMoveWindow: Bool { false }
        override func mouseDown(with event: NSEvent) {}
    }
}

/// Lets an empty part of the sidebar (its top strip, the space under the tabs) move the window, and double-click zoom
/// it, as a title bar does. A press that doesn't move is a click (`onClick`).
private struct WindowDragArea: NSViewRepresentable {
    var onClick: (() -> Void)? = nil
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) { (nsView as? DragView)?.onClick = onClick }
    private final class DragView: NSView {
        var onClick: (() -> Void)?
        override var mouseDownCanMoveWindow: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        /// Only a plain left press is ours: a right- or control-click passes through to the area's SwiftUI menu.
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let e = NSApp.currentEvent, e.type == .leftMouseDown || e.type == .leftMouseDragged || e.type == .leftMouseUp,
                  !e.modifierFlags.contains(.control) else { return nil }
            return super.hitTest(point)
        }
        override func mouseDown(with event: NSEvent) {
            guard let w = window else { return }
            if event.clickCount == 2 {
                MelonWindowZoom.titleBarDoubleClick(w)
                return
            }
            // Wait for the press to become a drag (a few points of movement) or end as a click.
            let start = event.locationInWindow
            while let e = w.nextEvent(matching: [.leftMouseDragged, .leftMouseUp]) {
                if e.type == .leftMouseUp { onClick?(); return }
                if hypot(e.locationInWindow.x - start.x, e.locationInWindow.y - start.y) >= 3 {
                    w.performDrag(with: event)
                    return
                }
            }
        }
    }
}

/// Downloads, in the sidebar's top strip by the toggle: it shows with the first download. While any run, the circle of
/// the icon fills clockwise with their combined progress; when the last one finishes the icon puffs out a faint copy.
private struct SidebarDownloadsButton: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject private var downloads = DownloadsManager.shared
    @ObservedObject var browser: BrowserModel
    var accentHex: String?
    @State private var anchor = PanelAnchor()
    @State private var puff = false
    @State private var puffShown = false

    var body: some View {
        if !downloads.items.isEmpty {
            Button { DownloadsPopover.toggle(from: anchor, model: downloads, browser: browser, accentHex: accentHex) } label: {
                DownloadGlyph(progress: downloads.hasActive ? downloads.combinedProgress : nil, running: downloads.hasActive,
                              moving: downloads.items.contains { $0.isMoving },
                              color: Theme.frameText(accentHex), ring: Theme.accent(accentHex))
                    .frame(width: 28, height: 28).contentShape(Rectangle())
                    .overlay(
                        DownloadGlyph(progress: nil, running: false, color: Theme.frameText(accentHex), ring: Theme.accent(accentHex))
                            .scaleEffect(puff ? 2 : 1).opacity(puffShown ? (puff ? 0 : 0.5) : 0)
                            .allowsHitTesting(false)
                    )
                    .modifier(DownloadArrivalPulse(accent: Theme.accent(accentHex)))
            }
            .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
            .background(PanelAnchorReader(anchor: anchor))
            .onAppear { DownloadsPopover.currentAnchor = anchor }
            .onChange(of: downloads.finishes) { _ in finish() }
            .help(L10n.t("Downloads")).accessibilityLabel(L10n.t("Downloads"))
            .accessibilityValue(downloads.hasActive ? (downloads.combinedProgress.map { "\(Int($0 * 100)) percent" } ?? L10n.t("In progress")) : "")
        }
    }

    /// A faint copy of the icon scales up quickly while fading, 0.2 s.
    private func finish() {
        guard !A11y.reduceMotion else { return }
        puff = false
        puffShown = true
        withAnimation(.easeOut(duration: 0.2)) { puff = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) { puffShown = false; puff = false }
    }
}

/// The Downloads icon: a circle with a down arrow. `progress` draws the circle's own outline as a ring filling clockwise
/// from the top over the dim track (same circle, so it always fits the shape); `running` with no known progress spins
/// a short arc instead.
private struct DownloadGlyph: View {
    var progress: Double?
    var running: Bool
    var moving = false
    var color: Color
    var ring: Color
    private let d: CGFloat = 16.5
    private var line: CGFloat { running ? 2 : 1.4 }

    var body: some View {
        ZStack {
            Circle().inset(by: line / 2).stroke(color.opacity(running ? 0.28 : 0.75), lineWidth: line)
            if running {
                if let progress {
                    Circle().inset(by: line / 2).trim(from: 0, to: max(0.02, min(1, progress)))
                        .stroke(ring, style: StrokeStyle(lineWidth: line, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .animation(Motion.anim(.easeOut(duration: 0.3)), value: progress)
                } else {
                    DownloadSpinArc(color: color, line: line, moving: moving)
                }
            }
            Image(systemName: "arrow.down").font(.system(size: 7.5, weight: .bold))
                .foregroundStyle(color.opacity(running ? 1 : 0.75))
        }
        .frame(width: d, height: d)
    }
}

/// Back / forward / reload, when the address lives in the sidebar. Acts on the focused pane; a tool has no history and
/// isn't reloadable, so these stay in place but dimmed.
private struct SidebarNavCluster: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var browser: BrowserModel
    var accentHex: String?

    private var id: UUID? { browser.activeTabId }
    private var info: TabInfo? { id.flatMap { browser.info($0) } }
    private var isTool: Bool { info?.kind == .tool }

    var body: some View {
        HStack(spacing: 0) {
            button("chevron.backward", L10n.t("Back"), !isTool && (info?.canGoBack ?? false)) {
                if let id { if NavClick.wantsNewTab { browser.openHistoryInNewTab(id, offset: -1) } else { browser.back(id) } }
            }
            .onMiddleClick { if let id, !isTool, info?.canGoBack == true { browser.openHistoryInNewTab(id, offset: -1) } }
            .nativeContextMenu { navHistoryMenu(forward: false) }
            button("chevron.forward", L10n.t("Forward"), !isTool && (info?.canGoForward ?? false)) {
                if let id { if NavClick.wantsNewTab { browser.openHistoryInNewTab(id, offset: 1) } else { browser.forward(id) } }
            }
            .onMiddleClick { if let id, !isTool, info?.canGoForward == true { browser.openHistoryInNewTab(id, offset: 1) } }
            .nativeContextMenu { navHistoryMenu(forward: true) }
            let loading = info?.isLoading == true && !isTool
            button(loading ? "xmark" : "arrow.clockwise", loading ? L10n.t("Stop Loading") : L10n.t("Reload"), info != nil) {
                if let id {
                    if loading { browser.stop(id) } else if NavClick.wantsNewTab, !isTool { browser.openHistoryInNewTab(id, offset: 0) } else { browser.reload(id) }
                }
            }
            .onMiddleClick { if let id, !isTool, !loading { browser.openHistoryInNewTab(id, offset: 0) } }
        }
    }

    /// Back / Forward's history (right-click), as on the page's own top bar.
    private func navHistoryMenu(forward: Bool) -> NSMenu {
        guard let id, !isTool else { return HistoryMenu.make(entries: [], emptyText: forward ? L10n.t("No forward history") : L10n.t("No back history"), go: { _ in }, openInNewTab: { _ in }) }
        let entries = browser.historyEntries(id).filter { forward ? $0.offset > 0 : $0.offset < 0 }.sorted { abs($0.offset) < abs($1.offset) }
        let browser = browser
        return HistoryMenu.make(entries: entries, emptyText: forward ? L10n.t("No forward history") : L10n.t("No back history"),
                                go: { off in browser.focusPane(id); browser.goToHistoryOffset(id, off) },
                                openInNewTab: { off in browser.openHistoryInNewTab(id, offset: off) })
    }

    private func icon(_ name: String, _ enabled: Bool) -> some View {
        Image(systemName: name).font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(enabled ? Theme.frameText(accentHex).opacity(0.82) : Theme.frameTextFaint(accentHex))
            .frame(width: 28, height: 28).contentShape(Rectangle())
    }
    private func button(_ name: String, _ label: String, _ enabled: Bool, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { icon(name, enabled) }
            .buttonStyle(ChromeButtonStyle(accentHex: accentHex)).disabled(!enabled).accessibilityLabel(label)
    }
}

/// A tiny map of the split's layout with the focused pane lit, so the sidebar field says which pane it's speaking for.
private struct SplitFocusGlyph: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let node: PaneNode
    let focused: UUID?
    let ink: Color
    var body: some View { cell(node) }

    private func cell(_ n: PaneNode) -> AnyView {
        if let id = n.tabId {
            return AnyView(RoundedRectangle(cornerRadius: 1, style: .continuous).fill(ink.opacity(id == focused ? 1 : 0.28)))
        }
        let kids = n.children.indices.map { cell(n.children[$0]) }
        if n.axis == .horizontal {
            return AnyView(HStack(spacing: 1) { ForEach(kids.indices, id: \.self) { kids[$0] } })
        }
        return AnyView(VStack(spacing: 1) { ForEach(kids.indices, id: \.self) { kids[$0] } })
    }
}

/// The address field in the sidebar (Arc / Zen). It always speaks for the focused pane:
/// - A page shows its site and security state; clicking edits that pane's address.
/// - A split adds a mini map of the panes, with the focused one lit. Each pane keeps a small label of its own.
/// - A tool (terminal, editor, files…) has no address to edit. The field shows the tool and what it's working on, and
///   clicking starts a new search rather than replacing the tool.
private struct SidebarAddressField: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var browser: BrowserModel
    var accentHex: String?
    var open: (CommandBarMode) -> Void
    @State private var hover = false
    @ObservedObject private var copyFeedback = CopyLinkFeedback.shared

    private var id: UUID? { browser.activeTabId }
    private var info: TabInfo? { id.flatMap { browser.info($0) } }
    private var isTool: Bool { info?.kind == .tool }
    private var splitTree: PaneNode? { browser.isSplit ? browser.paneTree : nil }

    /// Tools read as "harvest.ts · Editor", web pages as their host.
    private var label: (main: String, detail: String?) {
        guard isTool else { return (PaneHeader.addressText(for: info), nil) }
        let name = PaneHeader.toolName(for: info?.url ?? "") ?? ToolHeader.kind(of: info).capitalized
        let title = ToolHeader.title(of: info)
        return title == name ? (name, nil) : (title, name)
    }

    var body: some View {
        let hasURL = !(info?.url.isEmpty ?? true)
        HStack(spacing: 7) {
            // Copy Link takes the leading glyph's place, right before the address, while the field is hovered or confirms a copy.
            ZStack {
                let copyable = hasURL && !isTool
                let showCopy = copyable && (hover || copyFeedback.isShowing(id))
                leading(hasURL: hasURL).opacity(showCopy ? 0 : 1)
                if copyable {
                    CopyLinkButton(tabId: id, url: info?.url, accentHex: accentHex, visible: hover, side: 18, glyph: 10.5)
                }
            }.frame(width: 15)
            HStack(spacing: 5) {
                Group {
                    if hasURL && !isTool {
                        PaneHeader.addressLabel(for: info, ink: Theme.frameText(accentHex), dim: Theme.frameTextFaint(accentHex))
                    } else {
                        Text(label.main).foregroundStyle(hasURL ? Theme.frameText(accentHex) : Theme.frameTextMuted(accentHex))
                    }
                }
                    .font(.system(size: 12.5))
                    .lineLimit(1).truncationMode(.tail)
                if let d = label.detail {
                    Text(d).font(.system(size: 11)).foregroundStyle(Theme.frameTextFaint(accentHex)).lineLimit(1).layoutPriority(-1)
                }
            }
            Spacer(minLength: 0)
            trailing
        }
        .padding(.leading, 10).padding(.trailing, 2).frame(height: 34)
        .background {
            let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
            ZStack {
                shape.fill(Theme.frameField(accentHex, hover: hover))
                // Loading sweeps across the address itself, as on the iPhone and in the pane's address bar.
                if !isTool { AddressLoadFill(progress: info?.progress ?? 0, loading: info?.isLoading ?? false, accentHex: accentHex).clipShape(shape) }
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .onHover { hover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
        .onTapGesture(perform: activate)
        .contextMenu {
            if let id { Button(L10n.t("Reload")) { browser.reload(id) } }
            if !isTool, hasURL, let id, let u = info?.url { Button(L10n.t("Copy Link")) { CopyLinkFeedback.shared.copy(u, tab: id) } }
            if let id, browser.isSplit { Button(L10n.t("Separate Tab")) { browser.separateFromSplit(id) } }
        }
        .a11yButton(isTool ? L10n.t("Current tool: {main}", ["main": label.main]) : L10n.t("Address bar"), value: isTool ? nil : (hasURL ? (info?.url ?? "") : L10n.t("Empty")),
                    hint: isTool ? L10n.t("Opens a new search") : L10n.t("Opens the address bar to search or enter a web address"), activate: activate)
    }

    private func activate() { open(isTool ? .newTab : .editURL) }

    @ViewBuilder private func leading(hasURL: Bool) -> some View {
        if let tree = splitTree {
            SplitFocusGlyph(node: tree, focused: id, ink: Theme.frameText(accentHex)).frame(width: 14, height: 11)
                .accessibilityLabel(L10n.t("Split view, showing the focused pane"))
        } else {
            Group {
                if isTool {
                    Image(systemName: ToolHeader.icon(ToolHeader.kind(of: info))).foregroundStyle(Theme.frameTextMuted(accentHex))
                } else if !hasURL {
                    Image(systemName: "magnifyingglass").foregroundStyle(Theme.frameTextMuted(accentHex))
                } else if info?.incognito == true {
                    Image(systemName: "eyeglasses").foregroundStyle(Theme.frameText(accentHex)).help(L10n.t("Private window"))
                } else if PaneHeader.isInsecure(info?.url) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color(hex: Theme.frameIsLight(accentHex) ? 0xB4690E : 0xFFC069)).help(L10n.t("Not secure"))
                } else if info?.url.hasPrefix("https://") == true {
                    Image(systemName: "lock.fill").foregroundStyle(Theme.frameTextFaint(accentHex))
                } else {
                    Image(systemName: "globe").foregroundStyle(Theme.frameTextFaint(accentHex))
                }
            }
            .font(.system(size: 10.5, weight: .medium))
        }
    }

    @ViewBuilder private var trailing: some View {
        if let id {
            HStack(spacing: 0) {
                if ToolHeader.kind(of: info) == "editor" && isTool {
                    EditorSaveButton(browser: browser, tabId: id, accentHex: accentHex)
                }
                if !browser.isSplit && !browser.isPrivateWindow {
                    SplitMenuButton(browser: browser, tabId: id, accentHex: accentHex)
                }
                if isTool {
                    ToolControlsButton(browser: browser, tabId: id, accentHex: accentHex)
                } else if #available(macOS 15.4, *) {
                    BrowserControlsButton(browser: browser, tabId: id, accentHex: accentHex,
                                          refreshKey: (info?.url.hashValue ?? 0) ^ browser.tabs.count)
                } else {
                    LegacyControlsMenu(browser: browser, tabId: id, accentHex: accentHex)
                }
            }
            .scaleEffect(0.92)
        }
    }

}

/// A grid of color swatches for picking a Space's accent.
private struct SwatchGrid: View {
    var selected: String?
    var pick: (String) -> Void
    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.fixed(30), spacing: 10), count: 5), spacing: 10) {
            ForEach(AppModel.accentPalette, id: \.hex) { c in
                Button { pick(c.hex) } label: {
                    Circle().fill(Theme.accent(c.hex)).frame(width: 28, height: 28)
                        .overlay(Circle().strokeBorder(Color.white.opacity(selected == c.hex ? 0.95 : 0), lineWidth: 2))
                        .overlay(Circle().strokeBorder(Color.black.opacity(0.15), lineWidth: 0.5))
                        .contentShape(Circle())
                }.buttonStyle(.plain).help(c.name)
            }
        }
        .padding(14).frame(width: 220)
        .background(Theme.sidebarTop)
    }
}



/// Non-blocking status strip shown above the space bar while the Core is (re)starting or has failed.
struct CoreStatusBanner: View {
    @ObservedObject var model: AppModel
    /// A normal start takes well under a second, and the window already shows the cached Spaces: only a slow one is news.
    @State private var slowStart = false
    var body: some View {
        switch model.coreStatus {
        case .ready:
            EmptyView()
        case .starting:
            if !model.connected {
                // A zero-height stand-in until then, so the wait has something on screen to run from.
                ZStack { Color.clear.frame(height: 0); if slowStart { row(L10n.t("Starting Core…"), failed: false) } }
                    .task {
                        try? await Task.sleep(nanoseconds: 2_000_000_000)
                        slowStart = true
                    }
            } else { EmptyView() }
        case .restarting(let attempt, let delay):
            row(L10n.t("Core stopped — restarting (try {attempt}, {delay}s)…", ["attempt": attempt, "delay": String(format: "%.1f", delay)]), failed: false)
        case .failed(let msg):
            row(msg, failed: true)
        }
    }
    private func row(_ text: String, failed: Bool) -> some View {
        HStack(spacing: 6) {
            Image(systemName: failed ? "exclamationmark.triangle.fill" : "arrow.triangle.2.circlepath")
                .foregroundStyle(failed ? Color.red : Color.orange)
            Text(text).font(.system(size: 11)).lineLimit(2).foregroundStyle(.primary.opacity(0.85))
            Spacer(minLength: 0)
            if failed { Button(L10n.t("Retry")) { model.retryCore?() }.buttonStyle(.link).font(.system(size: 11)) }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .accessibilityElement(children: .combine)
        .onAppear { A11y.announce(text, urgent: failed) }
        .sidebarGlass(RoundedRectangle(cornerRadius: 10, style: .continuous), light: Theme.isLight, shadow: false)
        .padding(.horizontal, 10).padding(.bottom, 4)
    }
}

/// The real host name behind an SSH target ("sideprojects" → "s1.example.com"), from `ssh -G`, which reads the SSH
/// config (Include, wildcards, `user@`) without connecting. Resolved once per target, off the main thread.
@MainActor
final class SSHHostNames: ObservableObject {
    static let shared = SSHHostNames()
    @Published private(set) var names: [String: String] = [:]
    private var pending: Set<String> = []

    func name(for target: String) -> String {
        if let n = names[target] { return n }
        if !pending.contains(target) {
            pending.insert(target)
            Task.detached(priority: .utility) {
                let n = Self.resolve(target)
                await MainActor.run { self.names[target] = n ?? Self.bare(target) }
            }
        }
        return Self.bare(target)
    }

    /// The target without its user.
    nonisolated static func bare(_ t: String) -> String { t.split(separator: "@").last.map(String.init) ?? t }

    nonisolated private static func resolve(_ target: String) -> String? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
        p.arguments = ["-G", "--", target]
        let out = Pipe()
        p.standardOutput = out; p.standardError = FileHandle.nullDevice; p.standardInput = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0, let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(separator: "\n") where line.hasPrefix("hostname ") {
            return String(line.dropFirst("hostname ".count)).trimmingCharacters(in: .whitespaces)
        }
        return nil
    }
}

/// The active remote Space's connection, beside its name in the sidebar header. Connected, it is just a green dot; on
/// hover it opens to the server's full host name. While connecting, reconnecting or offline it says so ("Starting
/// Melon on the server…", "Offline · retry in 5s"). Click or right-click for Reconnect / Disconnect. Melon heals
/// dropped connections by itself; the pill only reports it.
struct RemoteStatusPill: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    let conn: RemoteConn?
    let accentHex: String?
    var connect: () -> Void
    var disconnect: () -> Void
    /// The model and Space to follow while the hover card is up (nil: the card shows `conn` as given).
    var live: (model: AppModel, spaceId: String)? = nil
    @State private var now = Date()
    @State var hover = false
    private let tick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    private func showMenu() {
        let menu = NSMenu()
        menu.addItem(ClosureMenuItem(conn?.state == .connected ? L10n.t("Reconnect Now") : conn?.failure == "not-shared" ? L10n.t("Check Again") : conn?.stopped == true ? L10n.t("Try Again") : conn?.state == .connecting || conn?.state == .reconnecting ? L10n.t("Retry Now") : L10n.t("Connect"), connect))
        if conn?.state != .disconnected { menu.addItem(ClosureMenuItem(busyState ? L10n.t("Stop Connecting") : L10n.t("Disconnect"), disconnect)) }
        if let d = conn?.detail, conn?.state != .connected, !d.isEmpty {
            menu.addItem(.separator())
            let info = NSMenuItem(title: d, action: nil, keyEquivalent: ""); info.isEnabled = false
            menu.addItem(info)
        }
        menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
    }

    static func color(_ s: RemoteConn.State?) -> Color? {
        switch s {
        case .connected: return Color(red: 0.30, green: 0.80, blue: 0.45)
        case .connecting, .reconnecting: return Color(red: 0.96, green: 0.70, blue: 0.25)
        case .offline: return Color(red: 0.95, green: 0.38, blue: 0.35)
        case .disconnected, .none: return nil
        }
    }

    static func label(_ c: RemoteConn?, now: Date = Date()) -> String {
        guard let c else { return L10n.t("Checking…") }
        switch c.state {
        case .connected: return c.host ?? L10n.t("Connected")
        case .connecting: return step(c) ?? L10n.t("Connecting…")
        case .reconnecting: return step(c) ?? L10n.t("Reconnecting…")
        case .disconnected: return L10n.t("Disconnected")
        case .offline:
            // Nothing failed: its computer hasn't made it available here.
            if c.failure == "not-shared" { return L10n.t("Not shared") }
            if c.stopped == true { return L10n.t("Couldn't connect") }
            if let at = c.retryAt {
                let s = Int((at / 1000 - now.timeIntervalSince1970).rounded(.up))
                if s > 0 { return L10n.t("Offline · retry in {s}s", ["s": s]) }
            }
            return L10n.t("Offline")
        }
    }

    /// The step a connection is on ("Setting up Melon Server…"), sent by the Core while it connects.
    private static func step(_ c: RemoteConn) -> String? {
        guard let d = c.detail?.trimmingCharacters(in: .whitespaces), !d.isEmpty, d.count <= 60 else { return nil }
        return d.hasSuffix("…") ? d : d + "…"
    }

    /// The name the person knows the server by: the SSH config entry (without `user@`), or the Melon Server's name —
    /// never the address it resolves to.
    private var fullHost: String? { conn?.host.map(SSHHostNames.bare).flatMap { $0.isEmpty ? nil : $0 } }

    private var busyState: Bool { conn?.state == .connecting || conn?.state == .reconnecting }

    /// Connected and not hovered: only the dot.
    private var quiet: Bool { conn?.state == .connected && !hover }

    private var text: String {
        if conn?.state == .connected, let h = fullHost { return h }
        return Self.label(conn, now: now)
    }

    var body: some View {
        let busy = busyState
        // A plain button that pops a native menu: SwiftUI's borderless Menu drops a custom label's dot and capsule.
        Button(action: showMenu) {
            HStack(spacing: quiet ? 0 : 5) {
                if busy {
                    ProgressView().controlSize(.mini).scaleEffect(0.7).frame(width: 8, height: 8)
                } else {
                    Circle().fill(Self.color(conn?.state) ?? Theme.frameTextFaint(accentHex)).frame(width: 6, height: 6)
                        .shadow(color: (Self.color(conn?.state) ?? .clear).opacity(quiet ? 0.6 : 0), radius: 3)
                }
                if !quiet {
                    Text(text)
                        .font(.system(size: 11)).foregroundStyle(Theme.frameTextMuted(accentHex))
                        .lineLimit(1).truncationMode(.middle)
                        .transition(.opacity.combined(with: .move(edge: .leading)))
                }
            }
            .padding(.horizontal, 7).frame(height: 20)
            .frame(minWidth: 20)
            .background(Capsule().fill(Theme.frameTextFaint(accentHex).opacity(quiet ? 0 : 0.12)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { h in withAnimation(Motion.anim(.spring(response: 0.3, dampingFraction: 0.86))) { hover = h } }
        .animation(Motion.anim(.spring(response: 0.3, dampingFraction: 0.86)), value: conn?.state)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
        .hoverTip(id: TipKey(conn: conn, host: fullHost)) {
            // The Space's connection as it changes while the card is up (Setting up Melon Server, Pairing, Connected…),
            // not as it was when the pointer arrived.
            if let live { LiveConnectionTip(model: live.model, spaceId: live.spaceId) }
            else { ConnectionTipCard(conn: conn, host: fullHost) }
        }
        // Right-click: the connection's own menu, not the sidebar's.
        .contextMenu {
            Button(conn?.state == .connected ? L10n.t("Reconnect Now") : busyState ? L10n.t("Retry Now") : L10n.t("Connect"), action: connect)
            if conn?.state != .disconnected { Button(busyState ? L10n.t("Stop Connecting") : L10n.t("Disconnect"), action: disconnect) }
            if let d = conn?.detail, conn?.state == .offline, !d.isEmpty {
                Divider()
                Text(d)
            }
        }
        .onReceive(tick) { if conn?.state == .offline { now = $0 } }
        .accessibilityLabel(L10n.t("Connection: {label}", ["label": conn?.state == .connected ? L10n.t("Connected to {host}", ["host": fullHost ?? L10n.t("the server")]) + (conn?.route.map { ", " + RouteKindLabel.describe($0) } ?? "") : Self.label(conn, now: now)]))
    }
}

private struct TipKey: Equatable { var conn: RemoteConn?; var host: String? }

/// The connection card for a Space, following its status in the model.
private struct LiveConnectionTip: View {
    @ObservedObject var model: AppModel
    let spaceId: String
    var body: some View {
        let conn = model.remoteConn[spaceId]
        ConnectionTipCard(conn: conn, host: conn?.host.map(SSHHostNames.bare).flatMap { $0.isEmpty ? nil : $0 })
            .onChange(of: conn) { _ in DispatchQueue.main.async { HoverTip.shared.refit() } }
    }
}

/// What a Space's connection is, on hover: the server, its state, how it's reached right now (route, address, speed)
/// and what Melon is doing about it when it isn't connected.
struct ConnectionTipCard: View {
    let conn: RemoteConn?
    let host: String?

    private var stateColor: Color { RemoteStatusPill.color(conn?.state) ?? .secondary }
    private var stateText: String {
        guard let c = conn else { return L10n.t("Checking…") }
        switch c.state {
        case .connected: return L10n.t("Connected")
        case .connecting: return L10n.t("Connecting…")
        case .reconnecting: return L10n.t("Reconnecting…")
        case .offline: return c.failure == "not-shared" ? L10n.t("Not shared") : c.stopped == true ? L10n.t("Couldn't connect") : L10n.t("Offline")
        case .disconnected: return L10n.t("Disconnected")
        }
    }
    private var serverKind: String { conn?.via == "environment" ? L10n.t("Melon Server") : L10n.t("SSH host") }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous).fill(stateColor.opacity(0.16))
                    Image(systemName: conn?.via == "environment" ? "server.rack" : "terminal")
                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(stateColor)
                }
                .frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(host ?? L10n.t("Server")).font(.system(size: 13, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                    HStack(spacing: 5) {
                        Circle().fill(stateColor).frame(width: 6, height: 6).shadow(color: stateColor.opacity(0.7), radius: 2.5)
                        Text(stateText).font(.system(size: 11, weight: .medium)).foregroundStyle(stateColor)
                        Text("· \(serverKind)").font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
            }
            if let c = conn {
                if c.state == .connected {
                    if let r = c.route { routeBlock(r) }
                    else if c.via != "environment" { row("terminal", L10n.t("Each command runs over SSH")) }
                } else {
                    if let d = c.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
                        Text(d).font(.system(size: 11.5)).foregroundStyle(.primary.opacity(0.85)).fixedSize(horizontal: false, vertical: true)
                    }
                    if c.stopped == true {
                        if c.failure != "not-shared" { row("exclamationmark.triangle", L10n.t("Melon stopped retrying. Fix the problem, then choose Connect.")) }
                    } else if c.state == .reconnecting || c.state == .offline || c.state == .connecting {
                        row("arrow.triangle.2.circlepath", c.retryAt.map { at in
                            let s = Int((at / 1000 - Date().timeIntervalSince1970).rounded(.up))
                            return s > 0 ? L10n.t("Trying again in {s}s, by itself", ["s": s]) : L10n.t("Trying again, by itself")
                        } ?? L10n.t("Melon keeps trying by itself"))
                    }
                }
            }
            Divider().opacity(0.6)
            HStack(spacing: 6) {
                if conn?.state == .connected {
                    Image(systemName: "lock.fill").font(.system(size: 9, weight: .semibold))
                    Text(L10n.t("End-to-end encrypted"))
                    Spacer(minLength: 8)
                } else { Spacer(minLength: 0) }
                Text(L10n.t("Click for options"))
            }
            .font(.system(size: 10.5)).foregroundStyle(.tertiary)
        }
    }

    @ViewBuilder private func routeBlock(_ r: ActiveRouteInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: Self.symbol(r)).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).frame(width: 16)
                VStack(alignment: .leading, spacing: 1) {
                    Text(Self.routeName(r)).font(.system(size: 12, weight: .medium))
                    Text(Self.routeHow(r)).font(.system(size: 10.5)).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if let ms = r.latencyMs { LatencyChip(ms: ms) }
            }
            if let a = r.host, r.kind != "tunnel", a != host {
                HStack(spacing: 8) {
                    Image(systemName: "number").font(.system(size: 10, weight: .semibold)).foregroundStyle(.tertiary).frame(width: 16)
                    Text(a).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        .textSelection(.disabled)
                }
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.05)))
    }

    private func row(_ symbol: String, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol).font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary).frame(width: 16)
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    static func symbol(_ r: ActiveRouteInfo) -> String {
        switch r.kind {
        case "tunnel": return "cloud"
        case "ssh": return "terminal"
        case "local": return "desktopcomputer"
        default:
            switch r.via {
            case "tailnet": return "point.3.connected.trianglepath.dotted"
            case "ipv6": return "globe"
            case "mapped": return "arrow.left.arrow.right"
            default: return "wifi"
            }
        }
    }
    static func routeName(_ r: ActiveRouteInfo) -> String {
        switch r.kind {
        case "tunnel": return L10n.t("Cloudflare tunnel")
        case "ssh": return "SSH"
        case "local": return L10n.t("This computer")
        default: return RouteKindLabel.name(r.kind, via: r.via)
        }
    }
    static func routeHow(_ r: ActiveRouteInfo) -> String {
        switch r.kind {
        case "tunnel": return L10n.t("Through Cloudflare")
        case "ssh": return L10n.t("Through an SSH connection")
        case "local": return L10n.t("On this Mac")
        default: return r.source == "bonjour" ? L10n.t("Direct · found nearby") : L10n.t("Direct connection")
        }
    }
}

/// A connection's round trip, coloured by how it feels: quick, fine, slow.
private struct LatencyChip: View {
    let ms: Int
    var body: some View {
        let c: Color = ms < 40 ? Color(red: 0.30, green: 0.80, blue: 0.45) : ms < 150 ? Color(red: 0.96, green: 0.70, blue: 0.25) : Color(red: 0.95, green: 0.38, blue: 0.35)
        HStack(spacing: 4) {
            Image(systemName: "bolt.fill").font(.system(size: 8, weight: .bold))
            Text(L10n.t("{ms} ms", ["ms": ms])).font(.system(size: 10.5, weight: .semibold).monospacedDigit())
        }
        .foregroundStyle(c)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(Capsule().fill(c.opacity(0.14)))
    }
}

/// An NSMenuItem that runs a closure.
final class ClosureMenuItem: NSMenuItem {
    private let run: () -> Void
    init(_ title: String, _ run: @escaping () -> Void) {
        self.run = run
        super.init(title: title, action: #selector(fire), keyEquivalent: "")
        target = self
    }
    required init(coder: NSCoder) { fatalError() }
    @objc private func fire() { run() }
}

/// The sidebar tab list's content position and height.
enum TabListMetrics {
    struct Value: Equatable { var top: CGFloat = 0; var height: CGFloat = 0 }
}

/// Where the tab list is scrolled to. Its own object, so a scroll redraws only the views that observe it.
@MainActor
private final class TabListScroll: ObservableObject {
    /// The list's content: its top (relative to the visible area) and height.
    @Published private(set) var metrics = TabListMetrics.Value()
    @Published private(set) var scrollerShown = false
    /// Where the active tab's row last was, in the list's content coordinates (nil until it reports). A row scrolled far
    /// away leaves the lazy stack and stops reporting; it keeps its last place in the list.
    @Published private(set) var activeRow: CGRect?
    private var hide: DispatchWorkItem?

    func report(_ frame: CGRect?) { if frame != activeRow { activeRow = frame } }

    func update(_ m: TabListMetrics.Value) {
        let scrolled = abs(m.top - metrics.top) > 0.5
        if m != metrics { metrics = m }
        guard scrolled else { return }
        if !scrollerShown { scrollerShown = true }
        hide?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.scrollerShown = false }
        hide = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: work)
    }
}

/// A 3-point capsule at the right edge: where the visible part sits in the list, shown while it scrolls.
private struct ThinScroller: View {
    @ObservedObject var scroll: TabListScroll
    let viewport: CGFloat
    let color: Color

    var body: some View {
        let content = scroll.metrics.height
        if content > viewport + 1, viewport > 0 {
            let thumb = max(28, viewport * viewport / content)
            let progress = min(1, max(0, -scroll.metrics.top / (content - viewport)))
            Capsule()
                .fill(color.opacity(0.32))
                .frame(width: 3, height: thumb)
                .offset(x: -2, y: progress * (viewport - thumb))
                .opacity(scroll.scrollerShown ? 1 : 0)
                .animation(Motion.anim(.easeOut(duration: 0.25)), value: scroll.scrollerShown)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// Arc's arrow: when the current tab is scrolled out of view, a round button at that edge brings it back.
private struct ActiveRowArrow: View {
    @ObservedObject var scroll: TabListScroll
    let viewport: CGFloat
    /// The scroll id of the row showing the active tab.
    let row: String?
    let light: Bool
    let reveal: (String) -> Void

    /// Which edge the row has been scrolled past, if any. Its frame is in the list's content, so it only changes with
    /// layout; the scroll position comes from the NSScrollView (a geometry preference doesn't reliably leave a scroll view).
    private var edge: VerticalEdge? {
        guard let f = scroll.activeRow, viewport > 0 else { return nil }
        let minY = f.minY + scroll.metrics.top, maxY = f.maxY + scroll.metrics.top
        if maxY < 6 { return .top }
        if minY > viewport - 6 { return .bottom }
        return nil
    }

    var body: some View {
        let edge = edge
        VStack {
            if edge == .bottom { Spacer(minLength: 0) }
            if let edge, let row {
                ScrollToTabButton(up: edge == .top, light: light) { reveal(row) }
                    .help(L10n.t("Show Current Tab"))
                    .accessibilityLabel(L10n.t("Scroll to current tab"))
                    .padding(.vertical, 8)
                    .transition(.opacity.combined(with: .scale(scale: 0.8)))
            }
            if edge == .top { Spacer(minLength: 0) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(Motion.anim(.easeOut(duration: 0.18)), value: edge)
    }
}

/// The tab list's content coordinate space, where the active tab's row reports its frame.
private let activeRowSpace = "sidebarTabContent"

private extension View {
    /// Reports this row's frame in the list's content when it is the active tab's row.
    /// Always the same view whether the row is active or not: a branch here swapped the row for a new one when it became
    /// active (its state reset, and a folder row played its insertion transition), which made a woken Pinned tab glitch.
    func activeRowProbe(_ active: Bool, report: @escaping (CGRect) -> Void) -> some View {
        background(GeometryReader { g in
            let f = g.frame(in: .named(activeRowSpace))
            Color.clear
                .onAppear { if active { report(f) } }
                .onChange(of: f) { if active { report($0) } }
                .onChange(of: active) { if $0 { report(f) } }
        })
    }
}

/// Reads the scroll position and content height straight from the NSScrollView a SwiftUI ScrollView is built on (a
/// geometry preference doesn't reliably leave the scroll view): placed inside the content, it finds the enclosing
/// scroll view and reports whenever the visible area or the content size changes.

private struct ScrollObserver: NSViewRepresentable {
    var onChange: (TabListMetrics.Value) -> Void

    func makeNSView(context: Context) -> Probe { Probe(onChange: onChange) }
    func updateNSView(_ v: Probe, context: Context) { v.onChange = onChange }

    final class Probe: NSView {
        var onChange: (TabListMetrics.Value) -> Void
        private weak var observed: NSScrollView?

        init(onChange: @escaping (TabListMetrics.Value) -> Void) {
            self.onChange = onChange
            super.init(frame: .zero)
        }
        required init?(coder: NSCoder) { fatalError() }
        deinit { NotificationCenter.default.removeObserver(self) }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let sv = enclosingScrollView, sv !== observed else { return }
            observed = sv
            NotificationCenter.default.removeObserver(self)
            sv.contentView.postsBoundsChangedNotifications = true
            NotificationCenter.default.addObserver(self, selector: #selector(changed), name: NSView.boundsDidChangeNotification,
                                                   object: sv.contentView)
            if let doc = sv.documentView {
                doc.postsFrameChangedNotifications = true
                NotificationCenter.default.addObserver(self, selector: #selector(changed), name: NSView.frameDidChangeNotification,
                                                       object: doc)
            }
            changed()
        }

        @objc private func changed() {
            guard let sv = observed, let doc = sv.documentView else { return }
            let m = TabListMetrics.Value(top: -sv.contentView.bounds.minY, height: doc.frame.height)
            DispatchQueue.main.async { [weak self] in self?.onChange(m) }   // never mutate SwiftUI state mid-layout
        }
    }
}


// MARK: - Dev (--melon-test-split-dnd)

extension SidebarView {
    /// Dev: run what letting go of `dragged` over row `target` (a tab, a folder, or a split by its splitId) in `zone`
    /// does: the same RowDrop the row's drop delegate runs, with its checks. Returns false when the row refuses it.
    @discardableResult
    func testDrop(_ dragged: SidebarDragged, on target: UUID, zone: SidebarDropZone, x: CGFloat = 60, leading: Bool = false) -> Bool {
        var drop: RowDrop?
        for line in pinnedLines() where line.id == target {
            switch line {
            case .folder(let f, let depth):
                drop = pinnedDrop(f.id, in: f.parentId.flatMap { p in browser.isFolder(p) ? p : nil }, depth: depth,
                                  isFolder: true, expanded: !f.collapsed)
            case .tab(let t, let depth):
                drop = pinnedDrop(t.id, in: t.folderId, depth: depth, isFolder: false, expanded: false)
            case .split(let gid, let members, let depth):
                let lead = browser.splitGroupTabs(gid).first { id in members.contains { $0.id == id } } ?? members[0].id
                drop = pinnedDrop(lead, in: members[0].folderId, depth: depth, isFolder: false, expanded: false, isSplit: true)
            }
        }
        if drop == nil {
            if let members = splitGroups[target] { drop = todayDrop(members[0].id, splits: false) }
            else if ungrouped.contains(where: { $0.id == target }) { drop = todayDrop(target) }
        }
        // As TabDropDelegate: no middle band unless the row has one for this item; a split pill is all "before".
        guard let drop, drop.accepts(dragged), !dragged.carries(target) else { return false }
        var z = zone
        if z == .middle && drop.middle(dragged) == nil { z = .before }
        if splitGroups[target] != nil || pinnedSplitGroups[target] != nil { z = .before }
        drop.perform(dragged, z, x, leading)
        return true
    }
    func testDropOnDivider(_ d: SidebarDragged) { dropOnDivider(d) }
    func testDropAtEnd(_ d: SidebarDragged) { dropAtEnd(d) }

    /// Dev: the sidebar's lines as text — the Pinned section (indented by folder), then Today — labelling each tab by
    /// `label`. A split prints as its grid.
    func testDescribe(_ label: (TabInfo) -> String) -> String {
        func lbl(_ id: UUID) -> String { browser.info(id).map(label) ?? "?" }
        func split(_ gid: UUID, _ members: [TabInfo]) -> String {
            let tree = browser.paneTreeForGroup(gid, members: members.map(\.id))
            var s = "SPLIT " + (tree?.describe(lbl) ?? members.map(label).joined(separator: ","))
            if let n = browser.splitGroupName(gid) { s += " name=\(n)" }
            if let i = browser.splitGroupIcon(gid) { s += " icon=\(i)" }
            return s
        }
        var out = ""
        for line in pinnedLines() {
            let pad = String(repeating: "  ", count: line.depth)
            switch line {
            case .folder(let f, _): out += pad + "FOLDER \(f.name)\n"
            case .tab(let t, _): out += pad + "TAB \(label(t))\n"
            case .split(let gid, let members, _): out += pad + split(gid, members) + "\n"
            }
        }
        out += "-- Today --\n"
        for tab in ungrouped {
            if let gid = tab.splitId, let members = splitGroups[gid] {
                if tab.id == members.first?.id { out += split(gid, members) + "\n" }
            } else { out += "TAB \(label(tab))\n" }
        }
        return out
    }
}


// MARK: - Dev (--melon-test-sidebar-render <png>)

/// Dev: the remote pill in each state (connected at rest and hovered, connecting, offline) and a tab row showing the
/// left- and right-half split drop hints, rendered to a PNG.
@MainActor
enum SidebarDevRender {
    static func render(to path: String, accentHex: String?) {
        func conn(_ st: RemoteConn.State, _ detail: String? = nil) -> RemoteConn {
            RemoteConn(spaceId: "x", host: "sideprojects", via: "environment", state: st, detail: detail, since: 0, retryAt: nil)
        }
        func row(_ leading: Bool?) -> some View {
            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 4).fill(Color.white.opacity(0.8)).frame(width: 16, height: 16)
                Text(L10n.t("Example Domain")).font(.system(size: 13)).foregroundStyle(.white)
                Spacer()
            }
            .padding(.horizontal, 10).frame(width: 240, height: 34)
            .overlay { if let leading { SplitDropHint(leading: leading) } }
        }
        let v = VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) { Text(L10n.t("Test")).foregroundStyle(.white); Spacer(); RemoteStatusPill(conn: conn(.connected), accentHex: accentHex, connect: {}, disconnect: {}) }
            HStack(spacing: 10) { Text(L10n.t("Test")).foregroundStyle(.white); Spacer(); RemoteStatusPill(conn: conn(.connected), accentHex: accentHex, connect: {}, disconnect: {}, hover: true) }
            HStack(spacing: 10) { Text(L10n.t("Test")).foregroundStyle(.white); Spacer(); RemoteStatusPill(conn: conn(.offline, "refused"), accentHex: accentHex, connect: {}, disconnect: {}) }
            row(nil); row(true); row(false)
        }
        .padding(16).frame(width: 272)
        .background(Color(red: 0.36, green: 0.55, blue: 0.94))
        let r = ImageRenderer(content: v); r.scale = 2
        if let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: path))
        }
    }
}

/** Scrolls the Space switcher's row with an animation: SwiftUI's ScrollViewReader jumps on macOS. */
final class SwitcherScroller {
    weak var view: NSScrollView?
    /// The rail's column rather than the bottom row.
    var vertical = false
    private var observers: [NSObjectProtocol] = []
    private var onEdges: ((Bool, Bool) -> Void)?
    private var wheelMonitor: Any?

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
        if let wheelMonitor { NSEvent.removeMonitor(wheelMonitor) }
    }

    /// A vertical turn of the wheel (or vertical swipe) over the row scrolls it sideways; AppKit only does that with ⇧.
    /// Sideways scrolls are the scroll view's own.
    private func wheel(_ e: NSEvent) -> Bool {
        guard !vertical, let sv = view, let doc = sv.documentView, let window = sv.window, e.window === window,
              !sv.isHiddenOrHasHiddenAncestor, abs(e.scrollingDeltaY) > abs(e.scrollingDeltaX),
              !e.modifierFlags.contains(.control),
              sv.bounds.contains(sv.convert(e.locationInWindow, from: nil)) else { return false }
        if let content = window.contentView,
           let hit = content.hitTest(content.superview?.convert(e.locationInWindow, from: nil) ?? e.locationInWindow),
           !hit.isDescendant(of: sv), !sv.isDescendant(of: hit) { return false }
        let clip = sv.contentView
        let maxX = max(0, doc.frame.width - clip.bounds.width)
        // A wheel without precise deltas counts in notches: about a tile each.
        let delta = e.scrollingDeltaY * (e.hasPreciseScrollingDeltas ? 1 : 38)
        clip.setBoundsOrigin(NSPoint(x: min(max(0, clip.bounds.origin.x - delta), maxX), y: clip.bounds.origin.y))
        sv.reflectScrolledClipView(clip)
        return true
    }

    /// Follow `sv`'s scrolling: whether the row is at its start and at its end (where no fade is drawn), from the scroll
    /// view itself, so a scroll SwiftUI didn't make (a glide, a trackpad swipe) updates the fades too.
    func attach(_ sv: NSScrollView, edges: @escaping (Bool, Bool) -> Void) {
        onEdges = edges
        if wheelMonitor == nil {
            wheelMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] e in
                self?.wheel(e) == true ? nil : e
            }
        }
        if view !== sv {
            observers.forEach(NotificationCenter.default.removeObserver)
            view = sv
            sv.contentView.postsBoundsChangedNotifications = true
            // The frames too: a window resize or a new Space changes what fits without any scrolling.
            sv.contentView.postsFrameChangedNotifications = true
            sv.documentView?.postsFrameChangedNotifications = true
            let watched: [(NSNotification.Name, NSView?)] = [(NSView.boundsDidChangeNotification, sv.contentView),
                                                            (NSView.frameDidChangeNotification, sv.contentView),
                                                            (NSView.frameDidChangeNotification, sv.documentView)]
            observers = watched.compactMap { name, object in
                object.map { NotificationCenter.default.addObserver(forName: name, object: $0, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.reportEdges() }
                } }
            }
        }
        // After this layout pass: the report sets SwiftUI state.
        DispatchQueue.main.async { [weak self] in self?.reportEdges() }
    }

    private func reportEdges() {
        guard let sv = view, let doc = sv.documentView else { return }
        let clip = sv.contentView.bounds
        if vertical {
            let y = doc.isFlipped ? clip.origin.y : doc.frame.height - clip.maxY
            onEdges?(y <= 1, y + clip.height >= doc.frame.height - 1)
        } else {
            onEdges?(clip.origin.x <= 1, clip.maxX >= doc.frame.width - 1)
        }
    }

    /// Bring `x` (in the row's content) to the middle of the visible part, gliding there. False when there's no scroll view.
    @discardableResult
    func glide(toCenter x: CGFloat, animated: Bool) -> Bool {
        guard let sv = view, let doc = sv.documentView else { return false }
        let clip = sv.contentView
        let along = { (size: CGSize) in self.vertical ? size.height : size.width }
        let to = min(max(0, x - along(clip.bounds.size) / 2), max(0, along(doc.frame.size) - along(clip.bounds.size)))
        let target = vertical ? NSPoint(x: clip.bounds.origin.x, y: to) : NSPoint(x: to, y: clip.bounds.origin.y)
        guard abs(target.x - clip.bounds.origin.x) > 0.5 || abs(target.y - clip.bounds.origin.y) > 0.5 else { return true }
        if !animated {
            clip.setBoundsOrigin(target)
            sv.reflectScrolledClipView(clip)
            return true
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.38
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.25, 0.1, 0.25, 1)
            ctx.allowsImplicitAnimation = true
            clip.animator().setBoundsOrigin(target)
        } completionHandler: {
            sv.reflectScrolledClipView(clip)
        }
        return true
    }
}

/** Reports the NSScrollView a SwiftUI view sits in (once it is in a window). */
struct EnclosingScrollViewFinder: NSViewRepresentable {
    var found: (NSScrollView) -> Void
    func makeNSView(context: Context) -> NSView { NSView() }
    func updateNSView(_ v: NSView, context: Context) {
        DispatchQueue.main.async { if let sv = v.enclosingScrollView { found(sv) } }
    }
}

/// The hibernation rows of a web tab's menu. Why a tab is awake is asked only when chosen: a menu is built for every row.
struct TabSleepMenu: View {
    let browser: BrowserModel
    let id: UUID
    var body: some View {
        Button(L10n.t("Hibernate Tab")) { browser.hibernatePage(id) }.disabled(!browser.awakeTabs.contains(id))
        Button(L10n.t("Hibernate Other Tabs")) { browser.hibernateOtherPages(id) }
        Button(L10n.t("Why Is This Tab Awake?")) { browser.explainAwake(id) }.disabled(!browser.awakeTabs.contains(id))
    }
}

/// A tab's icon as the sidebar draws it, for the screen-share picker.
struct TabPickerIcon: View {
    let tab: TabInfo
    var size: CGFloat
    var body: some View { Favicon(tab: tab, size: size, showsAgentBadge: false) }
}
