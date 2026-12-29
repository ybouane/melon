import SwiftUI
import UIKit
import MelonKit

/// This Phone's (or Private's) tabs as a vertical carousel of page cards, most recently used first (Arc Search's tab
/// carousel, turned on its side). `leading` scrolls above the cards (pinned tabs, a note).
///
/// Cards snap into place. One leaving at the top eases back into a strip peeking out above the current card, so there
/// is always a sign of the tab above; a card two places up glides on under the soft edge and dissolves. Cards
/// waiting below lean back a little. Both edges fade out through the system's soft
/// (progressive blur) scroll edge, so nothing is cut off or painted over the header and the Space selector. Closing a
/// card throws it aside, then the gap closes with a spring and the drawer offers Undo.
struct TabCarousel<Leading: View>: View {
    var tabs: [LocalTab]
    var isPrivate = false
    @ViewBuilder var leading: Leading
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Cards on their way out: their slot shrinks to nothing before the tab is really closed.
    @State private var collapsing: Set<String> = []
    /// Closed tabs kept as empty slots (and where they were) until the drawer goes away: taking a row out of the
    /// scroll view makes it re-anchor and jump, and Undo can grow the same slot back.
    @State private var ghosts: [(index: Int, tab: LocalTab)] = []
    /// A lift at the end of a scroll (even after a pause) must not open the card under the finger.
    @State private var scrollGuard = ScrollGuard()

    private static var spacing: CGFloat { 20 }
    /// How far below the carousel's top a snapped card rests: room for the card leaving to glide away above it.
    private static var rest: CGFloat { 44 }
    private static var topFade: CGFloat { 46 }
    private static var edgeBar: CGFloat { 18 }
    private static var bottomFade: CGFloat { 120 }

