import SwiftUI
import MelonKit

/// The Spaces drawer: the universal hub. One page per Space (swipe between them), a fixed Space selector at the bottom.
struct DrawerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let theme = model.theme(for: model.selectedSpaceId, system: systemScheme).effective(reduceTransparency: reduceTransparency)
        ZStack {
            // The iPad sidebar sits on the window's own Space background (PadRootView).
            if !model.padLayout {
                SpaceBackgroundView(theme: theme, overGlass: true)
                    .id(model.selectedSpaceId)
                    .transition(.opacity)
            }
            if model.padLayout {
                // The sidebar shows one Space at a time; the switcher along its bottom changes it.
                ZStack {
                SpacePage(spaceId: model.selectedSpaceId)
                    .id(model.selectedSpaceId)
                    // The page slides sideways as the Space changes, as on the Mac.
                    .transition(reduceMotion ? .opacity : .asymmetric(
                        insertion: .move(edge: model.padSlideForward ? .trailing : .leading).combined(with: .opacity),
                        removal: .move(edge: model.padSlideForward ? .leading : .trailing).combined(with: .opacity)))
                    // Swipe sideways in the sidebar to move to the next or previous Space (as the phone's pages do).
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 40, coordinateSpace: .local).onEnded { v in
                            let dx = v.translation.width, dy = v.translation.height
                            guard abs(dx) > 70, abs(dx) > abs(dy) * 2 else { return }
                            let ids = model.spaceIds
                            guard let i = ids.firstIndex(of: model.selectedSpaceId) else { return }
                            let next = i + (dx < 0 ? 1 : -1)
                            guard ids.indices.contains(next) else { return }
                            withAnimation(reduceMotion ? nil : .snappy) { model.selectedSpaceId = ids[next] }
                        }
                    )
                }
                .clipped()
            } else {
                TabView(selection: pageSelection) {
                    ForEach(model.spaceIds, id: \.self) { id in
                        SpacePage(spaceId: id)
                            .tag(id)
                            .environment(\.colorScheme, model.theme(for: id, system: systemScheme)
                                .effective(reduceTransparency: reduceTransparency).colorScheme)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                // The pager is a scroll view too: its edge effect would blur each page's own header bar.
                .scrollEdgeEffectHidden(true, for: .all)
            }
        }
        .animation(reduceMotion ? nil : (model.padLayout ? .spring(response: 0.34, dampingFraction: 0.92) : .easeInOut(duration: 0.3)), value: model.selectedSpaceId)
        .overlay(alignment: .bottom) {
            UndoCloseToast()
                .environment(\.colorScheme, theme.colorScheme)
        }
        .onDisappear { model.dismissUndo() }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            SpaceSelector()
                .environment(\.colorScheme, theme.colorScheme)
        }
        .onChange(of: model.selectedSpaceId) { if model.isDrawerPresented || model.padLayout { Haptics.select() } }
        // Fold choices of Spaces that stopped syncing go too, once the list is current.
        .onChange(of: model.directory.spaces.map(\.id), initial: true) { _, ids in
            if case .upToDate = model.directory.syncStatus { model.folds.prune(keepingSpaces: Set(ids)) }
        }
    }

    /// The paged view writes its previous page back when its pages change or the drawer goes away (a New Tab in
    /// Private, entering Private): only a swipe while the drawer is up may change the selected Space.
    private var pageSelection: Binding<String> {
        Binding(get: { model.selectedSpaceId },
                set: { id in if model.isDrawerPresented || model.padLayout, model.spaceIds.contains(id) { model.selectedSpaceId = id } })
    }
}

/// The drawer as a panel over the live page, not a sheet: a full-height sheet hides and dims what it covers, so its
/// glass would only ever see grey. Here the system's Liquid Glass sits directly on the page (This Phone's look); other
/// Space looks paint their own surface on top. Drag the grabber down, or tap above the panel, to put it away.
struct DrawerPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var drag: CGFloat = 0

    private static let radius: CGFloat = 34
    /// Room the glass and its mask reach past the screen's bottom, so a panel pulled up never shows a gap under it.
    private static let overhang: CGFloat = 80
    private var shape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(topLeadingRadius: Self.radius, topTrailingRadius: Self.radius, style: .continuous)
    }

    var body: some View {
        let theme = model.theme(for: model.selectedSpaceId, system: systemScheme)
        GeometryReader { geo in
            // The panel reaches the bottom edge, but its content keeps the home indicator's inset, so the Space
            // selector sits clear of the home gesture.
            let bottomInset = geo.safeAreaInsets.bottom
            ZStack(alignment: .top) {
                // Above the panel: the page stays in sight; a tap there closes the drawer.
                Color.black.opacity(0.08)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture { model.isDrawerPresented = false }
                    .accessibilityHidden(true)
                DrawerView()
                    .safeAreaPadding(.top, Self.grabBand - 20)
                    .safeAreaPadding(.bottom, bottomInset)
                    .overlay(alignment: .top) { grabber }
                    .background {
                        Group {
                            if reduceTransparency {
                                SpaceBackgroundView.surface(theme.effective(reduceTransparency: true))
                            } else {
                                // The glass takes the Space's tint the way the Mac tints its window glass (ink at the
                                // See-through strength, in the background's tone), following the selected Space as the
                                // pages are swiped. A Flat Space covers it with its opaque surface (SpaceBackgroundView).
                                Color.clear.glassEffect(.regular.tint(SpaceBackgroundView.glassTint(theme)), in: shape)
                                    .environment(\.colorScheme, theme.glassScheme)
                            }
                        }
                        .padding(.bottom, -Self.overhang)
                    }
                    .mask { shape.padding(.bottom, -Self.overhang) }
                    .shadow(color: .black.opacity(0.18), radius: 18, y: -2)
                    .padding(.top, 8)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .modifier(RestingOffset(y: drag))
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { model.isDrawerPresented = false }
            }
        }
        // The panel has nothing to type in, so it never makes room for a keyboard: squeezed by one (the inset counted by
        // both the pager and the bar) its list vanished and the Space selector jumped to the top.
        .ignoresSafeArea(.keyboard)
        // Opening the switcher puts the keyboard away once; something under it can still raise it afterwards (an agent's
        // composer that takes focus when its sessions have loaded, a page's script), so it's sent away again.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            DispatchQueue.main.async {
                guard model.isDrawerPresented, model.sheet == nil else { return }
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: model.selectedSpaceId)
    }

    /// The grab region along the panel's top edge: the full width, down to just above the Space's name.
    private static let grabBand: CGFloat = 46

    /// The grabber: a 36×5 capsule 12 pt below the panel's edge, centred in a full-width band tall enough to catch a
    /// thumb anywhere along the top.
    private var grabber: some View {
        Capsule()
            .fill(.tertiary)
            .frame(width: 36, height: 5)
            .padding(.top, 12)
            .frame(maxWidth: .infinity, minHeight: Self.grabBand, alignment: .top)
            .contentShape(Rectangle())
            .gesture(
                // Global coordinates: the panel moves under the finger, so its own space would feed back.
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { v in drag = Self.follow(v.translation.height) }
                    .onEnded { v in
                        if v.predictedEndTranslation.height > 180 || v.translation.height > 140 {
                            // Leaves from where it is (the panel goes away with its state); no snap back first.
                            model.isDrawerPresented = false
                        } else {
                            // No bounce: a springy return would carry the panel above where it rests.
                            withAnimation(.interpolatingSpring(duration: 0.4, bounce: 0,
                                                               initialVelocity: Self.velocity(v))) { drag = 0 }
                        }
                    }
            )
            .accessibilityLabel("Close Spaces")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { model.isDrawerPresented = false }
    }

    /// Down follows the finger 1:1. The panel never rises above where it rests: pulling up holds it there.
    static func follow(_ t: CGFloat) -> CGFloat { max(0, t) }

    /// The release speed as a fraction of the distance left, which is what the spring's initial velocity wants.
    private static func velocity(_ v: DragGesture.Value) -> Double {
        let current = follow(v.translation.height)
        guard current > 0.5 else { return 0 }
        let speed = (v.predictedEndTranslation.height - v.translation.height) * 4  // ≈ pt/s at release
        return Double(min(max(-speed / current, -30), 30))
    }
}

