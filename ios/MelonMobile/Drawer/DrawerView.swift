import SwiftUI
import MelonKit

/// The Spaces drawer: the universal hub. One page per Space (swipe between them), a fixed Space selector at the bottom.
struct DrawerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let theme = model.theme(for: model.selectedSpaceId, system: systemScheme)
        ZStack {
            SpaceBackgroundView(theme: theme, overGlass: true)
                .id(model.selectedSpaceId)
                .transition(.opacity)
            TabView(selection: pageSelection) {
                ForEach(model.spaceIds, id: \.self) { id in
                    SpacePage(spaceId: id)
                        .tag(id)
                        .environment(\.colorScheme, model.theme(for: id, system: systemScheme).colorScheme)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            // The pager is a scroll view too: its edge effect would blur each page's own header bar.
            .scrollEdgeEffectHidden(true, for: .all)
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: model.selectedSpaceId)
        .overlay(alignment: .bottom) {
            UndoCloseToast()
                .environment(\.colorScheme, theme.colorScheme)
        }
        .onDisappear { model.dismissUndo() }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            SpaceSelector()
                .environment(\.colorScheme, theme.colorScheme)
        }
        .onChange(of: model.selectedSpaceId) { if model.isDrawerPresented { Haptics.select() } }
    }

    /// The paged view writes its previous page back when its pages change or the drawer goes away (a New Tab in
    /// Private, entering Private): only a swipe while the drawer is up may change the selected Space.
    private var pageSelection: Binding<String> {
        Binding(get: { model.selectedSpaceId },
                set: { id in if model.isDrawerPresented, model.spaceIds.contains(id) { model.selectedSpaceId = id } })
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
                                theme.frame
                            } else {
                                // Each Space's look is a layer on this glass (SpaceBackgroundView); the glass itself
                                // takes the Space's tint, which follows the selected Space as the pages are swiped.
                                Color.clear.glassEffect(.regular.tint(SpaceBackgroundView.glassTint(theme)), in: shape)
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

private struct SpacePage: View {
    let spaceId: String
    @Environment(AppModel.self) private var model
    @State private var collapsed: Set<String>? = nil
    @State private var splitPicker: String?

    var body: some View {
        switch spaceId {
        case AppModel.phoneSpaceId: phonePage
        case AppModel.privateSpaceId: privatePage
        default: listPage
        }
    }

    private var listPage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SpaceHeader(spaceId: spaceId)
                    .padding(.top, 22)
                syncedContent
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .refreshable { await model.directory.refresh() }
    }

    // MARK: This Phone

    /// This Phone: pinned tabs up top, then every other tab as a vertical carousel, newest first. The
    /// header stays put as a bar; the cards scroll under it through the system's soft edge.
    private var phonePage: some View {
        let tabs = model.phone.sortedTabs
        let pinned = tabs.filter(\.pinned)
        let recent = tabs.filter { !$0.pinned }.sorted { $0.lastOpened > $1.lastOpened }
        return VStack(spacing: 0) {
            pageBar(count: recent.count, showsArchive: !model.phone.archive.isEmpty)
            // Favorites live on the New Tab page only, not in the tab switcher.
            TabCarousel(tabs: recent) {
                if !pinned.isEmpty {
                    PinnedChips(tabs: pinned)
                }
            }
        }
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
                    model.selectedSpaceId = spaceId
                    model.isDrawerPresented = false
                    model.goHome()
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
    private var privatePage: some View {
        let recent = model.privateTabs.sorted { $0.lastOpened > $1.lastOpened }
        return VStack(spacing: 0) {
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
        }
    }

    // MARK: Synced

    @ViewBuilder private var syncedContent: some View {
        let s = DrawerSections.build(directory: model.directory, spaceId: spaceId)
        if !s.favorites.isEmpty {
            SyncedFavoritesStrip(tabs: s.favorites)
        }
        if !s.pinned.isEmpty {
            DrawerSection(title: "Pinned") {
                rows(s.pinned, depth: 0)
            }
        }
        DrawerSection(title: "Tabs") {
            rows(s.tabs, depth: 0)
            NewTabRow(spaceId: spaceId)
        }
    }

    private func isCollapsed(_ f: SyncedFolder) -> Bool {
        collapsed.map { $0.contains(f.id) } ?? f.collapsed
    }

    private func toggle(_ f: SyncedFolder) {
        var set = collapsed ?? Set(model.directory.folders(in: spaceId).filter(\.collapsed).map(\.id))
        if set.contains(f.id) { set.remove(f.id) } else { set.insert(f.id) }
        withAnimation(.snappy) { collapsed = set }
    }

    private func rows(_ rows: [DrawerSections.Row], depth: Int) -> AnyView {
        AnyView(ForEach(rows) { row in
            switch row {
            case .tab(let tab):
                SyncedTabRow(tab: tab)
                    .padding(.leading, CGFloat(depth) * 16)
            case .split(let layout, let leaves):
                SplitRow(layout: layout, leaves: leaves, isPresented: Binding(
                    get: { splitPicker == layout.id }, set: { splitPicker = $0 ? layout.id : nil }))
                    .padding(.leading, CGFloat(depth) * 16)
            case .folder(let folder, let children):
                FolderRow(folder: folder, collapsed: isCollapsed(folder), count: children.count) { toggle(folder) }
                    .padding(.leading, CGFloat(depth) * 16)
                if !isCollapsed(folder) {
                    self.rows(children, depth: depth + 1)
                }
            }
        })
    }
}

// MARK: - Header + menu

private struct SpaceHeader: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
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
                            ConnectionStatusLabel(status: status)
                                .layoutPriority(1)
                        }
                    }
                    .font(.caption)
                }
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 8)
            SpaceMenu(spaceId: spaceId)
        }
    }

    private var subtitle: String? {
        guard let space = model.directory.space(id: spaceId) else {
            return spaceId == AppModel.privateSpaceId ? "Not saved or synced" : "On this phone only"
        }
        return model.directory.place(of: space).title
    }

    /// The Space's connection, the desktop's way: a dot (spinner while connecting) and a short label.
    private var status: EnvironmentStatus? { model.directory.space(id: spaceId).map { _ in model.directory.status(for: spaceId) } }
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

    /// How a connected phone reaches the server, as the desktop names its routes (nil when not connected).
    static func route(_ s: EnvironmentStatus) -> String? {
        guard case .connected(let route) = s else { return nil }
        switch route {
        case .direct: return "Local network"
        case .tunnel: return "Tunnel"
        }
    }

    /// The whole status for VoiceOver ("Connected, local network").
    static func accessibility(_ s: EnvironmentStatus) -> String {
        [short(s), route(s)?.lowercased()].compactMap { $0 }.joined(separator: ", ")
    }

    /// The menu's connect action: "Connect" before the first connection, "Reconnect" after.
    static func connectTitle(_ s: EnvironmentStatus) -> String {
        if case .notConnected = s { return "Connect" }
        return "Reconnect"
    }
}

