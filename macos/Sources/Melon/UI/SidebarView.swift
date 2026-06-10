import SwiftUI
import UniformTypeIdentifiers

/// What the command bar should open as (PLAN.md §6B).
enum CommandBarMode { case newTab, editURL }

/// The sidebar — NATIVE SwiftUI (PLAN.md §4, §5), styled to match Arc exactly. Top: traffic-light
/// inset + pinned favicon tiles. Middle: the space header + the vertical tab list (soft translucent
/// active pill, no accent bar). Bottom: the Space switcher (the project switcher, §1.1).
struct SidebarView: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var model: AppModel
    @ObservedObject private var downloads = DownloadsManager.shared

    var openCommandBar: (CommandBarMode) -> Void
    var onNewSpace: () -> Void
    var onToggleSidebar: () -> Void = {}

    @State private var showDownloads = false

    private var activeSpace: Space? { model.spaces.first { $0.id == model.activeSpaceId } }
    private var accent: Color { Theme.accent(activeSpace?.accent) }

    var body: some View {
        VStack(spacing: 0) {
            Color.clear.frame(height: 38)          // room for the traffic lights (URL/nav live in the
                                                   // content top bar now, Arc-style)
            pinnedTiles
            spaceHeader
            tabList
            Spacer(minLength: 0)
            spaceBar
        }
        .background(
            ZStack {
                LinearGradient(colors: [Theme.sidebarTop, Theme.sidebarBottom],
                               startPoint: .top, endPoint: .bottom)
                // Per-space accent tint (Arc's gradient spaces) — subtle, like Arc's near-neutral spaces.
                LinearGradient(colors: [accent.opacity(0.14), accent.opacity(0.02)],
                               startPoint: .top, endPoint: .bottom)
                // Subtle film grain — Arc's sidebar has a noisy texture, not a flat gradient.
                Image(nsImage: Theme.grain).resizable(resizingMode: .tile)
                    .opacity(0.045).blendMode(.plusLighter).allowsHitTesting(false)
            }
            .ignoresSafeArea()   // paint behind the title-bar / traffic-light area too
        )
        // A hairline separates the sidebar from the (darker) content area (Arc).
        .overlay(alignment: .trailing) {
            Rectangle().fill(Color.white.opacity(0.07)).frame(width: 1).ignoresSafeArea()
        }
        .frame(minWidth: 230)
    }

    // MARK: - Address bar (Arc puts it at the top of the sidebar, not over the content)

    private var active: TabInfo? { browser.activeTab }
    private var addrHasURL: Bool { !(active?.url.isEmpty ?? true) }
    private var addrSecure: Bool { active?.url.hasPrefix("https://") ?? false }
    private var reloadIcon: String { active?.isLoading == true ? "xmark" : "arrow.clockwise" }
    private var addrText: String {
        guard let raw = active?.url, !raw.isEmpty else { return "Search or enter address" }
        if raw.hasPrefix("melon://") { return raw }
        return URL(string: raw)?.host ?? raw
    }

    /// Traffic-light row: the window's traffic lights float top-left; nav (back/forward/reload) sit
    /// at the right, matching Arc's top bar. The URL bar is a separate full-width row below.
    private var topNavRow: some View {
        HStack(spacing: 1) {
            Spacer(minLength: 0)
            sidebarNav("chevron.backward", active?.canGoBack ?? false) { browser.goBack() }
            sidebarNav("chevron.forward", active?.canGoForward ?? false) { browser.goForward() }
            sidebarNav(reloadIcon, active != nil) {
                if active?.isLoading == true { browser.stop() } else { browser.reload() }
            }
            sidebarNav("sidebar.left", true, action: onToggleSidebar)   // hide → floating (Arc)
        }
        .frame(height: 30).padding(.horizontal, 8).padding(.top, 4)
    }

    private var addressBar: some View {
      VStack(spacing: 0) {
        HStack(spacing: 6) {
            // The URL text area opens the command bar to edit the address (Arc ⌘L).
            Button { openCommandBar(.editURL) } label: {
                HStack(spacing: 6) {
                    Image(systemName: addrSecure ? "lock.fill" : "magnifyingglass")
                        .font(.system(size: 10)).foregroundStyle(Theme.textMuted)
                    Text(addrText)
                        .font(.system(size: 12.5)).foregroundStyle(addrHasURL ? Theme.text : Theme.textFaint)
                        .lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // Separate copy button so it copies (instead of triggering the edit button).
            if addrHasURL {
                Button {
                    if let u = browser.activeURLString {
                        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(u, forType: .string)
                    }
                } label: {
                    Image(systemName: "doc.on.doc").font(.system(size: 10)).foregroundStyle(Theme.textFaint)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).help("Copy URL")
            }
        }
        .padding(.horizontal, 9).padding(.vertical, 6)
        .background(Theme.capsule, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.separator, lineWidth: 1))
        .padding(.horizontal, 10).padding(.bottom, 8)
        // Extensions + downloads (re-homed from the old per-pane toolbar) — only when present.
        if hasToolbarExtras {
            HStack(spacing: 4) {
                if #available(macOS 15.4, *) { ExtensionsBar(refreshKey: (active?.url.hashValue ?? 0) ^ browser.tabs.count) }
                Spacer(minLength: 0)
                if !downloads.items.isEmpty {
                    Button { showDownloads.toggle() } label: {
                        Image(systemName: downloads.hasActive ? "arrow.down.circle.fill" : "arrow.down.circle")
                            .font(.system(size: 13)).frame(width: 24, height: 22)
                            .foregroundStyle(downloads.hasActive ? Theme.text : Theme.textMuted).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .popover(isPresented: $showDownloads, arrowEdge: .bottom) { DownloadsPopover(model: downloads) }
                }
            }
            .padding(.horizontal, 12).padding(.bottom, 6)
        }
      }
    }

    private var hasToolbarExtras: Bool {
        if !downloads.items.isEmpty { return true }
        if #available(macOS 15.4, *) { return !WebExtensionsManager.shared.items.isEmpty }
        return false
    }

    private func sidebarNav(_ icon: String, _ enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .medium))
                .frame(width: 22, height: 24)
                .foregroundStyle(enabled ? Theme.text.opacity(0.75) : Theme.textFaint.opacity(0.4))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(!enabled)
    }

    // MARK: - Pinned favicon tiles (Arc top grid)

    private var pinned: [TabInfo] { browser.visibleTabs.filter { $0.pinned } }
    private var open: [TabInfo] { browser.visibleTabs.filter { !$0.pinned } }

    @ViewBuilder private var pinnedTiles: some View {
        if !pinned.isEmpty {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 7), count: 5), spacing: 7) {
                ForEach(pinned) { tab in
                    PinnedTile(tab: tab, active: tab.id == browser.activeTabId, accent: accent) {
                        browser.select(tab.id)
                    }
                }
            }
            .padding(.horizontal, 12).padding(.bottom, 6)
        }
    }

    // MARK: - Space header

    private var spaceHeader: some View {
        HStack(spacing: 7) {
            Text(activeSpace?.icon ?? "🍉").font(.system(size: 13))
            Text(activeSpace?.name ?? "Melon")
                .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.textMuted)
            Spacer()
        }
        .padding(.horizontal, 14).padding(.vertical, 6)
    }

    // MARK: - Tab list

    private var ungrouped: [TabInfo] { open.filter { $0.folderId == nil } }

    private var tabList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                newTabButton
                // Folders (Arc-style groups) first, each collapsible with its tabs nested.
                ForEach(browser.visibleFolders) { folder in
                    let folderTabs = open.filter { $0.folderId == folder.id }
                    FolderRow(folder: folder, count: folderTabs.count,
                              toggle: { browser.toggleFolder(folder.id) },
                              rename: { promptRenameFolder(folder) },
                              delete: { browser.deleteFolder(folder.id) },
                              newTabInside: { let id = browser.newTab(); browser.setFolder(id, folder.id) },
                              dropTab: { browser.setFolder($0, folder.id) })
                    if !folder.collapsed {
                        ForEach(folderTabs) { tab in tabRow(tab, indented: true) }
                    }
                }
                // Ungrouped tabs.
                ForEach(ungrouped) { tab in tabRow(tab, indented: false) }
                // Drop past the last row → move to the end (and ungroup).
                Color.clear.frame(height: 8)
                    .onDrop(of: [.text], isTargeted: nil) { providers in
                        TabRow.loadDraggedID(providers) { browser.setFolder($0, nil); browser.moveTab($0, before: nil) }
                    }
            }
            .animation(.spring(response: 0.32, dampingFraction: 0.82), value: open.map(\.id))  // smooth reorder
            .padding(.horizontal, 8)
        }
    }

    @ViewBuilder private func tabRow(_ tab: TabInfo, indented: Bool) -> some View {
        TabRow(tab: tab, active: tab.id == browser.activeTabId, indented: indented,
               canMoveUp: browser.canMoveTab(tab.id, by: -1),
               canMoveDown: browser.canMoveTab(tab.id, by: 1),
               folders: browser.visibleFolders,
               select: { browser.select(tab.id) },
               close: { browser.closeTab(tab.id) },
               pin: { browser.togglePin(tab.id) },
               duplicate: { browser.duplicate(tab.id) },
               copyLink: { browser.copyLink(tab.id) },
               closeOthers: { browser.closeOthers(tab.id) },
               moveUp: { browser.moveTab(tab.id, by: -1) },
               moveDown: { browser.moveTab(tab.id, by: 1) },
               move: { dragged in browser.moveTab(dragged, before: tab.id) },
               addToNewFolder: { browser.newFolder(containing: tab.id) },
               moveToFolder: { browser.setFolder(tab.id, $0) })
    }

    private func promptRenameFolder(_ folder: TabFolder) {
        let alert = NSAlert()
        alert.messageText = "Rename Folder"
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 22))
        field.stringValue = folder.name
        alert.accessoryView = field
        alert.addButton(withTitle: "Rename"); alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn { browser.renameFolder(folder.id, to: field.stringValue) }
    }

    private func textPrompt(_ title: String, _ info: String, _ initial: String) -> String? {
        let alert = NSAlert(); alert.messageText = title; alert.informativeText = info
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 22)); field.stringValue = initial
        alert.accessoryView = field
        alert.addButton(withTitle: "OK"); alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil
    }
    private func promptRenameSpace(_ space: Space) {
        if let n = textPrompt("Rename Space", "", space.name) { model.renameSpace(space.id, to: n) }
    }
    private func promptSpaceIcon(_ space: Space) {
        if let i = textPrompt("Set Space Icon", "Enter an emoji.", space.icon ?? "") { model.setSpaceIcon(space.id, i) }
    }
    private func confirmDeleteSpace(_ space: Space) {
        let alert = NSAlert(); alert.messageText = "Delete “\(space.name)”?"
        alert.informativeText = "This removes the Space and its tabs from the sidebar."
        alert.addButton(withTitle: "Delete"); alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn { model.deleteSpace(space.id) }
    }

    private var newTabButton: some View {
        Button { openCommandBar(.newTab) } label: {
            HStack(spacing: 9) {
                Image(systemName: "plus").font(.system(size: 11, weight: .semibold)).frame(width: 16)
                Text("New Tab").font(.system(size: 13))
                Spacer()
            }
            .foregroundStyle(Theme.textFaint)
            .padding(.horizontal, 8).padding(.vertical, 7)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Bottom spaces bar

    private var spaceBar: some View {
        VStack(spacing: 0) {
            Divider().overlay(Theme.separator)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(model.spaces) { space in
                        SpaceIcon(space: space,
                                  active: space.id == model.activeSpaceId,
                                  status: model.spaceStatus[space.id] ?? .idle,
                                  accent: Theme.accent(space.accent)) {
                            model.activeSpaceId = space.id
                            browser.currentSpaceId = space.id
                        }
                        .contextMenu {
                            Button("Rename…") { promptRenameSpace(space) }
                            Button("Set Icon…") { promptSpaceIcon(space) }
                            Menu("Color") {
                                ForEach(AppModel.accentPalette, id: \.hex) { c in
                                    Button(c.name) { model.setSpaceAccent(space.id, c.hex) }
                                }
                            }
                            Divider()
                            Button("Delete Space", role: .destructive) { confirmDeleteSpace(space) }
                                .disabled(model.spaces.count <= 1)
                        }
                    }
                    Button(action: onNewSpace) {
                        Image(systemName: "plus")
                            .font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.textMuted)
                            .frame(width: 28, height: 28)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
            }
        }
    }
}

