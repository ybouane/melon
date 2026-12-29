import SwiftUI
import MelonKit

private struct PadLayoutKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    /// The iPad layout is on (regular-width window): a sidebar and a top toolbar instead of the drawer and bottom bar.
    var padLayout: Bool {
        get { self[PadLayoutKey.self] }
        set { self[PadLayoutKey.self] = newValue }
    }
}

/// The iPad's window, laid out like the Mac's: the Space's own background edge to edge with the sidebar flat on it (the
/// Space's tabs, its icons along the foot), the browser toolbar on the same background, and the page or tool as a rounded
/// card below it. In a window too narrow to share (portrait) the sidebar floats over the page instead.
/// The sidebar toggles from the toolbar, ⌃⌘S, or a swipe in from the left edge; its edge drags to resize it.
struct PadRootView: View {
    /// SwiftUI mirrors offsets and edges right to left, but not where a finger went.
    @Environment(\.layoutDirection) private var layoutDirection
    private var mirrored: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var widthAtDragStart: CGFloat?
    /// The window is narrow (portrait, or a small Stage Manager window): the sidebar overlays the page.
    @State private var floating = false

    private static let gap: CGFloat = 8

    var body: some View {
        let theme = (model.isPrivateSelected ? SpaceTheme.privateBrowsing : model.theme(for: model.selectedSpaceId, system: systemScheme))
            .effective(reduceTransparency: reduceTransparency)
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                SpaceBackgroundView(theme: theme)
                    .id(model.selectedSpaceId)
                    .transition(.opacity)
                    .ignoresSafeArea()
                HStack(spacing: 0) {
                    if model.padSidebarVisible, !floating {
                        PadSidebar(theme: theme)
                            .frame(width: model.padSidebarWidth)
                            .transition(reduceMotion ? .opacity : .move(edge: .leading).combined(with: .opacity))
                        resizeHandle
                    }
                    PadContent(theme: theme, floating: floating)
                        .padding(.leading, model.padSidebarVisible && !floating ? 0 : Self.gap)
                }
                if model.padPeek || (floating && model.padSidebarVisible) {
                    Color.black.opacity(0.28).ignoresSafeArea()
                        .onTapGesture { withAnimation { model.padDismissSidebarOverlay() } }
                        .transition(.opacity)
                        .accessibilityLabel(L("Close sidebar"))
                        .accessibilityAddTraits(.isButton)
                    PadSidebar(theme: theme, floating: true)
                        .frame(width: min(model.padSidebarWidth + 20, geo.size.width - 60))
                        .padding(Self.gap)
                        .transition(reduceMotion ? .opacity : .move(edge: .leading))
                }
                if !model.padSidebarVisible, !model.padPeek { edgeSwipe }
            }
            .onChange(of: geo.size, initial: true) { _, size in
                // Portrait and landscape each remember whether the sidebar is open; a window too narrow to share its
                // width floats the sidebar over the page instead.
                model.padPortrait = size.height > size.width
                floating = size.width < AppModel.padSideBySideWidth
                model.padFloating = floating
            }
            .onChange(of: model.selectedSpaceId) { _, id in model.padShowRecentTab(of: id) }
            .onChange(of: model.route) { _, _ in withAnimation { model.padRouteChanged() } }
            .onChange(of: model.spaceIds, initial: true) { _, ids in
                model.padSelectListedSpace()
            }
        }
        // Bringing the sidebar in (button, shortcut, edge swipe) or working in it puts the keyboard away.
        .onChange(of: model.padSidebarVisible) { _, _ in dismissKeyboard() }
        .onChange(of: model.padPeek) { _, on in if on { dismissKeyboard() } }
        // The keyboard goes over the window rather than squeezing it (pages and tools keep clear of it themselves).
        .ignoresSafeArea(.keyboard, edges: .bottom)
        .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.42, dampingFraction: 0.88), value: model.padSidebarVisible)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: model.selectedSpaceId)
    }

    /// The strip between sidebar and page: drag it to resize it (past the narrowest width it goes away).
    private var resizeHandle: some View {
        Color.clear
            .frame(width: Self.gap + 2)
            .contentShape(.rect)
            .hoverEffect(.highlight)
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { v in
                        let start = widthAtDragStart ?? model.padSidebarWidth
                        widthAtDragStart = start
                        model.padSidebarWidth = AppModel.padSidebarDragWidth(start + v.translation.width * mirrored)
                    }
                    .onEnded { _ in
                        let start = widthAtDragStart ?? AppModel.padSidebarDefaultWidth
                        widthAtDragStart = nil
                        if model.padEndSidebarResize(from: start) {
                            Haptics.tap()
                            withAnimation { model.padSidebarVisible = false }
                        }
                    }
            )
            .onTapGesture(count: 2) { model.padSidebarWidth = AppModel.padSidebarDefaultWidth }
            .accessibilityLabel(L("Resize sidebar"))
            .accessibilityAdjustableAction { direction in
                model.padSidebarWidth = min(AppModel.padSidebarMaxWidth, max(AppModel.padSidebarMinWidth, model.padSidebarWidth + (direction == .increment ? 30 : -30)))
            }
    }

    /// A swipe in from the left edge brings the sidebar back.
    private var edgeSwipe: some View {
        Color.clear
            .frame(width: 24)
            .contentShape(.rect)
            .gesture(
                DragGesture(minimumDistance: 12)
                    .onEnded { v in
                        if v.translation.width * mirrored > 40, abs(v.translation.height) < v.translation.width * mirrored {
                            Haptics.tap()
                            // A popover over the page: pin it from its own button if it should stay.
                            withAnimation { model.padPeek = true }
                        }
                    }
            )
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}

