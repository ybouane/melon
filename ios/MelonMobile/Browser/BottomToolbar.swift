import SwiftUI
import MelonKit

/// The floating Liquid Glass bar: `[•••] [ address ] [▣ n]` (Spaces and tabs on the right, under the thumb). It goes away
/// while the page scrolls down, on a swipe up on the page, or when dragged down, leaving the mini address bar at the top
/// (`MiniAddressBar`, `ToolbarGestures`); scrolling back up or tapping the mini bar brings it back.
/// Swipe the address horizontally to step through the Space's tabs (back and forward are a swipe on the page: `PageSwipe`).
struct BottomToolbar: View {
    /// SwiftUI mirrors offsets and edges right to left, but not where a finger went.
    @Environment(\.layoutDirection) private var layoutDirection
    private var mirrored: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    var page: WebPage
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass
    @State private var dragX: CGFloat = 0
    @State private var showReaderUnavailable = false
    /// What is on screen: follows `page.chrome`, through `onChange` so the bar slides away and back.
    @State private var shown: ToolbarGestures.ChromeState
    /// The bar following a finger dragging it down (it goes away past a short distance).
    @State private var dragDown: CGFloat = 0
    /// Set while a drag owns the touch, so the button under it doesn't also fire on release.
    @State private var suppressTap = false

    init(page: WebPage) {
        self.page = page
        _shown = State(initialValue: page.chrome)
    }