// MARK: - Rows / tiles

private struct TabRow: View {
    let tab: TabInfo
    let active: Bool
    var indented: Bool = false
    var canMoveUp: Bool
    var canMoveDown: Bool
    var folders: [TabFolder] = []
    var select: () -> Void
    var close: () -> Void
    var pin: () -> Void
    var duplicate: () -> Void
    var copyLink: () -> Void
    var closeOthers: () -> Void
    var moveUp: () -> Void
    var moveDown: () -> Void
    var move: (UUID) -> Void
    var addToNewFolder: () -> Void = {}
    var moveToFolder: (UUID?) -> Void = { _ in }
    @State private var hover = false
    @State private var dropTargeted = false

    var body: some View {
        // A plain tappable row (not a Button) so right-click reliably surfaces the context menu.
        HStack(spacing: 9) {
            if tab.incognito {
                Image(systemName: "eyeglasses").font(.system(size: 12))
                    .foregroundStyle(Theme.textMuted).frame(width: 16).help("Private tab")
            } else {
                Favicon(tab: tab, size: 16)
            }
            Text(tab.title.isEmpty ? "New Tab" : tab.title)
                .font(.system(size: 13))
                .foregroundStyle(active ? Theme.text : Theme.textMuted)
                .lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
            if hover {
                Button(action: close) {
                    Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                        .foregroundStyle(Theme.textMuted)
                        .frame(width: 18, height: 18)
                        .background(Theme.elevatedHover, in: RoundedRectangle(cornerRadius: 5))
                }
                .buttonStyle(.plain)
            } else if tab.isLoading {
                ProgressView().controlSize(.small).scaleEffect(0.55).frame(width: 18, height: 18)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 7)
        .padding(.leading, indented ? 14 : 0)                 // nested under a folder (Arc)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(active ? Theme.activePill : (hover ? Theme.elevatedHover : .clear))
                .padding(.leading, indented ? 14 : 0)
        )
        .animation(.easeOut(duration: 0.18), value: active)   // Arc's smooth tab transitions
        .animation(.easeOut(duration: 0.12), value: hover)
        // Refined insertion indicator: a leading dot + a soft-glowing rounded bar (Arc-like).
        .overlay(alignment: .top) {
            if dropTargeted {
                HStack(spacing: 4) {
                    Circle().fill(Theme.accent(nil)).frame(width: 6, height: 6)
                    Capsule().fill(Theme.accent(nil)).frame(height: 2.5)
                }
                .padding(.horizontal, 6).offset(y: -2)
                .shadow(color: Theme.accent(nil).opacity(0.55), radius: 3)
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.12), value: dropTargeted)
        .contentShape(Rectangle())
        .onTapGesture(perform: select)
        .onHover { hover = $0 }
        .onDrag { NSItemProvider(object: tab.id.uuidString as NSString) }
        .onDrop(of: [.text], isTargeted: $dropTargeted) { providers in
            Self.loadDraggedID(providers, move)
        }
        .contextMenu {
            Button(tab.pinned ? "Unpin" : "Pin", action: pin)
            Button("Duplicate", action: duplicate)
            Button("Copy Link", action: copyLink)
            Divider()
            Button("Move Up", action: moveUp).disabled(!canMoveUp)
            Button("Move Down", action: moveDown).disabled(!canMoveDown)
            Menu("Move to Folder") {
                Button("New Folder…", action: addToNewFolder)
                if !folders.isEmpty { Divider() }
                ForEach(folders) { f in
                    Button(f.name) { moveToFolder(f.id) }.disabled(f.id == tab.folderId)
                }
                if tab.folderId != nil {
                    Divider()
                    Button("Remove from Folder") { moveToFolder(nil) }
                }
            }
            Divider()
            Button("Close Tab", action: close)
            Button("Close Other Tabs", action: closeOthers)
        }
    }

