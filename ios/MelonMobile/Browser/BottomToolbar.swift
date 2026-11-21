import SwiftUI
import MelonKit

/// The floating Liquid Glass bar: `[•••] [ address ] [▣ n]` (Spaces and tabs on the right, under the thumb). Shrinks to a small URL pill while the page scrolls down;
/// tap the pill to bring it back, or swipe it sideways to put it away until the page is scrolled back up (`ToolbarGestures`).
/// Swipe the address horizontally to step through the Space's tabs; press and hold it, then slide, to go back or forward.
struct BottomToolbar: View {
    var page: WebPage
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass
    @State private var dragX: CGFloat = 0
    @State private var showReaderUnavailable = false
    /// What is on screen: follows `page.chrome`, but through `onChange` so a bar coming back from hidden can rise in.
    @State private var shown: ToolbarGestures.ChromeState
    @State private var risingFromHidden = false
    /// Tab swipe for the current touch: nil until it first moves, then whether it may switch tabs (not after a history hold).
    @State private var tabSwipeAllowed: Bool?
    // History scrub (hold, then slide the address).
    @State private var historyActive = false
    @State private var historyX: CGFloat = 0
    @State private var historyArmed = false
    // Discard fling (swipe the minimized pill away).
    @State private var discardX: CGFloat = 0
    @State private var discardOpacity: Double = 1
    @State private var barWidth: CGFloat = 400
    /// Set while a drag owns the touch, so the button under it doesn't also fire on release.
    @State private var suppressTap = false

    init(page: WebPage) {
        self.page = page
        _shown = State(initialValue: page.chrome)
    }

    private typealias History = ToolbarGestures.History
    private typealias Discard = ToolbarGestures.Discard