struct SpaceMenu: View {
    let spaceId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Section {
                accountItem
            }
            if let space = model.directory.space(id: spaceId) {
                Section("This Space") {
                    if space.isDetached {
                        // Its owner stopped syncing it and kept the copies: this one no longer updates.
                        Label("No longer synced — kept as a copy", systemImage: "link.badge.plus")
                    }
                    // Where it runs, how this phone is connected to it, who may open it, then the way to (re)connect.
                    let place = model.directory.place(of: space)
                    let status = model.directory.status(for: spaceId)
                    Label(place.title, systemImage: place.isServer ? "server.rack" : "desktopcomputer")
                    Label([EnvironmentStatusText.short(status), EnvironmentStatusText.route(status)].compactMap { $0 }.joined(separator: " · "),
                          systemImage: statusSymbol)
                    if !space.isDetached, space.environment != .none || space.onRemoteServer {
                        // Any device signed in to the account opens this Space's terminals, agents and files directly.
                        // Switching it off here signs out the devices that were let in that way.
                        Toggle(isOn: Binding(get: { space.availableOnAllDevices },
                                             set: { model.directory.setAvailableOnAllDevices(spaceId: spaceId, $0) })) {
                            Label("Available on all my devices", systemImage: "laptopcomputer.and.iphone")
                        }
                    }
                    if space.environment != .none || space.onRemoteServer, status != .notShared {
                        Button(EnvironmentStatusText.connectTitle(status), systemImage: "arrow.clockwise") {
                            Task {
                                await model.directory.reconnectAll()
                                // A Space never connected has no link to re-probe yet: open one.
                                _ = try? await model.directory.session(for: spaceId)
                            }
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
                Button("Settings", systemImage: "gearshape") { model.sheet = .settings }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: 40, height: 40)
                .contentShape(.circle)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("\(model.name(for: spaceId)) options")
    }

    @ViewBuilder private var accountItem: some View {
        switch model.services?.account.state {
        case .signedIn(let email, _):
            Button { model.sheet = .account } label: { Label(email, systemImage: "person.crop.circle.fill") }
        case .awaitingCode(let email):
            Button { model.sheet = .account } label: { Label("Enter the code sent to \(email)", systemImage: "envelope.badge") }
        case .unavailable:
            Label("Melon Cloud unavailable", systemImage: "icloud.slash")
        default:
            Button { model.sheet = .account } label: { Label("Sign in to Melon", systemImage: "person.crop.circle") }
        }
    }

    private var statusSymbol: String {
        switch model.directory.status(for: spaceId) {
        case .connected: "checkmark.circle"
        case .connecting, .requestingAccess, .waitingForServer: "clock"
        case .offline: "moon.zzz"
        case .revoked, .notShared: "xmark.circle"
        case .notConnected: "circle.dashed"
        case .keyChanged: "exclamationmark.shield"
        case .needsPairing: "qrcode.viewfinder"
        }
    }
}

// MARK: - Sections and rows

private struct DrawerSection<Content: View>: View {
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
private struct RowChrome<Leading: View, Trailing: View>: View {
    var title: String
    var subtitle: String? = nil
    var selected: Bool
    @ViewBuilder var leading: Leading
    @ViewBuilder var trailing: Trailing
    /// Grows with Dynamic Type so the row's symbol never spills over its title.
    @ScaledMetric(relativeTo: .body) private var leadingWidth = 22.0

    var body: some View {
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
            RowChrome(title: tab.shownTitle, subtitle: subtitle, selected: isSelected) {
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
        .contextMenu {
            if let url = tab.webURL {
                ShareLink(item: url)
                Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
                Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(.synced(tab.id)) }
            } else {
                Button("Close Tab", systemImage: "xmark", role: .destructive) { closeTool() }
            }
        }
        .accessibilityHint(tab.isPhoneOnly ? "Opened on this phone, not synced" : "")
    }

    /// A tool tab: a synced one closes on every device, like a web tab; one kept on the phone closes here only.
    private func closeTool() {
        let showing = model.route == .tool(tabId: tab.id)
        model.close(.synced(tab.id))
        if showing { model.goHome() }
    }

    private var isSelected: Bool {
        model.route == .web(.synced(tab.id)) || model.route == .tool(tabId: tab.id)
    }

    private var subtitle: String? {
        if let url = tab.webURL, HostLocalURL.isHostLocal(url) { return URLInput.display(url) }
        // Phone-only tool tabs sit with the synced ones: say so, or a phone Terminal reads as a duplicate of the Mac's.
        if tab.isPhoneOnly { return "Opened on this phone" }
        return nil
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
            RowChrome(title: leaves.map(\.shownTitle).joined(separator: " · "), selected: leaves.contains { leaf in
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
        .accessibilityLabel("Split view: \(leaves.map(\.shownTitle).joined(separator: ", "))")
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
                        Text(leaf.shownTitle).lineLimit(1)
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
            model.selectedSpaceId = spaceId
            model.isDrawerPresented = false
            model.goHome()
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
    Button(action: action) {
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

private struct SyncedFavoritesStrip: View {
    var tabs: [SyncedTab]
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
                .accessibilityLabel(tab.shownTitle)
            }
        }
    }
}

// MARK: - Space selector

/// The fixed bottom Space selector: icon + name per Space, the current one tinted with its accent. Tap a Space, or slide
/// a finger sideways anywhere on the row: every 44 pt of travel moves one Space (right: next, left: previous), wherever
/// the slide started (`SpaceScrub`). Each switch ticks (the drawer's selection haptic).
private struct SpaceSelector: View {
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

    /// Sideways travel picks the Space linearly from the one selected when the slide started.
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
                let i = slide.index(forTravel: dx)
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
        .glassEffect(.regular.tint(selected ? theme.accent.opacity(0.55) : nil).interactive(), in: .capsule)
        .glassEffectID(id, in: glass)
        .accessibilityLabel(model.name(for: id))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder private func icon(_ id: String, size: CGFloat) -> some View {
        switch id {
        case AppModel.phoneSpaceId: Image(systemName: "iphone").font(.system(size: size, weight: .semibold)).frame(width: size * 1.4, height: size * 1.4)
        case AppModel.privateSpaceId: Image(systemName: "eye.slash").font(.system(size: size, weight: .semibold)).frame(width: size * 1.4, height: size * 1.4)
        default:
            let s = model.directory.space(id: id)
            SpaceIcon(icon: s?.icon, name: s?.name ?? "", size: size)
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