/// The panel's drag offset, clamped on every animation frame (not just at the target), so even a fast flick back up
/// never carries it above where it rests.
private struct RestingOffset: ViewModifier, Animatable {
    var y: CGFloat
    var animatableData: CGFloat {
        get { y }
        set { y = newValue }
    }
    func body(content: Content) -> some View { content.offset(y: max(0, y)) }
}

// MARK: - One Space

struct SpacePage: View {
    let spaceId: String
    @Environment(AppModel.self) private var model
    @State private var splitPicker: String?
    @State private var drag = SidebarDragState()

    var body: some View {
        switch spaceId {
        case AppModel.phoneSpaceId: phonePage
        case AppModel.privateSpaceId: privatePage
        default: listPage
        }
    }

    private var listPage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: model.padLayout ? 10 : 18) {
                if model.padLayout {
                    PadSpaceHeader(spaceId: spaceId)
                } else {
                    SpaceHeader(spaceId: spaceId)
                        .padding(.top, 22)
                }
                syncedContent
            }
            .padding(.horizontal, model.padLayout ? 10 : 16)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .refreshable { Haptics.tap(); await model.directory.refresh() }
        .onChange(of: model.directory.folders(in: spaceId).map(\.id), initial: true) { _, ids in pruneFolds(ids) }
    }

    /// Forgets this phone's fold choices for folders deleted elsewhere, once the Space's list is known to be current
    /// (never from a cache still loading, which would forget them all).
    private func pruneFolds(_ ids: [String]) {
        guard case .upToDate = model.directory.syncStatus, model.directory.space(id: spaceId) != nil else { return }
        model.folds.prune(spaceId: spaceId, keepingFolders: Set(ids))
    }

    // MARK: This Phone

    /// This Phone: pinned tabs up top, then every other tab as a vertical carousel, newest first. The
    /// header stays put as a bar; the cards scroll under it through the system's soft edge.
    private var phonePage: AnyView {
        if model.padLayout { return AnyView(padPhonePage(private: false)) }
        let tabs = model.phone.sortedTabs
        let pinned = tabs.filter(\.pinned)
        let recent = tabs.filter { !$0.pinned }.sorted { $0.lastOpened > $1.lastOpened }
        return AnyView(VStack(spacing: 0) {
            pageBar(count: recent.count, showsArchive: !model.phone.archive.isEmpty)
            // Favorites live on the New Tab page only, not in the tab switcher.
            TabCarousel(tabs: recent) {
                if !pinned.isEmpty {
                    PinnedChips(tabs: pinned)
                }
            }
        }
        .onAppear { model.snapshots.prune(keeping: Set(model.phone.tabs.map(\.id))) })
    }

    /// This Phone and Private on the iPad: the same flat rows as a synced Space, not the phone's card carousel.
    private func padPhonePage(private isPrivate: Bool) -> some View {
        let tabs = isPrivate ? model.privateTabs.sorted { $0.lastOpened > $1.lastOpened } : model.phone.sortedTabs
        let pinned = isPrivate ? [] : tabs.filter(\.pinned)
        let recent = isPrivate ? tabs : tabs.filter { !$0.pinned }.sorted { $0.lastOpened > $1.lastOpened }
        return ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                PadSpaceHeader(spaceId: spaceId)
                if !pinned.isEmpty {
                    DrawerSection(title: "Pinned") { ForEach(pinned) { PhoneTabRow(tab: $0, isPrivate: false) } }
                }
                DrawerSection(title: "Tabs") {
                    NewTabRow(spaceId: spaceId)
                    ForEach(recent) { PhoneTabRow(tab: $0, isPrivate: isPrivate) }
                }
                if isPrivate {
                    Text("Not saved, synced or added to history. Closing Private Browsing clears its cookies and website data.")
                        .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 10)
                    Button(role: .destructive) { model.exitPrivate() } label: { Text("Close Private Browsing").font(.subheadline.weight(.semibold)) }
                        .buttonStyle(.glass).padding(.horizontal, 10)
                } else if !model.phone.archive.isEmpty {
                    Button { model.sheet = .archive } label: { Label("Archive", systemImage: "archivebox").font(.subheadline) }
                        .buttonStyle(.plain).foregroundStyle(.secondary).padding(.horizontal, 10)
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .onAppear { model.snapshots.prune(keeping: Set(model.phone.tabs.map(\.id))) }
    }

    /// The Space's name and menu, then the tab count with Archive and New Tab.
    private func pageBar(count: Int, showsArchive: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            SpaceHeader(spaceId: spaceId)
            HStack(spacing: 10) {
                Text(count == 0 ? "TABS" : "TABS · \(count)")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .tracking(0.6)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if showsArchive {
                    Button { model.sheet = .archive } label: {
                        Label("Archive", systemImage: "archivebox").font(.subheadline)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
                Button {
                    model.isDrawerPresented = false
                    model.newTabPanel(in: spaceId)
                } label: {
                    Label("New Tab", systemImage: "plus")
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 12)
                        .frame(minHeight: 34)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
            }
            .padding(.horizontal, 6)
        }
        .padding(.horizontal, 16)
        .padding(.top, 22)
        .padding(.bottom, 10)
    }

    // MARK: Private

    /// Private: the same carousel, pictures kept in memory only; a note and the way out above the cards.
    private var privatePage: AnyView {
        if model.padLayout { return AnyView(padPhonePage(private: true)) }
        let recent = model.privateTabs.sorted { $0.lastOpened > $1.lastOpened }
        return AnyView(VStack(spacing: 0) {
            pageBar(count: recent.count, showsArchive: false)
            TabCarousel(tabs: recent, isPrivate: true) {
            HStack(alignment: .center, spacing: 12) {
                Text("Not saved, synced or added to history. Closing Private Browsing clears its cookies and website data.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button(role: .destructive) { model.exitPrivate(); model.isDrawerPresented = false } label: {
                    Text("Close All").font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.glass)
                .accessibilityLabel("Close Private Browsing")
            }
            .padding(.horizontal, 6)
            }
        })
    }

    // MARK: Synced

    @ViewBuilder private var syncedContent: some View {
        let s = DrawerSections.build(directory: model.directory, spaceId: spaceId)
        if !s.favorites.isEmpty {
            SyncedFavoritesStrip(tabs: s.favorites, reorder: drag)
        }
        if !s.pinned.isEmpty {
            DrawerSection(title: "Pinned") {
                rows(s.pinned, depth: 0, group: .pinned(folderId: nil))
            }
        }
        DrawerSection(title: "Tabs") {
            rows(s.tabs, depth: 0, group: .today)
            NewTabRow(spaceId: spaceId)
        }
    }

    /// Folded or not as last left on this phone; a folder never toggled here shows as the desktop has it.
    private func isCollapsed(_ f: SyncedFolder) -> Bool { model.folds.isCollapsed(f) }

    private func toggle(_ f: SyncedFolder) {
        withAnimation(.snappy) { model.folds.toggle(f) }
    }

    private func rows(_ rows: [DrawerSections.Row], depth: Int, group: SidebarMove.Group) -> AnyView {
        AnyView(ForEach(rows) { row in
            switch row {
            case .tab(let tab):
                SyncedTabRow(tab: tab)
                    .sidebarReorder(drag, id: row.id, group: group, spaceId: spaceId)
                    .padding(.leading, CGFloat(depth) * 16)
            case .split(let layout, let leaves):
                SplitRow(layout: layout, leaves: leaves, isPresented: Binding(
                    get: { splitPicker == layout.id }, set: { splitPicker = $0 ? layout.id : nil }))
                    .sidebarReorder(drag, id: row.id, group: group, spaceId: spaceId)
                    .padding(.leading, CGFloat(depth) * 16)
            case .folder(let folder, let children):
                // One block with its contents, so a row dropped after a folder lands below all of it.
                VStack(alignment: .leading, spacing: 2) {
                    FolderRow(folder: folder, collapsed: isCollapsed(folder), count: children.count) { toggle(folder) }
                        .padding(.leading, CGFloat(depth) * 16)
                    if !isCollapsed(folder) {
                        self.rows(children, depth: depth + 1, group: .pinned(folderId: folder.id))
                    }
                }
                .sidebarReorder(drag, id: row.id, group: group, spaceId: spaceId, draggable: false)
            }
        })
    }
}