    /// Pull the dragged tab's UUID out of the drop providers and hand it to `apply` on the main
    /// thread. Returns true synchronously so SwiftUI accepts the drop.
    @discardableResult
    static func loadDraggedID(_ providers: [NSItemProvider], _ apply: @escaping (UUID) -> Void) -> Bool {
        guard let p = providers.first else { return false }
        _ = p.loadObject(ofClass: NSString.self) { obj, _ in
            guard let s = obj as? String, let id = UUID(uuidString: s) else { return }
            DispatchQueue.main.async { apply(id) }
        }
        return true
    }
}

/// A collapsible Arc-style tab folder header. Click to expand/collapse; drop a tab onto it to add it.
private struct FolderRow: View {
    let folder: TabFolder
    let count: Int
    var toggle: () -> Void
    var rename: () -> Void
    var delete: () -> Void
    var newTabInside: () -> Void
    var dropTab: (UUID) -> Void
    @State private var hover = false
    @State private var dropTargeted = false

    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: folder.collapsed ? "chevron.right" : "chevron.down")
                .font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint).frame(width: 10)
            Image(systemName: "folder").font(.system(size: 11)).foregroundStyle(Theme.textMuted)
            Text(folder.name).font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Theme.textMuted).lineLimit(1)
            Spacer(minLength: 0)
            Text("\(count)").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 8)
            .fill(dropTargeted ? Theme.elevatedHover : (hover ? Theme.elevated : .clear)))
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .onHover { hover = $0 }
        .onDrop(of: [.text], isTargeted: $dropTargeted) { providers in
            TabRow.loadDraggedID(providers, dropTab)
        }
        .contextMenu {
            Button("New Tab in Folder", action: newTabInside)
            Button("Rename…", action: rename)
            Divider()
            Button("Delete Folder", action: delete)
        }
    }
}