// MARK: - Sidebar

/// The sidebar, flat on the Space's background as the Mac draws it: the toggle at its top, then the Space's favorites,
/// name and tabs (the drawer's page), and the Spaces' icons along the foot. Floating over the page it gets a glass backing.
@MainActor func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

private struct PadSidebar: View {
    var theme: SpaceTheme
    var floating = false
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private let shape = RoundedRectangle(cornerRadius: 28, style: .continuous)

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button { model.showDrawer() } label: {
                    Image(systemName: "sidebar.leading")
                        .font(.body.weight(.regular))
                        .foregroundStyle(.secondary)
                        .frame(width: 40, height: 36)
                        .contentShape(.rect(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel(model.padPeek ? L("Pin sidebar") : L("Hide sidebar"))
                .padding(.trailing, 6)
            }
            .padding(.top, 4)
            DrawerView()
        }
        .environment(\.colorScheme, theme.colorScheme)
        .background {
            if floating {
                if reduceTransparency {
                    SpaceBackgroundView.surface(theme.effective(reduceTransparency: true))
                } else {
                    Color.clear
                        .glassEffect(.regular.tint(SpaceBackgroundView.glassTint(theme)), in: shape)
                        .environment(\.colorScheme, theme.glassScheme)
                }
            }
        }
        .clipShape(floating ? AnyShape(shape) : AnyShape(Rectangle()))
        .shadow(color: .black.opacity(floating ? 0.3 : 0), radius: 24, y: 6)
        .scrollDismissesKeyboard(.immediately)
        // A touch or drag anywhere in the sidebar (a scroll, a row) puts the keyboard away.
        .simultaneousGesture(DragGesture(minimumDistance: 6).onChanged { _ in dismissKeyboard() })
        .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("Sidebar"))
    }
}

// MARK: - Content

/// The toolbar and, under it, the page or tool as a rounded card.
private struct PadContent: View {
    /// SwiftUI mirrors offsets and edges right to left, but not where a finger went.
    @Environment(\.layoutDirection) private var layoutDirection
    private var mirrored: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    var theme: SpaceTheme
    var floating: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

    private let keyboard = KeyboardWatcher.shared
    /// The focused pane's share of the width when split.
    @State private var fraction: CGFloat = 0.5
    @State private var fractionAtDragStart: CGFloat?
    /// The width the two panes share (their card minus the gap), for turning a drag into a share.
    @State private var dividerSpan: CGFloat = 800