// MARK: - Header + menu

struct SpaceHeader: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            if model.directory.space(id: spaceId) != nil {
                // A synced Space's name opens its settings (where it runs, its connection, who may open it).
                Button { model.sheet = .spaceSettings(spaceId) } label: { titleBlock.contentShape(.rect) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens Space Settings")
            } else {
                titleBlock
            }
            Spacer(minLength: 8)
            SpaceMenu(spaceId: spaceId)
        }
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(model.name(for: spaceId))
                .font(.title2.bold())
                .lineLimit(2)
            if let subtitle {
                HStack(spacing: 6) {
                    Text(subtitle)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .layoutPriority(status == nil ? 1 : 0)
                    if let status {
                        Text("·").foregroundStyle(.tertiary)
                        ConnectionStatusLabel(status: status, link: model.directory.linkRoutes(for: spaceId))
                            .layoutPriority(1)
                    }
                }
                .font(.caption)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String? {
        guard let space = model.directory.space(id: spaceId) else {
            return spaceId == AppModel.privateSpaceId ? "Not saved or synced" : "On this \(ThisDevice.noun) only"
        }
        return model.directory.place(of: space).title
    }

    /// The Space's connection, the desktop's way: a dot (spinner while connecting) and a short label.
    /// None for a Space with no folder: there is no server to be connected to.
    private var status: EnvironmentStatus? {
        model.directory.space(id: spaceId).flatMap { $0.hasNoFolder ? nil : model.directory.status(for: spaceId) }
    }
}