    var body: some View {
        GeometryReader { geo in
            let width = max(geo.size.width - 32, 100)
            let cardHeight = min(max(240, geo.size.height * 0.64), width * 1.45)
            let step = cardHeight + Self.spacing
            let motion = !reduceMotion
            ScrollViewReader { reader in
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 16) {
                    leading
                    if tabs.isEmpty {
                        ContentUnavailableView(isPrivate ? L("No Private Tabs") : L("No Open Tabs"),
                                               systemImage: isPrivate ? "eye.slash" : "square.on.square",
                                               description: Text(isPrivate ? L("Pages you open here aren't saved, synced or added to history.")
                                                                           : (ThisDevice.isPad ? L("Pages you open on this iPad show up here, newest first.") : L("Pages you open on this phone show up here, newest first."))))
                            .frame(maxWidth: .infinity, minHeight: geo.size.height * 0.6)
                            .transition(.opacity)
                    } else {
                        // Not lazy: a lazy stack re-estimates its rows when one goes away and the list jumps a card.
                        // Tabs are few (they archive after 12 h), and pictures are small and cached.
                        VStack(spacing: 0) {
                            ForEach(shown) { tab in
                                let gone = collapsing.contains(tab.id)
                                TabCard(tab: tab, isPrivate: isPrivate, height: cardHeight, collapsed: gone, canOpen: scrollGuard.allowsTap) { close(tab) }
                                    .frame(height: gone ? 0 : cardHeight, alignment: .top)
                                    // Each card brings its own gap, so a collapsed one takes no room at all.
                                    .padding(.bottom, gone ? 0 : Self.spacing)
                                    .accessibilityHidden(gone)
                                    .visualEffect { content, proxy in
                                        Self.deck(content, y: proxy.frame(in: .scrollView(axis: .vertical)).minY, step: step, motion: motion)
                                    }
                                    .transition(.asymmetric(insertion: .scale(scale: 0.86).combined(with: .opacity), removal: .identity))
                            }
                        }
                        .scrollTargetLayout()
                    }
                }
                .padding(.horizontal, 16)
            }
            .scrollTargetBehavior(.viewAligned)
            .onScrollPhaseChange { _, phase in scrollGuard.update(phase) }
            // A tab brought back by Undo grows its slot back, the card sliding in from where it was thrown.
            .onChange(of: tabs.map(\.id)) { _, ids in
                let back = ghosts.filter { ids.contains($0.tab.id) }.map(\.tab.id)
                guard !back.isEmpty else { return }
                ghosts.removeAll { back.contains($0.tab.id) }
                withAnimation(.spring(duration: 0.55, bounce: 0.18)) { collapsing.subtract(back) }
                if let id = back.first { withAnimation(.spring(duration: 0.55, bounce: 0.15)) { reader.scrollTo(id, anchor: .top) } }
            }
            .onDisappear {
                ghosts.removeAll()
                collapsing.removeAll()
            }
            .scrollIndicators(.hidden)
            // Room under the last card so it can still snap up to the top.
            .contentMargins(.bottom, tabs.isEmpty ? 24 : max(24, geo.size.height - cardHeight - Self.rest - 24), for: .scrollContent)
            // A progressive blur under both edges (the pager turns its own off for every page; this one wants it).
            .scrollEdgeEffectHidden(false, for: .vertical)
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            // An empty bar: the soft edge blurs what scrolls under it, the card leaving glides away beneath it.
            .safeAreaBar(edge: .top, spacing: 0) { Color.clear.frame(height: Self.edgeBar) }
            .contentMargins(.top, Self.rest - Self.edgeBar, for: .scrollContent)
            // …and the cards fade out over the same bands instead of ending at a hard line.
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black.opacity(0.55), location: 0.45),
                                           .init(color: .black, location: 1)], startPoint: .top, endPoint: .bottom)
                        .frame(height: Self.topFade)
                    Color.black
                    LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black.opacity(0.35), location: 0.6),
                                           .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
                        .frame(height: Self.bottomFade)
                    Color.clear.frame(height: max(geo.safeAreaInsets.bottom - 30, 0))
                }
                .ignoresSafeArea(edges: .bottom)
            }
            .animation(.spring(duration: 0.45, bounce: 0.15), value: tabs.isEmpty)
            }
        }
    }

    /// The deck. `y` is the card's top in the scroll view's coordinates, which start at the content inset, so a snapped
    /// card is at 0. A card scrolled past its place leaves at the scroll's own speed and eases to a slower climb behind
    /// the next card (shrunk a little, leaning back, dimmed), showing through the faded band above it so the tab above
    /// stays in sight, and dissolves two places up. Cards waiting below lean back and straighten as they come up.
    ///
    /// Smoothness: every term is a smooth function of `y` through 0 (the moment a card stops being the current one),
    /// so a fast swipe through many cards never shows a jolt as each one passes the top. The ramps are quintic
    /// smootherstep (flat to the second derivative at both ends) and the glide is a softplus bend into a slow drift: a
    /// card's speed changes gradually through its resting place and only ever falls as it climbs, so its height on
    /// screen has no corner, no plateau and no second rise. No blur: animating a blur radius on every card each frame costs an offscreen pass per card and drops frames.
    nonisolated private static func deck(_ content: EmptyVisualEffect, y: CGFloat, step: CGFloat, motion: Bool) -> some VisualEffect {
        func ramp(_ x: CGFloat) -> CGFloat { let t = min(max(x, 0), 1); return t * t * t * (t * (6 * t - 15) + 10) }
        // softplus: a smooth ramp from 0 (far below its knee) to x (far above), for the bend through the resting place.
        func softplus(_ x: CGFloat) -> CGFloat { max(x, 0) + log1p(exp(-abs(x))) }
        let width: CGFloat = 120                    // how gradually a card gives up the scroll's speed around 0
        let drift: CGFloat = 0.14                   // …and the share of it it keeps as it climbs on and fades above
        func glide(_ v: CGFloat) -> CGFloat { drift * v + (1 - drift) * width * (softplus(v / width) - log(2)) }
        let above = max(-y, 0)                      // points scrolled past its place
        let leaving = above / step                  // 1 = the next card has fully covered it
        let waiting = max(y, 0) / step
        let gone = ramp((leaving - 0.95) / 0.9)
        // One curve for every card: its speed eases from the scroll's to `drift` across ~±2 widths of its resting place,
        // with no corner and no stop, so a fast swipe never shows a card halting and then moving on. Resting places stay
        // put (0, and a whole step for the card below): the cards waiting below make up what the bend took (smootherstep,
        // so they reach the scroll's speed again without a kink). The card above keeps a real share of the speed and
        // rests ~150 pt up, still filling the faded band over the current card, so its motion stays close to linear
        // instead of parking in a thin strip (parking needs a sharp stop, which a fast swipe shows as a jolt).
        let top = glide(y) + (step - glide(step)) * ramp(y / step)
        let sink = ramp(leaving / 0.9)
        let rise = ramp(waiting / 1.1)
        return content
            .offset(y: top - y)
            .scaleEffect(1 - 0.06 * sink - 0.05 * gone - 0.05 * ramp(waiting / 1.2), anchor: .top)
            .rotation3DEffect(.degrees(motion ? -(14 * sink + 8 * gone + 12 * rise) : 0), axis: (x: 1, y: 0, z: 0), anchor: .top, perspective: 0.45)
            .brightness(-0.14 * sink)
            .opacity(1 - gone)
    }

    /// The tabs plus the empty slots of the ones closed while the drawer is up.
    private var shown: [LocalTab] {
        var list = tabs
        for g in ghosts.sorted(by: { $0.index < $1.index }) where !list.contains(where: { $0.id == g.tab.id }) {
            list.insert(g.tab, at: min(g.index, list.count))
        }
        return list
    }

    /// Throw-aside already started on the card: shrink its slot so the rest glide up, then close it for real.
    private func close(_ tab: LocalTab) {
        let ref: TabRef = isPrivate ? .privateTab(tab.id) : .phone(tab.id)
        Task {
            try? await Task.sleep(for: .milliseconds(150))
            withAnimation(.spring(duration: 0.5, bounce: 0.12)) {
                _ = collapsing.insert(tab.id)
            } completion: {
                // Keep the empty slot in place of the closed tab (see `ghosts`).
                if let i = shown.firstIndex(where: { $0.id == tab.id }) { ghosts.append((i, tab)) }
                model.closeWithUndo(ref)
            }
        }
    }
}