    private var tint: Color? {
        let ref = page.ref
        if ref.isPrivate { return SpaceTheme.privateBrowsing.controlTint }
        guard model.phone.settings.tintBrowserChrome, ref.isSynced else { return nil }
        return model.activeTheme.controlTint
    }

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            if shown == .full {
                HStack(spacing: 10) {
                    menuButton
                    addressPill
                    tabsButton
                }
                .offset(y: dragDown)
                .simultaneousGesture(pushDown)
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 6)
        .frame(maxWidth: .infinity)
        // Like Safari's toolbar, the bar stops growing at the largest non-accessibility text size so the address stays readable.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .onChange(of: page.chrome) { _, new in
            dragDown = 0
            withAnimation(chromeAnimation) { shown = new }
        }
        .onChange(of: ObjectIdentifier(page)) {
            resetDrags()
            shown = page.chrome
        }
    }

    /// Drag the bar down to put it away (to the mini address bar at the top), as a page that can't scroll would otherwise
    /// keep it over its own buttons.
    private var pushDown: some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { v in
                guard v.translation.height > 0, v.translation.height > abs(v.translation.width) * 1.3 else { return }
                suppressTap = true
                dragDown = ToolbarGestures.rubberBand(v.translation.height, limit: 60)
            }
            .onEnded { v in
                defer { releaseTapSuppression() }
                if dragDown > 0, v.translation.height > 34 || v.predictedEndTranslation.height > 120 {
                    Haptics.tap()
                    page.chrome = .collapsed
                } else {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) { dragDown = 0 }
                }
            }
    }

    private var chromeAnimation: Animation {
        reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.38, dampingFraction: 0.82)
    }

    private func resetDrags() {
        dragX = 0
        dragDown = 0
    }

    /// Lets the drag that just ended swallow the button action its release may trigger, then clears.
    private func releaseTapSuppression() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { suppressTap = false }
    }

    // MARK: Parts

    private var tabCountLabel: String {
        let n = model.tabCount(spaceId: model.spaceId(of: page.ref))
        return LN(n, "Spaces and tabs, {count} tab", "Spaces and tabs, {count} tabs")
    }

    private var tabsButton: some View {
        // One tap: the Spaces drawer. Two: a new tab on This Phone, address field open (tap gestures, not a Button:
        // a Button takes the second tap as another press).
        // Spaces and tabs, without a count (the drawer shows them).
        Image(systemName: "square.on.square")
            .font(.body.weight(.semibold))
            .frame(width: 50, height: 50)
            .contentShape(.circle)
            .onTapGesture(count: 2) { model.quickPhoneTab() }
            .onTapGesture { model.showDrawer() }
            .glassEffect(.regular.tint(tint).interactive(), in: .circle)
            .glassEffectID("tabs", in: glass)
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(tabCountLabel)
            .accessibilityAction { model.showDrawer() }
            .accessibilityAction(named: "New Tab on \(ThisDevice.spaceName)") { model.quickPhoneTab() }
            .background(Button("") { model.showDrawer() }.keyboardShortcut("\\", modifiers: [.command, .shift]).opacity(0).accessibilityHidden(true))
    }

    private var addressPill: some View {
        Button {
            guard !suppressTap else { return }
            model.showSearch(newTab: false)
        } label: {
            HStack(spacing: 6) {
                if page.ref.isPrivate {
                    Image(systemName: "eye.slash").font(.caption.weight(.semibold))
                } else if page.url?.scheme == "https" {
                    Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary)
                }
                Text(page.blockedHostLocalURL != nil ? URLInput.display(page.url) : (page.displayHost.isEmpty ? L("Search or enter address") : page.displayHost))
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.address(page.url, whole: page.blockedHostLocalURL != nil))
                    .foregroundStyle(page.displayHost.isEmpty ? .secondary : .primary)
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 50)
            .contentShape(.capsule)
            .offset(x: dragX * mirrored)
            .opacity(1 - min(0.6, abs(dragX) / 240))
        }
        .buttonStyle(.plain)
        // The page loading fills the address bar from the left, as Safari's address field used to.
        .background(AddressProgress(progress: page.progress, loading: page.isLoading, tint: model.activeTheme.accent))
        .glassEffect(.regular.tint(tint).interactive(), in: .capsule)
        .glassEffectID("address", in: glass)
        .simultaneousGesture(swipe)
        .accessibilityLabel(L("Address, {value}", ["value": page.displayHost.isEmpty ? L("empty") : page.displayHost]))
        .accessibilityHint(L("Double-tap to search or enter an address. Swipe left or right to switch tabs."))
        .accessibilityAction(named: "Next tab") { model.switchTab(by: 1) }
        .accessibilityAction(named: "Previous tab") { model.switchTab(by: -1) }
    }

    /// The tab swipe: a quick horizontal swipe across the address steps through the Space's tabs (`AppModel.switchTab`).
    private var swipe: some Gesture {
        DragGesture(minimumDistance: 18)
            .onChanged { v in
                guard abs(v.translation.width) > abs(v.translation.height) else { return }
                suppressTap = true
                let canGo = model.neighbor(by: v.translation.width < 0 ? 1 : -1) != nil
                dragX = canGo ? v.translation.width : v.translation.width / 4
            }
            .onEnded { v in
                defer { releaseTapSuppression() }
                let dx = v.translation.width
                let switched = abs(dx) > 70 && model.switchTab(by: dx < 0 ? 1 : -1)
                if switched {
                    Haptics.select()
                    dragX = -dx / 2
                }
                withAnimation(.spring(response: 0.32, dampingFraction: 0.85)) { dragX = 0 }
            }
    }

    private var menuButton: some View {
        // The page's options as a sheet (Arc's): zoom, desktop site and site settings need more than a menu holds.
        Button {
            model.sheet = .pageOptions
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: 50, height: 50)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .contextMenu { pageMenu }
        .glassEffect(.regular.tint(tint).interactive(), in: .circle)
        .glassEffectID("menu", in: glass)
        .accessibilityLabel(L("Page options"))
    }

    // MARK: ••• menu

    @ViewBuilder private var pageMenu: some View {
        ControlGroup {
            Button(L("Back"), systemImage: "chevron.backward") { page.goBack() }.disabled(!page.canGoBack)
            Button(L("Forward"), systemImage: "chevron.forward") { page.goForward() }.disabled(!page.canGoForward)
            if page.isLoading {
                Button(L("Stop"), systemImage: "xmark") { page.stop() }
            } else {
                Button(L("Reload"), systemImage: "arrow.clockwise") { page.reload() }
            }
        }
        if let url = page.url, page.blockedHostLocalURL == nil {
            Section {
                ShareLink(item: url, subject: Text(page.title)) { Label(L("Share"), systemImage: "square.and.arrow.up") }
                Button(L("Reader"), systemImage: "doc.plaintext") { model.sheet = .reader }
                Button(L("Find on Page"), systemImage: "doc.text.magnifyingglass") {
                    page.webView.findInteraction?.presentFindNavigator(showingReplace: false)
                }
                if !page.ref.isPrivate {
                    let fav = model.phone.isFavorite(url.absoluteString)
                    Button(fav ? L("Remove from Favorites") : L("Add to Favorites"), systemImage: fav ? "star.slash" : "star") {
                        model.phone.toggleFavorite(url: url.absoluteString, title: page.title)
                        Haptics.success()
                    }
                }
                Button(L("Copy Link"), systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
            }
        }
        Section {
            Button(L("New Tab"), systemImage: "plus") { model.newTabPanel() }
            if !page.ref.isPrivate {
                Button(L("New Private Tab"), systemImage: "eye.slash") { model.enterPrivate() }
            }
            Button(L("Downloads"), systemImage: "arrow.down.circle") { model.downloads.markSeen(); model.sheet = .downloads }
            Button(L("History"), systemImage: "clock") { model.sheet = .history }
        }
        Section {
            Button(L("Close Tab"), systemImage: "xmark", role: .destructive) { model.close(page.ref) }
        }
    }
}