enum EnvironmentStatusText {
    static func short(_ s: EnvironmentStatus) -> String {
        switch s {
        case .notShared: "Not available on this phone"
        case .notConnected: "Not connected"
        case .requestingAccess: "Waiting for access"
        case .waitingForServer: "Waiting for this Space's server"
        case .connecting: "Connecting…"
        case .connected: "Connected"
        case .offline: "Offline"
        case .revoked: "Access removed"
        case .keyChanged: "Identity changed"
        case .needsPairing: "Pair again"
        }
    }

    /// How a connected phone reaches the server, as the desktop names its routes, with the latency when known
    /// ("Local network · 4 ms", "Tailscale", "Tunnel · 85 ms"); nil when not connected.
    static func route(_ s: EnvironmentStatus, link: LinkRoutes? = nil) -> String? {
        guard case .connected(let kind) = s else { return nil }
        guard let link, let active = link.active, active.kind == kind else { return kind == .direct ? "Local network" : "Tunnel" }
        let name = active.kind == .tunnel ? "Tunnel" : RouteText.name(active)
        return [name, link.latencyMs.map(RouteText.ms)].compactMap { $0 }.joined(separator: " · ")
    }

    /// The whole status for VoiceOver ("Connected, local network · 4 ms").
    static func accessibility(_ s: EnvironmentStatus, link: LinkRoutes? = nil) -> String {
        [short(s), route(s, link: link)?.lowercased()].compactMap { $0 }.joined(separator: ", ")
    }

    /// The menu's connect action: "Connect" before the first connection, "Reconnect" after.
    static func connectTitle(_ s: EnvironmentStatus) -> String {
        if case .notConnected = s { return "Connect" }
        return "Reconnect"
    }
}

/// The Space's ⋯ menu: quick actions only. Where the Space runs, its connection and who may open it live in Space
/// Settings; the account, servers and browsing options in Settings.
struct SpaceMenu: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Section {
                Button("New Tab", systemImage: "plus") {
                    model.isDrawerPresented = false
                    model.newTabPanel(in: spaceId)
                }
                if model.spaceHasTools(spaceId) {
                    Button("New Terminal", systemImage: ToolKind.terminal.symbol) { model.openNewTool(.terminal, in: spaceId) }
                    Button("New Agent Session", systemImage: ToolKind.agents.symbol) { model.openNewTool(.agents, in: spaceId) }
                }
                if model.spaceHasNotes(spaceId) {
                    Button("Notes", systemImage: ToolKind.notes.symbol) { model.openNotes(in: spaceId) }
                }
                if let title = connectTitle {
                    Button(title, systemImage: "arrow.clockwise") {
                        Task {
                            await model.directory.reconnectAll()
                            // A Space never connected has no link to re-probe yet: open one.
                            _ = try? await model.directory.session(for: spaceId)
                        }
                    }
                }
            }
            Section {
                if model.isPrivateActive {
                    Button("Close Private Browsing", systemImage: "eye.slash") { model.exitPrivate(); model.isDrawerPresented = false }
                } else {
                    Button("Private Browsing", systemImage: "eye.slash") { model.enterPrivate(); model.isDrawerPresented = false }
                }
            }
            Section {
                Button("History", systemImage: "clock") { model.sheet = .history }
                Button("Favorites", systemImage: "star") { model.sheet = .favorites }
                Button("Downloads", systemImage: "arrow.down.circle") { model.sheet = .downloads }
                Button("Archive", systemImage: "archivebox") { model.sheet = .archive }
            }
            if spaceId == AppModel.phoneSpaceId, model.phone.tabs.contains(where: { !$0.pinned }) {
                Section {
                    Button("Close All Tabs", systemImage: "xmark.square", role: .destructive) {
                        model.phone.closeAllTabs()
                        if case .web(.phone(let id)) = model.route, !model.exists(.phone(id)) { model.goHome() }
                    }
                }
            }
            Section {
                if model.directory.space(id: spaceId) != nil {
                    Button("Space Settings…", systemImage: "slider.horizontal.3") { model.sheet = .spaceSettings(spaceId) }
                }
                signInItem
                Button("Settings…", systemImage: "gearshape") { model.sheet = .settings }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: model.padLayout ? 30 : 40, height: model.padLayout ? 30 : 40)
                .contentShape(.circle)
        }
        .modifier(SpaceMenuStyle(flat: model.padLayout))
        .accessibilityLabel("\(model.name(for: spaceId)) options")
    }

    /// "Connect" / "Reconnect" while the Space's server isn't connected (Space Settings always has it).
    private var connectTitle: String? {
        guard let space = model.directory.space(id: spaceId), space.hasServer else { return nil }
        let status = model.directory.status(for: spaceId)
        switch status {
        case .connected, .connecting, .notShared, .requestingAccess, .waitingForServer: return nil
        default: return EnvironmentStatusText.connectTitle(status)
        }
    }

    /// Only while there's something to do (signed in: the account lives in Settings).
    @ViewBuilder private var signInItem: some View {
        switch model.services?.account.state {
        case .awaitingCode(let email):
            Button { model.sheet = .account } label: { Label("Enter the code sent to \(email)", systemImage: "envelope.badge") }
        case .signedOut:
            Button { model.sheet = .account } label: { Label("Sign In to Melon", systemImage: "person.crop.circle") }
        default:
            EmptyView()
        }
    }
}

// MARK: - Sections and rows

struct DrawerSection<Content: View>: View {
    var title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title.uppercased())
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .tracking(0.6)
                .padding(.horizontal, 10)
                .padding(.bottom, 4)
                .accessibilityAddTraits(.isHeader)
            content
        }
    }
}