private struct PinnedTile: View {
    let tab: TabInfo
    let active: Bool
    let accent: Color
    var select: () -> Void

    var body: some View {
        Button(action: select) {
            Favicon(tab: tab, size: 18)
                .frame(maxWidth: .infinity).frame(height: 42)
                .background(active ? Theme.activePill : Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .help(tab.title)
    }
}

private struct Favicon: View {
    let tab: TabInfo
    var size: CGFloat

    var body: some View {
        Group {
            if let s = tab.faviconURL, let url = URL(string: s) {
                AsyncImage(url: url) { phase in
                    if let img = phase.image { img.resizable().scaledToFit() } else { placeholder }
                }
            } else { placeholder }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 4))
    }

    private var placeholder: some View {
        Image(systemName: tab.kind == .web ? "globe" : (tab.kind == .file ? "doc.text" : "wrench.and.screwdriver"))
            .font(.system(size: size * 0.78)).foregroundStyle(Theme.textFaint)
    }
}

private struct SpaceIcon: View {
    let space: Space
    let active: Bool
    let status: AmbientStatus
    let accent: Color
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack(alignment: .topTrailing) {
                Text(space.icon ?? String(space.name.prefix(1)).uppercased())
                    .font(.system(size: 13))
                    .frame(width: 28, height: 28)
                    .background(active ? accent.opacity(0.25) : Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
                    .overlay(RoundedRectangle(cornerRadius: 7).stroke(active ? accent : .clear, lineWidth: 1.5))
                if status != .idle {
                    Circle().fill(statusColor).frame(width: 7, height: 7)
                        .overlay(Circle().stroke(Theme.sidebarBottom, lineWidth: 1.5)).offset(x: 2, y: -2)
                }
            }
        }
        .buttonStyle(.plain).help(space.name)
    }

    private var statusColor: Color {
        switch status {
        case .running: return Theme.running
        case .needsYou: return Theme.needsYou
        case .doneUnseen: return Theme.doneUnseen
        case .idle: return .clear
        }
    }
}