/// The page loading as a fill across the address bar (old Safari), fading out once it's done.
struct AddressProgress: View {
    var progress: Double
    var loading: Bool
    var tint: Color
    /// The radius of the address bar it fills (nil: a capsule).
    var cornerRadius: CGFloat?
    @State private var shown = false

    var body: some View {
        GeometryReader { geo in
            // Strong enough to read at a glance: the fill brightens toward its leading edge, with a solid line along its
            // bottom; the address text stays readable over it.
            ZStack(alignment: .bottom) {
                LinearGradient(colors: [tint.opacity(0.32), tint.opacity(0.62)], startPoint: .leading, endPoint: .trailing)
                tint.frame(height: 2.5)
            }
                .frame(width: geo.size.width * (shown ? max(0.06, progress) : 0))
                .frame(maxHeight: .infinity)
                .opacity(loading ? 1 : 0)
                .animation(.easeOut(duration: 0.3), value: progress)
                .animation(.easeOut(duration: loading ? 0.15 : 0.45), value: loading)
        }
        .clipShape(cornerRadius.map { AnyShape(RoundedRectangle(cornerRadius: $0, style: .continuous)) } ?? AnyShape(Capsule()))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onChange(of: loading, initial: true) { _, on in
            if on { shown = true } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { if !loading { shown = false } } }
        }
    }
}

/// The bar while the page is read: a slim address bar at the top of the page (under the status bar), above the page rather
/// than over it. Tap it for the full bar; scrolling back up brings that back too. It can't be put away.
struct MiniAddressBar: View {
    var page: WebPage
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            page.chrome = .full
        } label: {
            HStack(spacing: 5) {
                if page.ref.isPrivate {
                    Image(systemName: "eye.slash").font(.caption2.weight(.semibold))
                } else if page.url?.scheme == "https" {
                    Image(systemName: "lock.fill").font(.system(size: 9)).foregroundStyle(.secondary)
                }
                Text(page.displayHost.isEmpty ? "Melon" : page.displayHost)
                    .font(.footnote.weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.address(page.url))
            }
            .padding(.horizontal, 14)
            .frame(height: 28)
            .background(AddressProgress(progress: page.progress, loading: page.isLoading, tint: model.activeTheme.accent))
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .frame(maxWidth: .infinity)
        .padding(.top, 2)
        .padding(.bottom, 6)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityLabel(L("Address, {value}", ["value": page.displayHost.isEmpty ? L("empty") : page.displayHost]))
        .accessibilityHint(L("Shows the toolbar"))
    }
}

extension Text.TruncationMode {
    /// A web host is cut from its start, so the end of the domain (who the page is) stays. Anything else, such as a
    /// whole or a `data:` address, is cut from its end.
    static func address(_ url: URL?, whole: Bool = false) -> Self {
        !whole && (url?.scheme == "https" || url?.scheme == "http") && url?.host() != nil ? .head : .tail
    }
}