/// The common look of a drawer row: glyph, title, the selected row on a soft glass plate.
struct RowChrome<Leading: View, Trailing: View>: View {
    var title: String
    var subtitle: String? = nil
    var selected: Bool
    @ViewBuilder var leading: Leading
    @ViewBuilder var trailing: Trailing
    /// Grows with Dynamic Type so the row's symbol never spills over its title.
    @ScaledMetric(relativeTo: .body) private var leadingWidth = 22.0
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.padLayout { flat } else { glassRow }
    }

    /// The iPad's row, as the Mac's sidebar draws it: compact, flat, the open tab on a soft plate.
    private var flat: some View {
        HStack(spacing: 10) {
            leading.frame(width: 20)
            Text(title).lineLimit(1)
            Spacer(minLength: 4)
            trailing
        }
        .font(.callout)
        .padding(.horizontal, 10)
        .frame(minHeight: 36)
        .contentShape(.rect(cornerRadius: 10))
        .background {
            if selected { RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.primary.opacity(0.14)) }
        }
        .contentShape(.hoverEffect, .rect(cornerRadius: 10))
        .hoverEffect(.highlight)
    }

    private var glassRow: some View {
        HStack(spacing: 12) {
            leading.frame(width: leadingWidth)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).lineLimit(1)
                if let subtitle {
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            trailing
        }
        .font(.body)
        .padding(.horizontal, 10)
        .frame(minHeight: 44)
        .contentShape(.rect)
        .background {
            if selected {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(.white.opacity(0.001))
                    .glassEffect(.regular, in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
    }
}

private struct SyncedTabRow: View {
    var tab: SyncedTab
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.open(synced: tab)
        } label: {
            RowChrome(title: model.shownTitle(tab), subtitle: subtitle, selected: isSelected) {
                TabGlyph(tab: tab)
            } trailing: {
                if tab.toolKind == nil { closeButton { model.close(.synced(tab.id)) } }
                else if tab.isPhoneOnly || tab.toolKind?.hasMobileView != false { closeButton { closeTool() } }
                else {
                    Image(systemName: "desktopcomputer").font(.caption).foregroundStyle(.tertiary)
                }
            }
        }
        .buttonStyle(.plain)
        .sidebarDragSource()
        .contextMenu { SyncedTabMenu(tab: tab) }
        .accessibilityHint(tab.isPhoneOnly ? "Opened on this \(ThisDevice.noun), not synced" : "")
    }

    private func closeTool() {
        closeSyncedTool(tab, in: model)
    }

    private var isSelected: Bool {
        model.route == .web(.synced(tab.id)) || model.route == .tool(tabId: tab.id)
    }

    private var subtitle: String? {
        if let url = tab.webURL, HostLocalURL.isHostLocal(url) { return URLInput.display(url) }
        // Phone-only tool tabs sit with the synced ones: say so, or a phone Terminal reads as a duplicate of the Mac's.
        if tab.isPhoneOnly { return "Opened on this \(ThisDevice.noun)" }
        return nil
    }
}

/// A tool tab: a synced one closes on every device, like a web tab; one kept on the phone closes here only.
@MainActor private func closeSyncedTool(_ tab: SyncedTab, in model: AppModel) {
    let showing = model.route == .tool(tabId: tab.id)
    model.close(.synced(tab.id))
    if showing { model.goHome() }
}

/// A synced tab's long-press menu: on its sidebar row, and on the title strip of the iPad pane showing it.
struct SyncedTabMenu: View {
    var tab: SyncedTab
    @Environment(AppModel.self) private var model

    var body: some View {
        if let url = tab.webURL {
            ShareLink(item: url)
            Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
            PlacementMenu(tab: tab)
            EverywhereToggle(tab: tab)
            Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(.synced(tab.id)) }
        } else {
            Button("Close Tab", systemImage: "xmark", role: .destructive) { closeSyncedTool(tab, in: model) }
        }
    }
}

/// A split group: ONE row with a split glyph; tapping offers its views.
private struct SplitRow: View {
    var layout: SplitLayout
    var leaves: [SyncedTab]
    @Binding var isPresented: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { isPresented = true } label: {
            RowChrome(title: leaves.map(model.shownTitle).joined(separator: " · "), selected: leaves.contains { leaf in
                model.route == .web(.synced(leaf.id)) || model.route == .tool(tabId: leaf.id)
            }) {
                Image(systemName: layoutIsVertical ? "rectangle.split.1x2" : "rectangle.split.2x1")
                    .font(.system(size: 15, weight: .medium))
            } trailing: {
                HStack(spacing: -4) {
                    ForEach(leaves.prefix(3)) { TabGlyph(tab: $0, size: 14) }
                }
                .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.plain)
        .sidebarDragSource()
        .accessibilityLabel("Split view: \(leaves.map(model.shownTitle).joined(separator: ", "))")
        .accessibilityHint("Choose which view to open")
        .popover(isPresented: $isPresented, attachmentAnchor: .rect(.bounds), arrowEdge: .top) {
            SplitPicker(leaves: leaves) { leaf in
                isPresented = false
                model.open(synced: leaf)
            }
            .presentationCompactAdaptation(.popover)
        }
    }

    private var layoutIsVertical: Bool {
        if case .split(let vertical, _, _) = layout.tree { vertical } else { false }
    }
}

/// "Select a view": each leaf of the split, in the layout's reading order. Opening one shows it alone, full screen;
/// the desktop's layout is never changed.
struct SplitPicker: View {
    @Environment(AppModel.self) private var model
    var leaves: [SyncedTab]
    var pick: (SyncedTab) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Select a view")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
                .padding(.top, 14)
                .padding(.bottom, 6)
            ForEach(leaves) { leaf in
                Button { pick(leaf) } label: {
                    HStack(spacing: 12) {
                        TabGlyph(tab: leaf, size: 20)
                        Text(model.shownTitle(leaf)).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: 46)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.bottom, 8)
        .frame(minWidth: 240, maxWidth: 320)
    }
}