    var body: some View {
        VStack(spacing: 0) {
            PadToolbar(page: model.currentPage, theme: theme)
                .environment(\.colorScheme, theme.colorScheme)
            ZStack {
                if model.padSplitOn { splitPanes } else { pane(model.route, focused: true) }
                // With a page in view the address field is a panel over the panes; with none it is that pane's own screen.
                if model.padCommandBar, model.route != nil {
                    AddressEntryView()
                        .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.98)))
                        .zIndex(1)
                }
            }
            .padding([.trailing, .bottom], 8)
        }
        .animation(.easeInOut(duration: 0.2), value: model.route)
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.36, dampingFraction: 0.86), value: model.isAddressEntryActive)
        .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.4, dampingFraction: 0.88), value: model.padSplitOn)
    }

    // MARK: Split

    /// Two cards side by side with a draggable gap between them; the focused one has the Space's accent around it.
    private var splitPanes: some View {
        let left = model.padFocusIsLeft
        // A layout, not widths worked out from a GeometryReader: the panes always fill exactly the room the card has.
        return PadSplitLayout(leftShare: left ? fraction : 1 - fraction, gap: 12) {
            pane(left ? model.route : model.padOther, focused: left)
            divider(usable: dividerSpan)
            pane(left ? model.padOther : model.route, focused: !left)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { dividerSpan = max(1, $0 - 12) }
    }

    private func divider(usable: CGFloat) -> some View {
        Color.clear
            .contentShape(.rect)
            .overlay { Capsule().fill(.secondary.opacity(0.5)).frame(width: 4, height: 40) }
            .hoverEffect(.highlight)
            .gesture(
                DragGesture(minimumDistance: 1, coordinateSpace: .global)
                    .onChanged { v in
                        let start = fractionAtDragStart ?? fraction
                        fractionAtDragStart = start
                        let dx = v.translation.width * mirrored / usable * (model.padFocusIsLeft ? 1 : -1)
                        fraction = min(0.75, max(0.25, start + dx))
                    }
                    .onEnded { _ in fractionAtDragStart = nil }
            )
            .onTapGesture(count: 2) { withAnimation { fraction = 0.5 } }
            .accessibilityLabel(L("Resize panes"))
            .accessibilityAdjustableAction { d in fraction = min(0.75, max(0.25, fraction + (d == .increment ? 0.05 : -0.05))) }
    }

    /// One pane: a page, a tool or Notes on a card. Split, it has a title strip with a close button, and the pane that
    /// isn't focused takes a tap to become it.
    @ViewBuilder private func pane(_ route: Route?, focused: Bool) -> some View {
        let split = model.padSplitOn
        VStack(spacing: 0) {
            if split { paneHeader(route, focused: focused) }
            ZStack {
                Color(uiColor: .systemBackground)
                switch route {
                case .web(let ref)?: BrowserScreen(ref: ref).id(ref).transition(.opacity)
                // A tool's own text fields (an agent's composer, the terminal) stay above the keyboard, which covers the rest.
                // Notes aren't lifted: the editor keeps its height and scrolls its end above the keys.
                case .tool(let tabId)?:
                    ToolScreen(tabId: tabId).id(tabId).transition(.opacity)
                        .padding(.bottom, model.directory.tab(id: tabId)?.toolKind == .notes ? 0 : keyboard.height)
                case .notes(let spaceId)?: NotesScreen(spaceId: spaceId).id(spaceId).transition(.opacity)
                case nil:
                    if focused { AddressEntryView() } else { emptyPane }
                }
                if split, !focused {
                    // A tap (not a scroll or a link) makes this the focused pane.
                    Color.black.opacity(0.001).contentShape(.rect).onTapGesture { model.focusOtherPane() }
                        .accessibilityLabel(L("Focus this pane")).accessibilityAddTraits(.isButton)
                }
            }
        }
        .clipShape(shape)
        .overlay {
            shape.strokeBorder(split && focused ? theme.accent.opacity(0.9) : .primary.opacity(0.08), lineWidth: split && focused ? 1.5 : 0.5)
        }
    }

    private var emptyPane: some View {
        ContentUnavailableView {
            Label(L("Empty pane"), systemImage: "rectangle.dashed")
        } description: {
            Text(L("Tap this pane, then choose a tab in the sidebar or search."))
        }
    }

    private func paneHeader(_ route: Route?, focused: Bool) -> some View {
        HStack(spacing: 8) {
            Text(paneTitle(route)).font(.footnote.weight(.medium)).lineLimit(1)
                .foregroundStyle(focused ? .primary : .secondary)
            Spacer(minLength: 0)
            Button { model.closePadSplit() } label: {
                Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .frame(width: 28, height: 24).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(L("Close split view"))
        }
        .padding(.horizontal, 12)
        .frame(height: 28)
        .background(Color(uiColor: .secondarySystemBackground))
        .contentShape(.rect)
        .contextMenu { paneMenu(route) }
    }

    /// The menu the pane's tab has on its sidebar row.
    @ViewBuilder private func paneMenu(_ route: Route?) -> some View {
        switch route {
        case .web(.synced(let id))?, .tool(let id)?:
            if let tab = model.directory.tab(id: id) { SyncedTabMenu(tab: tab) }
        case .web(.phone(let id))?:
            if let tab = model.phone.tabs.first(where: { $0.id == id }) { PhoneTabMenu(tab: tab) }
        case .web(.privateTab(let id))?:
            if let tab = model.privateTabs.first(where: { $0.id == id }) { PhoneTabMenu(tab: tab) }
        case .notes?, nil: EmptyView()
        }
    }

    private func paneTitle(_ route: Route?) -> String {
        switch route {
        case .web(let ref)?: let t = model.title(for: ref); return t.isEmpty ? (model.page(for: ref).displayHost) : t
        case .tool(let id)?: return model.directory.tab(id: id).map { model.shownTitle($0) } ?? L("Tab")
        case .notes?: return L("Notes")
        case nil: return L("New Tab")
        }
    }
}

/// The browser toolbar, on the window's own background like the Mac's: sidebar (while it is away), back, forward, reload,
/// the address on a quiet plate (tap to search; the load fills it), then share, page options and a new tab.
private struct PadToolbar: View {
    var page: WebPage?
    var theme: SpaceTheme
    @Environment(AppModel.self) private var model
    @State private var showOptions = false

    var body: some View {
        HStack(spacing: 2) {
            if !model.padSidebarVisible {
                button("sidebar.leading", L("Show sidebar")) { model.showDrawer() }
            }
            if let page {
                button("chevron.backward", L("Back"), enabled: page.canGoBack) { page.goBack() }
                button("chevron.forward", L("Forward"), enabled: page.canGoForward) { page.goForward() }
                button(page.isLoading ? "xmark" : "arrow.clockwise", page.isLoading ? L("Stop") : L("Reload")) {
                    page.isLoading ? page.stop() : page.reload()
                }
            }
            // Only a web page has an address; a tool (terminal, agent, editor…) or Notes shows its name, as on the Mac.
            Group {
                if let name = toolName { toolLabel(name) } else { addressPlate }
            }
            .padding(.horizontal, 8)
            if let page, let url = page.url {
                ShareLink(item: url) { glyph("square.and.arrow.up") }
                    .buttonStyle(.plain).hoverEffect(.highlight).accessibilityLabel(L("Share"))
                // A popover under the button, as on the Mac (a sheet on a screen this size is far from the finger).
                button("slider.horizontal.3", L("Page options")) { showOptions = true }
                    .popover(isPresented: $showOptions, arrowEdge: .top) {
                        PageOptionsSheet().environment(model)
                            .frame(minWidth: 380, idealWidth: 400, minHeight: 520, idealHeight: 620)
                    }
            }
            button(model.padSplitOn ? "rectangle.split.2x1.fill" : "rectangle.split.2x1", model.padSplitOn ? L("Close split view") : L("Split view")) {
                model.togglePadSplit()
            }
            button("plus", L("New tab")) { model.newTabPanel() }
        }
        .padding(.horizontal, 8)
        .frame(height: 48)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private var toolName: String? {
        switch model.route {
        case .tool(let id)?: return model.directory.tab(id: id).map { model.shownTitle($0) } ?? L("Tool")
        case .notes?: return L("Notes")
        default: return nil
        }
    }

    private func toolLabel(_ name: String) -> some View {
        Text(name)
            .font(.callout.weight(.medium))
            .lineLimit(1)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 36)
            .accessibilityLabel(name)
    }

    private func glyph(_ name: String) -> some View {
        Image(systemName: name)
            .font(.body.weight(.regular))
            .foregroundStyle(.secondary)
            .frame(width: 40, height: 36)
            .contentShape(.rect(cornerRadius: 10))
    }

    private func button(_ symbol: String, _ label: String, enabled: Bool = true, action: @escaping () -> Void) -> some View {
        Button(action: action) { glyph(symbol).opacity(enabled ? 1 : 0.4) }
            .buttonStyle(.plain)
            .disabled(!enabled)
            .hoverEffect(.highlight)
            .accessibilityLabel(label)
    }

    @ViewBuilder private var addressPlate: some View {
        let host = page.map { $0.blockedHostLocalURL != nil ? URLInput.display($0.url) : $0.displayHost } ?? ""
        Button { model.showSearch(newTab: page == nil) } label: {
            HStack(spacing: 6) {
                if page?.ref.isPrivate == true {
                    Image(systemName: "eye.slash").font(.caption.weight(.semibold))
                } else if page?.url?.scheme == "https" {
                    Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary)
                }
                Text(host.isEmpty ? L("Search or enter address") : host)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.address(page?.url, whole: page?.blockedHostLocalURL != nil))
                    .foregroundStyle(host.isEmpty ? .secondary : .primary)
            }
            .frame(maxWidth: .infinity, minHeight: 36)
            .contentShape(.rect(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .background {
            RoundedRectangle(cornerRadius: 10, style: .continuous).fill(.primary.opacity(0.10))
                .overlay(alignment: .leading) {
                    if let page { AddressProgress(progress: page.progress, loading: page.isLoading, tint: theme.accent, cornerRadius: 10) }
                }
        }
        .hoverEffect(.highlight)
        .accessibilityLabel(L("Address, {value}", ["value": host.isEmpty ? L("empty") : host]))
        .accessibilityHint(L("Double-tap to search or enter an address"))
    }
}

/// Left pane, divider, right pane: the left takes `leftShare` of the width left after the gap, whatever the width is.
private struct PadSplitLayout: Layout {
    var leftShare: CGFloat
    var gap: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: proposal.width ?? 600, height: proposal.height ?? 400)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 3 else { return }
        let usable = max(0, bounds.width - gap)
        let leftW = (usable * leftShare).rounded()
        let rightW = usable - leftW
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY), proposal: ProposedViewSize(width: leftW, height: bounds.height))
        subviews[1].place(at: CGPoint(x: bounds.minX + leftW, y: bounds.minY), proposal: ProposedViewSize(width: gap, height: bounds.height))
        subviews[2].place(at: CGPoint(x: bounds.minX + leftW + gap, y: bounds.minY), proposal: ProposedViewSize(width: rightW, height: bounds.height))
    }
}

/// How far the on-screen keyboard rises into the window, so a tool can lift its own text field clear of it.
@MainActor @Observable
final class KeyboardWatcher {
    private(set) var height: CGFloat = 0
    @ObservationIgnored private var token: NSObjectProtocol?

    static let shared = KeyboardWatcher()

    private init() {
        token = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
            let screen = UIScreen.main.bounds
            // A floating or hardware-keyboard bar doesn't reach the window's bottom edge: nothing to lift for.
            let docked = frame.maxY >= screen.maxY - 1 && frame.width >= screen.width - 1
            let h = docked ? max(0, screen.maxY - frame.minY) : 0
            MainActor.assumeIsolated { withAnimation(.easeOut(duration: 0.25)) { self?.height = h } }
        }
    }
}