/// One tab: its favicon, title and address on top, then the page as it last looked; the current tab ringed in the
/// Space's accent.
private struct TabCard: View {
    /// SwiftUI mirrors offsets and edges right to left, but not where a finger went.
    @Environment(\.layoutDirection) private var layoutDirection
    private var mirrored: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    var tab: LocalTab
    var isPrivate: Bool
    var height: CGFloat
    var collapsed: Bool
    var canOpen: () -> Bool
    var onClose: () -> Void
    @Environment(AppModel.self) private var model
    @State private var dragX: CGFloat = 0
    @State private var closing = false

    private var ref: TabRef { isPrivate ? .privateTab(tab.id) : .phone(tab.id) }
    private var accent: Color { model.theme(for: isPrivate ? AppModel.privateSpaceId : AppModel.phoneSpaceId).accent }
    private var url: URL? { URL(string: tab.url) }
    private var address: String { url.map { URLInput.display($0) } ?? tab.url }
    private var shownTitle: String {
        let t = model.title(for: ref)
        return t.isEmpty ? address : t
    }

    var body: some View {
        let selected = model.currentRef == ref
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        Button {
            guard canOpen() else { return }
            model.open(ref)
            model.isDrawerPresented = false
        } label: {
            VStack(spacing: 0) {
                titleBar
                preview.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(height: height)
            .background(Color(uiColor: .secondarySystemBackground))
            .clipShape(shape)
            .overlay {
                shape.strokeBorder(selected ? accent : Color.primary.opacity(0.1), lineWidth: selected ? 2.5 : 0.75)
            }
            .shadow(color: .black.opacity(selected ? 0.22 : 0.14), radius: selected ? 22 : 16, y: 10)
            .contentShape(shape)
        }
        .buttonStyle(CardPressStyle())
        // Swiped aside it turns away a little, like a card lifted off the deck.
        .rotation3DEffect(.degrees(Double(dragX) / 16), axis: (x: 0, y: 1, z: 0), perspective: 0.6)
        .rotationEffect(.degrees(Double(dragX) / 36), anchor: .bottom)
        .scaleEffect(1 - min(abs(dragX) / 3000, 0.08))
        .offset(x: dragX * mirrored)
        .opacity(1 - min(abs(dragX) / 460, 0.8))
        .allowsHitTesting(!closing)
        .onChange(of: collapsed) { _, now in
            guard !now, closing else { return }
            closing = false
            withAnimation(.spring(duration: 0.6, bounce: 0.2)) { dragX = 0 }
        }
        .gesture(SidewaysPan { dx in
            dragX = dx
        } ended: { dx, velocity in
            if abs(dx) > 110 || abs(velocity) > 900 {
                close(toward: dx < 0 ? -1 : 1, velocity: velocity)
            } else {
                withAnimation(.spring(duration: 0.4, bounce: 0.35)) { dragX = 0 }
            }
        })
        .contextMenu {
            if isPrivate {
                if let url {
                    Button(L("Copy Link"), systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
                }
                Button(L("Close Tab"), systemImage: "xmark", role: .destructive) { close(toward: -1) }
            } else {
                PhoneTabMenu(tab: tab) { close(toward: -1) }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(shownTitle == address ? address : "\(shownTitle), \(address)")
        .accessibilityValue(selected ? L("Current tab") : "")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.open(ref); model.isDrawerPresented = false }
        .accessibilityAction(named: "Close Tab") { close(toward: -1) }
    }

    private var titleBar: some View {
        HStack(spacing: 11) {
            Favicon(url: url, size: 18, allowsNetwork: !isPrivate)
                .frame(width: 30, height: 30)
                .background(Color(uiColor: .tertiarySystemFill), in: .rect(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(shownTitle)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                HStack(spacing: 4) {
                    if url?.scheme == "https" {
                        Image(systemName: "lock.fill").font(.system(size: 9, weight: .semibold))
                    }
                    Text(address).lineLimit(1).truncationMode(.middle)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            Button { close(toward: -1) } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .background(Color(uiColor: .tertiarySystemFill), in: .circle)
                    .contentShape(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Close tab"))
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .frame(height: 54)
        .background(.regularMaterial)
        .overlay(alignment: .bottom) { Divider().opacity(0.6) }
    }

    @ViewBuilder private var preview: some View {
        if let image = model.snapshots.image(for: tab.id) {
            Color(uiColor: .systemBackground)
                .overlay(alignment: .top) {
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                }
                .clipped()
        } else {
            ZStack {
                LinearGradient(colors: [accent.opacity(0.28), accent.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing)
                VStack(spacing: 12) {
                    Favicon(url: url, size: 44, allowsNetwork: !isPrivate)
                        .padding(16)
                        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
                    Text(address)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 24)
            }
        }
    }

    /// Throws the card off the side it was going (faster when flicked), then lets the carousel close the gap.
    private func close(toward side: CGFloat, velocity: CGFloat = 0) {
        guard !closing else { return }
        closing = true
        Haptics.tap()
        let speed = min(max(abs(velocity), 1200), 3200)
        withAnimation(.timingCurve(0.4, 0, 0.9, 0.6, duration: Double(max(560 - abs(dragX), 200) / speed) + 0.12)) {
            dragX = side * 560
        }
        onClose()
    }
}

/// Remembers when the carousel last moved under a finger.
@MainActor
final class ScrollGuard {
    private var active = false
    private var changedAt = Date.distantPast

    func update(_ phase: ScrollPhase) {
        active = phase != .idle
        changedAt = .now
    }

    func allowsTap() -> Bool { !active && Date.now.timeIntervalSince(changedAt) > 0.25 }
}

/// A card gives a little under the finger.
private struct CardPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
    }
}

/// The long-press menu of a This Phone tab (shared by the carousel cards and the pinned chips).
struct PhoneTabMenu: View {
    var tab: LocalTab
    /// Closes with the carousel's animation and Undo; without it the tab just closes.
    var close: (() -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.displayScale) private var displayScale

    /// A Space's icon for a menu row, which only takes a picture.
    private func spaceImage(_ space: SyncedSpace) -> Image {
        let renderer = ImageRenderer(content: SpaceIcon(icon: space.icon, image: space.iconImage, name: space.name, size: 17))
        renderer.scale = displayScale
        guard let image = renderer.uiImage else { return Image(systemName: "square.stack") }
        return Image(uiImage: image).renderingMode(.original)
    }

    var body: some View {
        let ref = TabRef.phone(tab.id)
        Button(tab.pinned ? L("Unpin") : L("Pin"), systemImage: tab.pinned ? "pin.slash" : "pin") { Haptics.tap(); model.phone.setPinned(!tab.pinned, id: tab.id) }
        if URL(string: tab.url)?.scheme?.hasPrefix("http") == true {
            let fav = model.phone.isFavorite(tab.url)
            Button(fav ? L("Remove from Favorites") : L("Add to Favorites"), systemImage: fav ? "star.slash" : "star") {
                Haptics.tap(); model.phone.toggleFavorite(url: tab.url, title: tab.title)
            }
        }
        if let url = URL(string: tab.url) {
            ShareLink(item: url)
            Button(L("Copy Link"), systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
        }
        if URL(string: tab.url)?.scheme?.hasPrefix("http") == true, !model.moveTargets.isEmpty {
            Menu {
                ForEach(model.moveTargets) { space in
                    Button { model.movePhoneTab(id: tab.id, to: space.id) } label: {
                        Label { Text(space.name) } icon: { spaceImage(space) }
                    }
                }
            } label: {
                Label(L("Move to Space"), systemImage: "arrow.right.square")
            }
        }
        Button(L("Archive Tab"), systemImage: "archivebox") { model.archivePhoneTab(id: tab.id) }
        Button(L("Close Tab"), systemImage: "xmark", role: .destructive) {
            if let close { close() } else { model.close(ref) }
        }
    }
}

/// A pan that only starts sideways, so the carousel still scrolls vertically, and that wins over the drawer's
/// Space-paging swipe when it starts on a card.
private struct SidewaysPan: UIGestureRecognizerRepresentable {
    var changed: (CGFloat) -> Void
    var ended: (CGFloat, CGFloat) -> Void

    init(changed: @escaping (CGFloat) -> Void, ended: @escaping (CGFloat, CGFloat) -> Void) {
        self.changed = changed
        self.ended = ended
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let dx = pan.translation(in: pan.view).x
        switch pan.state {
        case .began, .changed: changed(dx)
        case .ended: ended(dx, pan.velocity(in: pan.view).x)
        case .cancelled, .failed: ended(0, 0)
        default: break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer else { return false }
            let v = pan.velocity(in: pan.view)
            return abs(v.x) > abs(v.y) * 1.2
        }

        /// The carousel's own (vertical) scroll may run alongside: a touch on a still-coasting carousel hands it the
        /// pan at once, which used to leave a sideways swipe nothing to do until the cards had settled. Both run; the
        /// scroll just snaps to the nearest card when the finger lifts.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            guard let scroll = other.view as? UIScrollView, other === scroll.panGestureRecognizer else { return false }
            return !scroll.isPagingEnabled
        }

        /// The drawer's horizontal Space pager waits for this pan to give up first.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            guard let scroll = other.view as? UIScrollView, other === scroll.panGestureRecognizer else { return false }
            return scroll.isPagingEnabled
        }
    }
}