private struct FolderRow: View {
    var folder: SyncedFolder
    var collapsed: Bool
    var count: Int
    var toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            RowChrome(title: folder.name, selected: false) {
                Image(systemName: collapsed ? "folder" : "folder.fill")
                    .foregroundStyle(.secondary)
            } trailing: {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .rotationEffect(.degrees(collapsed ? 0 : 90))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Folder \(folder.name), \(count == 1 ? "1 item" : "\(count) items")")
        .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
    }
}

private struct NewTabRow: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.isDrawerPresented = false
            model.newTabPanel(in: spaceId)
        } label: {
            RowChrome(title: "New Tab", selected: false) {
                Image(systemName: "plus").font(.body.weight(.medium))
            } trailing: { EmptyView() }
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
    }
}

@MainActor
private func closeButton(_ action: @escaping () -> Void) -> some View {
    Button { Haptics.tap(); action() } label: {
        Image(systemName: "xmark")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(width: 30, height: 30)
            .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Close tab")
}

// MARK: - Pinned chips and synced favorites

/// Pinned phone tabs as one row of glass chips above the carousel.
private struct PinnedChips: View {
    var tabs: [LocalTab]
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(tabs) { tab in
                    let ref = TabRef.phone(tab.id)
                    let title = model.title(for: ref)
                    Button {
                        model.open(ref)
                        model.isDrawerPresented = false
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "pin.fill").font(.caption2).foregroundStyle(.secondary)
                            Favicon(url: URL(string: tab.url), size: 18)
                            Text(title.isEmpty ? URLInput.display(URL(string: tab.url)) : title)
                                .font(.subheadline)
                                .lineLimit(1)
                                .frame(maxWidth: 160, alignment: .leading)
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 40)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.tint(model.currentRef == ref ? model.theme(for: AppModel.phoneSpaceId).accent.opacity(0.4) : nil).interactive(),
                                 in: .capsule)
                    .contextMenu { PhoneTabMenu(tab: tab) }
                }
            }
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }
}

struct SyncedFavoritesStrip: View {
    var tabs: [SyncedTab]
    var reorder: SidebarDragState? = nil
    @Environment(AppModel.self) private var model

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4), spacing: 10) {
            ForEach(tabs) { tab in
                Button { model.open(synced: tab) } label: {
                    TabGlyph(tab: tab, size: 24)
                        .frame(maxWidth: .infinity, minHeight: 54)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 16, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(model.shownTitle(tab))
                .sidebarDragSource()
                .contextMenu { EverywhereToggle(tab: tab) }
                .sidebarReorder(tab.foreign == true ? nil : reorder, id: "tab-\(tab.id)", group: .favorites, spaceId: tab.spaceId, horizontal: true)
            }
        }
    }
}

/// Pin / Favorite / Unpin for a synced web tab (long-press menu).
private struct PlacementMenu: View {
    var tab: SyncedTab
    @Environment(AppModel.self) private var model

    var body: some View {
        if tab.pinned || tab.listPinned || tab.folderId != nil {
            Button("Unpin", systemImage: "pin.slash") { Haptics.tap(); model.directory.setPlacement(id: tab.id, .today) }
        }
        if !tab.listPinned || tab.pinned {
            Button("Pin", systemImage: "pin") { Haptics.tap(); model.directory.setPlacement(id: tab.id, .pinned) }
        }
        if !(tab.pinned && !tab.listPinned) {
            Button("Add to Favorites", systemImage: "star") { Haptics.tap(); model.directory.setPlacement(id: tab.id, .favorite) }
        }
    }
}

/// "Show in All Spaces": a web tab as a Favorite of every Space, and back.
private struct EverywhereToggle: View {
    var tab: SyncedTab
    @Environment(AppModel.self) private var model

    var body: some View {
        Button(tab.isEverywhere ? "Show in This Space Only" : "Add to Favorites in All Spaces",
               systemImage: tab.isEverywhere ? "star.slash" : "star") {
            model.directory.setEverywhere(id: tab.id, !tab.isEverywhere)
        }
    }
}

// MARK: - Space selector