    private var tint: Color? {
        let ref = page.ref
        if ref.isPrivate { return SpaceTheme.privateBrowsing.accent.opacity(0.65) }
        guard model.phone.settings.tintBrowserChrome, ref.isSynced else { return nil }
        return model.activeTheme.controlTint
    }

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            switch shown {
            case .full:
                HStack(spacing: 10) {
                    menuButton
                    addressPill
                    tabsButton
                }
                .transition(risingFromHidden ? (reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity)) : .identity)
            case .collapsed:
                collapsedPill
            case .hidden:
                EmptyView()
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, shown == .full ? 6 : 0)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { barWidth = $0 }
        .overlay(alignment: .bottom) {
            if shown == .hidden { revealStrip }
        }
        // Like Safari's toolbar, the bar stops growing at the largest non-accessibility text size so the address stays readable.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .onChange(of: page.chrome) { old, new in
            risingFromHidden = old == .hidden
            if new != .hidden, discardX != 0 || discardOpacity != 1 {
                discardX = 0
                discardOpacity = 1
            }
            withAnimation(chromeAnimation) { shown = new }
        }
        .onChange(of: ObjectIdentifier(page)) {
            resetDrags()
            shown = page.chrome
        }
    }

    private var chromeAnimation: Animation {
        reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.38, dampingFraction: 0.82)
    }

    private func resetDrags() {
        historyActive = false
        historyX = 0
        historyArmed = false
        discardX = 0
        discardOpacity = 1
        tabSwipeAllowed = nil
    }

    /// Lets the drag that just ended swallow the button action its release may trigger, then clears.
    private func releaseTapSuppression() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { suppressTap = false }
    }

    // MARK: Parts

    private var tabCountLabel: String {
        let n = model.tabCount(spaceId: model.spaceId(of: page.ref))
        return "Spaces and tabs, \(n) \(n == 1 ? "tab" : "tabs")"
    }

    private var tabsButton: some View {
        Button {
            model.showDrawer()
        } label: {
            let n = model.tabCount(spaceId: model.spaceId(of: page.ref))
            Text(n > 99 ? "∞" : "\(n)")
                .font(.system(.footnote, design: .rounded).weight(.bold))
                .monospacedDigit()
                .frame(width: 22, height: 22)
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(.primary, lineWidth: 1.6))
                .frame(width: 50, height: 50)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .circle)
        .glassEffectID("tabs", in: glass)
        .accessibilityLabel(tabCountLabel)
        .keyboardShortcut("\\", modifiers: [.command, .shift])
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
                Text(page.blockedHostLocalURL != nil ? URLInput.display(page.url) : (page.displayHost.isEmpty ? "Search or enter address" : page.displayHost))
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                    .foregroundStyle(page.displayHost.isEmpty ? .secondary : .primary)
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 50)
            .contentShape(.capsule)
            .offset(x: dragX)
            .opacity(1 - min(0.6, abs(dragX) / 240))
            .opacity(historyActive ? 0.55 : 1)
            .overlay { historyArrow }
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .capsule)
        .glassEffectID("address", in: glass)
        .offset(x: historyX)
        .simultaneousGesture(swipe)
        .simultaneousGesture(historyScrub)
        .accessibilityLabel("Address, \(page.displayHost.isEmpty ? "empty" : page.displayHost)")
        .accessibilityHint("Double-tap to search or enter an address. Swipe left or right to switch tabs.")
        .accessibilityAction(named: "Next tab") { model.switchTab(by: 1) }
        .accessibilityAction(named: "Previous tab") { model.switchTab(by: -1) }
    }

    /// The tab swipe: a quick horizontal swipe across the address (unchanged; a touch that first held still belongs to
    /// the history scrub instead).
    private var swipe: some Gesture {
        DragGesture(minimumDistance: 18)
            .onChanged { v in
                if tabSwipeAllowed == nil { tabSwipeAllowed = !historyActive }
                guard tabSwipeAllowed == true, abs(v.translation.width) > abs(v.translation.height) else { return }
                suppressTap = true
                let canGo = model.neighbor(by: v.translation.width < 0 ? 1 : -1) != nil
                dragX = canGo ? v.translation.width : v.translation.width / 4
            }
            .onEnded { v in
                defer {
                    tabSwipeAllowed = nil
                    releaseTapSuppression()
                }
                guard tabSwipeAllowed == true else { return }
                let dx = v.translation.width
                let switched = abs(dx) > 70 && model.switchTab(by: dx < 0 ? 1 : -1)
                if switched {
                    Haptics.select()
                    dragX = -dx / 2
                }
                withAnimation(.spring(response: 0.32, dampingFraction: 0.85)) { dragX = 0 }
            }
    }

    /// Press and hold the address, then slide: right goes back, left goes forward. The pill follows with rubber-band
    /// resistance (barely at all toward a step that isn't available), an arrow shows where letting go will take you.
    private var historyScrub: some Gesture {
        LongPressGesture(minimumDuration: History.holdDuration, maximumDistance: 8)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                guard case .second(true, let drag) = value else { return }
                if !historyActive {
                    historyActive = true
                    Haptics.select()
                }
                let dx = Double(drag?.translation.width ?? 0)
                if abs(dx) > 6 { suppressTap = true }
                historyX = History.offset(dx, canGoBack: page.canGoBack, canGoForward: page.canGoForward)
                let armed = History.isArmed(dx, canGoBack: page.canGoBack, canGoForward: page.canGoForward)
                if armed != historyArmed {
                    withAnimation(.snappy(duration: 0.18)) { historyArmed = armed }
                }
            }
            .onEnded { value in
                defer {
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                        historyActive = false
                        historyX = 0
                        historyArmed = false
                    }
                    releaseTapSuppression()
                }
                guard case .second(true, let drag?) = value else { return }
                let step = History.decide(dx: drag.translation.width, predictedDx: drag.predictedEndTranslation.width,
                                          canGoBack: page.canGoBack, canGoForward: page.canGoForward)
                switch step {
                case .back: page.goBack()
                case .forward: page.goForward()
                case nil: return
                }
                Haptics.tap()
            }
    }

    /// The arrow at the edge the pill is being pulled toward: faint while sliding, solid once letting go would step.
    @ViewBuilder private var historyArrow: some View {
        if historyActive, let step = History.direction(Double(historyX)) {
            let available = History.isAvailable(step, canGoBack: page.canGoBack, canGoForward: page.canGoForward)
            Image(systemName: step == .back ? "chevron.backward" : "chevron.forward")
                .font(.body.weight(.bold))
                .foregroundStyle(historyArmed ? AnyShapeStyle(model.activeTheme.accent) : AnyShapeStyle(.secondary))
                .scaleEffect(historyArmed ? 1.15 : 0.9)
                .opacity(available ? 1 : 0.3)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, alignment: step == .back ? .leading : .trailing)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    private var menuButton: some View {
        Menu {
            pageMenu
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: 50, height: 50)
                .contentShape(.circle)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .circle)
        .glassEffectID("menu", in: glass)
        .accessibilityLabel("Page options")
    }

    private var collapsedPill: some View {
        Button {
            guard !suppressTap else { return }
            page.chrome = .full
        } label: {
            Text(page.displayHost.isEmpty ? "Melon" : page.displayHost)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
                .padding(.horizontal, 14)
                .frame(height: 30)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .capsule)
        .glassEffectID("address", in: glass)
        .offset(x: discardX)
        .opacity(discardOpacity)
        .simultaneousGesture(discardSwipe)
        .accessibilityLabel("Show toolbar, \(page.displayHost)")
        .accessibilityAction(named: "Hide toolbar") { discard(direction: 1, velocity: 0) }
    }

    /// Swipe the minimized pill sideways to fling it off screen; it stays away until `ToolbarGestures.Scroll` brings it back.
    private var discardSwipe: some Gesture {
        DragGesture(minimumDistance: 10)
            .onChanged { v in
                guard Discard.isHorizontal(dx: v.translation.width, dy: v.translation.height) || discardX != 0 else { return }
                suppressTap = true
                discardX = v.translation.width
                if reduceMotion { discardOpacity = 1 - min(0.5, Double(abs(v.translation.width)) / 300) }
            }
            .onEnded { v in
                releaseTapSuppression()
                if Discard.shouldDiscard(dx: v.translation.width, dy: v.translation.height, predictedDx: v.predictedEndTranslation.width) {
                    discard(direction: v.translation.width < 0 ? -1 : 1, velocity: v.velocity.width)
                } else {
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.8)) {
                        discardX = 0
                        discardOpacity = 1
                    }
                }
            }
    }

    private func discard(direction: CGFloat, velocity: CGFloat) {
        Haptics.tap()
        // The pill stays where the fling left it (off screen / faded) until the bar next comes back.
        let done = { if page.chrome == .collapsed { page.chrome = .hidden } }
        if reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { discardOpacity = 0 } completion: { done() }
            return
        }
        // Far enough that the pill (centered, at most a third of the bar) is fully off the edge; the spring picks up the
        // finger's speed so the fling doesn't stall or jump.
        let target = direction * (barWidth / 2 + 220)
        let remaining = target - discardX
        let v = remaining == 0 ? 0 : max(0, min(12, velocity / remaining))
        withAnimation(.interpolatingSpring(mass: 1, stiffness: 260, damping: 30, initialVelocity: v)) {
            discardX = target
        } completion: { done() }
    }

    /// While the bar is away, a thin strip over the home-indicator edge brings it back on a tap (and is the VoiceOver way back).
    private var revealStrip: some View {
        Color.clear
            .frame(maxWidth: .infinity)
            .frame(height: 12)
            .contentShape(.rect)
            .onTapGesture { page.chrome = .full }
            .ignoresSafeArea(.container, edges: .bottom)
            .accessibilityElement()
            .accessibilityLabel("Show toolbar")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { page.chrome = .full }
    }

    // MARK: ••• menu

    @ViewBuilder private var pageMenu: some View {
        ControlGroup {
            Button("Back", systemImage: "chevron.backward") { page.goBack() }.disabled(!page.canGoBack)
            Button("Forward", systemImage: "chevron.forward") { page.goForward() }.disabled(!page.canGoForward)
            if page.isLoading {
                Button("Stop", systemImage: "xmark") { page.stop() }
            } else {
                Button("Reload", systemImage: "arrow.clockwise") { page.reload() }
            }
        }
        if let url = page.url, page.blockedHostLocalURL == nil {
            Section {
                ShareLink(item: url, subject: Text(page.title)) { Label("Share", systemImage: "square.and.arrow.up") }
                Button("Reader", systemImage: "doc.plaintext") { model.sheet = .reader }
                Button("Find on Page", systemImage: "doc.text.magnifyingglass") {
                    page.webView.findInteraction?.presentFindNavigator(showingReplace: false)
                }
                if !page.ref.isPrivate {
                    let fav = model.phone.isFavorite(url.absoluteString)
                    Button(fav ? "Remove from Favorites" : "Add to Favorites", systemImage: fav ? "star.slash" : "star") {
                        model.phone.toggleFavorite(url: url.absoluteString, title: page.title)
                        Haptics.success()
                    }
                }
                Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
            }
        }
        Section {
            Button("New Tab", systemImage: "plus") { model.goHome() }
            if !page.ref.isPrivate {
                Button("New Private Tab", systemImage: "eye.slash") { model.enterPrivate() }
            }
            Button("Downloads", systemImage: "arrow.down.circle") { model.downloads.markSeen(); model.sheet = .downloads }
            Button("History", systemImage: "clock") { model.sheet = .history }
        }
        Section {
            Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(page.ref) }
        }
    }
}