/// The fixed bottom Space selector: icon + name per Space, the current one tinted with its accent. Tap a Space, or slide
/// a finger sideways anywhere on the row: every 44 pt of travel moves one Space (right: next, left: previous), wherever
/// the slide started (`SpaceScrub`). Each switch ticks (the drawer's selection haptic).
struct SpaceSelector: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass
    /// The slide in progress (nil before it moved far enough sideways, or for a drag that went up or down instead).
    @State private var slide: SpaceScrub?
    /// This drag went up or down first: it never becomes a slide.
    @State private var notASlide = false
    /// When the last slide ended: the lift that ends a slide over another chip isn't a tap on it.
    @State private var slideEndedAt = Date.distantPast

    var body: some View {
        if model.padLayout { padRow } else { phoneRow }
    }

    /// The iPad's switcher, as the Mac's sidebar foot: just the Spaces' icons in a row, the open one on a plate.
    @State private var moreBefore = false
    @State private var moreAfter = false

    private var padRow: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 4) {
                    ForEach(model.spaceIds, id: \.self) { id in
                        Button {
                            withAnimation(reduceMotion ? nil : .snappy) { model.selectedSpaceId = id }
                        } label: {
                            icon(id, size: 17)
                                .frame(width: 40, height: 36)
                                .background {
                                    if id == model.selectedSpaceId { RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.primary.opacity(0.16)) }
                                }
                                .contentShape(.rect(cornerRadius: 10))
                                // The pointer's highlight hugs the 40×36 plate, not the icon with its status dot hanging off a corner.
                                .contentShape(.hoverEffect, .rect(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                        .hoverEffect(.highlight)
                        .id(id)
                        .accessibilityLabel(model.name(for: id))
                        .accessibilityAddTraits(id == model.selectedSpaceId ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 10)
                .background(WheelScrollsSideways())
            }
            // Ten or more Spaces scroll along the foot (they never widen the sidebar), fading out at the edge that has more.
            .scrollIndicators(.hidden)
            .frame(maxWidth: .infinity)
            .onScrollGeometryChange(for: [Bool].self) { g in
                [g.contentOffset.x > 1, g.contentOffset.x + g.containerSize.width < g.contentSize.width - 1]
            } action: { _, edges in moreBefore = edges[0]; moreAfter = edges[1] }
            .mask {
                HStack(spacing: 0) {
                    LinearGradient(colors: [moreBefore ? .clear : .black, .black], startPoint: .leading, endPoint: .trailing).frame(width: 24)
                    Color.black
                    LinearGradient(colors: [.black, moreAfter ? .clear : .black], startPoint: .leading, endPoint: .trailing).frame(width: 24)
                }
            }
            .onChange(of: model.selectedSpaceId) { _, id in withAnimation { proxy.scrollTo(id, anchor: .center) } }
            .onAppear { proxy.scrollTo(model.selectedSpaceId, anchor: .center) }
        }
        .padding(.vertical, 6)
    }

    private var phoneRow: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 6) {
                        ForEach(model.spaceIds, id: \.self) { id in
                            item(id).id(id)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                    .simultaneousGesture(scrub)
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            // A sideways drag is always a slide between Spaces, never a scroll of the row: the row follows the selection.
            .scrollDisabled(true)
            .onChange(of: model.selectedSpaceId) { _, id in
                withAnimation(reduceMotion ? nil : .snappy) { proxy.scrollTo(id, anchor: .center) }
            }
            .onAppear { proxy.scrollTo(model.selectedSpaceId, anchor: .center) }
        }
        .padding(.bottom, 4)
        // Fixed-height glass chips: past this size the names clip instead of growing.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    /// Sideways travel picks the Space linearly from the one selected when the slide started (swipe left = next).
    private var scrub: some Gesture {
        DragGesture(minimumDistance: 6, coordinateSpace: .local)
            .onChanged { v in
                let dx = v.translation.width, dy = v.translation.height
                if slide == nil {
                    guard !notASlide else { return }
                    if SpaceScrub.begins(dx: dx, dy: dy) {
                        slide = SpaceScrub(start: model.spaceIds.firstIndex(of: model.selectedSpaceId) ?? 0, count: model.spaceIds.count)
                    } else {
                        if abs(dy) >= SpaceScrub.startDistance { notASlide = true }
                        return
                    }
                }
                guard let slide else { return }
                let ids = model.spaceIds
                // Like paging: swiping left (content moves left) brings in the next Space on the right.
                let i = slide.index(forTravel: -dx)
                guard ids.indices.contains(i), ids[i] != model.selectedSpaceId else { return }
                withAnimation(reduceMotion ? nil : .spring(duration: 0.32, bounce: 0.18)) { model.selectedSpaceId = ids[i] }
            }
            .onEnded { _ in
                if slide != nil { slideEndedAt = .now }
                slide = nil
                notASlide = false
            }
    }

    private func item(_ id: String) -> some View {
        let selected = id == model.selectedSpaceId
        let theme = model.theme(for: id)
        return Button {
            guard slide == nil, Date.now.timeIntervalSince(slideEndedAt) > 0.3 else { return }
            withAnimation(reduceMotion ? nil : .snappy) { model.selectedSpaceId = id }
        } label: {
            HStack(spacing: 6) {
                icon(id, size: 17)
                if selected {
                    Text(model.name(for: id))
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            .padding(.horizontal, selected ? 14 : 10)
            .frame(height: 44)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        // The current Space's plate is the Mac's switcher plate: its ink over the Space's own surface.
        .glassEffect(.regular.tint(selected ? theme.pill : nil).interactive(), in: .capsule)
        .glassEffectID(id, in: glass)
        .accessibilityLabel([model.name(for: id), model.agentActivity.badge(for: id).label.map { "agents: \($0)" }].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder private func icon(_ id: String, size: CGFloat) -> some View {
        switch id {
        case AppModel.phoneSpaceId: Image(systemName: ThisDevice.symbol).font(.system(size: size, weight: .semibold)).frame(width: size * 1.4, height: size * 1.4)
        case AppModel.privateSpaceId: Image(systemName: "eye.slash").font(.system(size: size, weight: .semibold)).frame(width: size * 1.4, height: size * 1.4)
        default:
            let s = model.directory.space(id: id)
            SpaceIcon(icon: s?.icon, image: s?.iconImage, name: s?.name ?? "", size: size)
                // The Space's agents, rolled up as on the Mac's switcher: needs you, then working, then has updates.
                .overlay(alignment: .topTrailing) {
                    AgentStatusDot(badge: model.agentActivity.badge(for: id), size: 11).offset(x: 3, y: -3)
                }
        }
    }
}

/// A mouse wheel turning (or a pointer scroll going) up or down over a sideways row scrolls the row: UIKit only scrolls
/// it for sideways input. Goes inside the ScrollView's content, and listens to scroll events only, never touches.
private struct WheelScrollsSideways: UIViewRepresentable {
    func makeUIView(context: Context) -> Probe { Probe() }
    func updateUIView(_ view: Probe, context: Context) {}

    final class Probe: UIView, UIGestureRecognizerDelegate {
        private weak var scrollView: UIScrollView?
        private var pan: UIPanGestureRecognizer?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
        }
        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let pan { pan.view?.removeGestureRecognizer(pan) }
            pan = nil
            guard window != nil else { return }
            var v = superview
            while let s = v, !(s is UIScrollView) { v = s.superview }
            guard let sv = v as? UIScrollView else { return }
            let p = UIPanGestureRecognizer(target: self, action: #selector(scrolled(_:)))
            p.allowedScrollTypesMask = .all
            p.allowedTouchTypes = []
            p.delegate = self
            sv.addGestureRecognizer(p)
            scrollView = sv
            pan = p
        }

        override func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard g === pan else { return super.gestureRecognizerShouldBegin(g) }
            guard let p = pan, let sv = scrollView, sv.contentSize.width > sv.bounds.width + 1 else { return false }
            let v = p.velocity(in: sv), t = p.translation(in: sv)
            return v == .zero ? abs(t.y) > abs(t.x) : abs(v.y) > abs(v.x)
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        @objc private func scrolled(_ p: UIPanGestureRecognizer) {
            guard let sv = scrollView, p.state == .began || p.state == .changed || p.state == .ended else { return }
            let dy = p.translation(in: sv).y
            p.setTranslation(.zero, in: sv)
            let min = -sv.adjustedContentInset.left
            let max = Swift.max(min, sv.contentSize.width + sv.adjustedContentInset.right - sv.bounds.width)
            sv.contentOffset.x = Swift.min(Swift.max(sv.contentOffset.x - dy, min), max)
        }
    }
}

#Preview("Drawer") {
    let model = AppModel(services: nil, directory: DemoSpaceDirectory(), phone: PhoneStore(empty: true), isDemo: true)
    model.selectedSpaceId = "melon"
    model.isDrawerPresented = true
    return ZStack { Color.orange.ignoresSafeArea(); DrawerPanel() }
        .environment(model)
}

// MARK: - Undo

/// "Tab closed · Undo" above the Space selector for a few seconds after a carousel card is closed. Swipe it down to
/// let it go.
private struct UndoCloseToast: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: ClosedTab?
    @State private var dragY: CGFloat = 0

    var body: some View {
        ZStack {
            if let c = shown {
                toast(c)
                    .transition(reduceMotion ? .opacity : .asymmetric(
                        insertion: .offset(y: 28).combined(with: .scale(scale: 0.82, anchor: .bottom)).combined(with: .opacity),
                        removal: .offset(y: 18).combined(with: .scale(scale: 0.92, anchor: .bottom)).combined(with: .opacity)))
                    .task(id: c.id) {
                        try? await Task.sleep(for: .seconds(5))
                        model.dismissUndo(c.id)
                    }
            }
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 12)
        .onChange(of: model.recentlyClosed?.id, initial: true) {
            dragY = 0
            withAnimation(.spring(duration: 0.45, bounce: 0.28)) { shown = model.recentlyClosed }
        }
    }

    private func toast(_ c: ClosedTab) -> some View {
        let url = URL(string: c.tab.url)
        let title = c.tab.title.isEmpty ? (url.map { URLInput.display($0) } ?? c.tab.url) : c.tab.title
        return HStack(spacing: 12) {
            Favicon(url: url, size: 16, allowsNetwork: !c.isPrivate)
                .frame(width: 28, height: 28)
                .background(Color(uiColor: .tertiarySystemFill), in: .rect(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text("Tab Closed").font(.subheadline.weight(.semibold))
                Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Button {
                Haptics.success()
                withAnimation(.spring(duration: 0.55, bounce: 0.2)) { model.undoClose() }
            } label: {
                Label("Undo", systemImage: "arrow.uturn.backward")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 14)
                    .frame(minHeight: 36)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.tint(model.theme(for: c.isPrivate ? AppModel.privateSpaceId : AppModel.phoneSpaceId).accent.opacity(0.35)).interactive(),
                         in: .capsule)
            .accessibilityLabel("Undo Close Tab")
            .accessibilityIdentifier("undo-close")
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
        .padding(.vertical, 6)
        .frame(maxWidth: 420)
        .glassEffect(.regular, in: .capsule)
        .shadow(color: .black.opacity(0.12), radius: 18, y: 8)
        .offset(y: max(dragY, dragY / 6))
        .gesture(DragGesture(minimumDistance: 6)
            .onChanged { dragY = $0.translation.height }
            .onEnded { v in
                if v.translation.height > 40 || v.predictedEndTranslation.height > 120 { model.dismissUndo(c.id) }
                else { withAnimation(.spring(duration: 0.35, bounce: 0.3)) { dragY = 0 } }
            })
        .accessibilityElement(children: .contain)
    }
}

// MARK: - iPad sidebar parts

/// The ••• of a Space's header: a glass circle on the phone, a bare symbol in the iPad's flat sidebar.
private struct SpaceMenuStyle: ViewModifier {
    var flat: Bool
    func body(content: Content) -> some View {
        if flat { content.buttonStyle(.plain).foregroundStyle(.secondary).hoverEffect(.highlight) }
        else { content.buttonStyle(.glass).buttonBorderShape(.circle) }
    }
}

/// The Space's name over its tabs in the iPad sidebar, the way the Mac's sidebar heads a Space: icon, name, menu.
struct PadSpaceHeader: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            Button {
                if model.directory.space(id: spaceId) != nil { model.sheet = .spaceSettings(spaceId) }
            } label: {
                HStack(spacing: 8) {
                    switch spaceId {
                    case AppModel.phoneSpaceId: Image(systemName: ThisDevice.symbol).frame(width: 22)
                    case AppModel.privateSpaceId: Image(systemName: "eye.slash").frame(width: 22)
                    default:
                        let s = model.directory.space(id: spaceId)
                        SpaceIcon(icon: s?.icon, image: s?.iconImage, name: s?.name ?? "", size: 16)
                    }
                    Text(model.name(for: spaceId)).font(.callout.weight(.semibold)).lineLimit(1)
                    if let status = model.directory.space(id: spaceId).flatMap({ $0.hasNoFolder ? nil : model.directory.status(for: spaceId) }) {
                        ConnectionDot(status: status)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            Spacer(minLength: 4)
            SpaceMenu(spaceId: spaceId)
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 36)
    }
}

/// A This Phone or Private tab as a flat sidebar row.
private struct PhoneTabRow: View {
    var tab: LocalTab
    var isPrivate: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        let ref: TabRef = isPrivate ? .privateTab(tab.id) : .phone(tab.id)
        let title = model.title(for: ref)
        Button { model.open(ref) } label: {
            RowChrome(title: title.isEmpty ? URLInput.display(URL(string: tab.url)) : title, selected: model.currentRef == ref) {
                Favicon(url: URL(string: tab.url), size: 18, allowsNetwork: !isPrivate)
            } trailing: {
                closeButton { model.close(ref) }
            }
        }
        .buttonStyle(.plain)
        .contextMenu { PhoneTabMenu(tab: tab) }
    }
}
