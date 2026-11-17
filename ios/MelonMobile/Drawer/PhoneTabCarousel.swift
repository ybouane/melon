import SwiftUI
import UIKit

/// This Phone's (or Private's) tabs as a vertical carousel of page cards, most recently used first (Arc Search's tab
/// carousel, turned on its side). `leading` scrolls above the cards (favorites, pinned tabs, a note).
///
/// Cards snap into place. One leaving at the top drifts behind the next one and settles under the Space header, where
/// the system's soft scroll edge blurs and fades it; nothing is painted over the header or the Space selector.
struct TabCarousel<Leading: View>: View {
    var tabs: [LocalTab]
    var isPrivate = false
    @ViewBuilder var leading: Leading
    @Environment(AppModel.self) private var model

    var body: some View {
        GeometryReader { geo in
            let width = max(geo.size.width - 32, 100)
            let cardHeight = min(max(240, geo.size.height * 0.66), width * 1.45)
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 16) {
                    leading
                    if tabs.isEmpty {
                        ContentUnavailableView(isPrivate ? "No Private Tabs" : "No Open Tabs",
                                               systemImage: isPrivate ? "eye.slash" : "square.on.square",
                                               description: Text(isPrivate ? "Pages you open here aren't saved, synced or added to history."
                                                                           : "Pages you open on this phone show up here, newest first."))
                            .frame(maxWidth: .infinity, minHeight: geo.size.height * 0.6)
                    } else {
                        LazyVStack(spacing: 18) {
                            ForEach(tabs) { tab in
                                TabCard(tab: tab, isPrivate: isPrivate, height: cardHeight)
                                    .scrollTransition(.interactive, axis: .vertical) { content, phase in
                                        let v = phase.value  // < 0 leaving at the top, > 0 still coming from below
                                        return content
                                            // Leaving: shrink a little and lag behind, so the next card slides over it.
                                            .scaleEffect(v < 0 ? 1 + v * 0.1 : 1 - v * 0.035, anchor: v < 0 ? .bottom : .top)
                                            .offset(y: v < 0 ? -v * cardHeight * 0.3 : 0)
                                            .brightness(v < 0 ? v * 0.06 : 0)
                                            .opacity(v < 0 ? 1 + v * 0.35 : 1)
                                    }
                            }
                        }
                        .scrollTargetLayout()
                    }
                }
                .padding(.horizontal, 16)
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollIndicators(.hidden)
            // Room under the last card so it can still snap up to the top.
            // A snapped card sits just below the top fade.
            .contentMargins(.top, 20, for: .scrollContent)
            .contentMargins(.bottom, tabs.isEmpty ? 24 : max(24, geo.size.height - cardHeight - 40), for: .scrollContent)
            // Clipped to the space between the header and the Space selector, cards fade out at both edges
            // instead of being cut off or drawn over them.
            .mask {
                let inset = geo.safeAreaInsets.bottom
                VStack(spacing: 0) {
                    LinearGradient(colors: [.black.opacity(0), .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: 20)
                    Color.black
                    LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .top, endPoint: .bottom)
                        .frame(height: 40)
                    Color.clear.frame(height: max(inset - 8, 0))
                }
                .ignoresSafeArea(edges: .bottom)
            }
        }
    }
}

/// One tab: its favicon, title and address on top, then the page as it last looked; the current tab ringed in the
/// Space's accent.
private struct TabCard: View {
    var tab: LocalTab
    var isPrivate: Bool
    var height: CGFloat
    @Environment(AppModel.self) private var model
    @State private var dragX: CGFloat = 0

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
        .offset(x: dragX)
        .rotationEffect(.degrees(Double(dragX) / 40), anchor: .bottom)
        .opacity(1 - min(abs(dragX) / 420, 0.7))
        .gesture(SidewaysPan { dx in
            dragX = dx
        } ended: { dx, velocity in
            if abs(dx) > 110 || abs(velocity) > 900 {
                close(toward: dx < 0 ? -1 : 1)
            } else {
                withAnimation(.spring(response: 0.35, dampingFraction: 0.7)) { dragX = 0 }
            }
        })
        .contextMenu {
            if isPrivate {
                if let url {
                    Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
                }
                Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(ref) }
            } else {
                PhoneTabMenu(tab: tab)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(shownTitle == address ? address : "\(shownTitle), \(address)")
        .accessibilityValue(selected ? "Current tab" : "")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.open(ref); model.isDrawerPresented = false }
        .accessibilityAction(named: "Close Tab") { model.close(ref) }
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
            .accessibilityLabel("Close tab")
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

    private func close(toward side: CGFloat) {
        Haptics.tap()
        withAnimation(.easeIn(duration: 0.18)) { dragX = side * 600 }
        Task {
            try? await Task.sleep(for: .milliseconds(170))
            withAnimation(.snappy) { model.close(ref) }
        }
    }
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
    @Environment(AppModel.self) private var model

    var body: some View {
        let ref = TabRef.phone(tab.id)
        Button(tab.pinned ? "Unpin" : "Pin", systemImage: tab.pinned ? "pin.slash" : "pin") { model.phone.setPinned(!tab.pinned, id: tab.id) }
        if let url = URL(string: tab.url) {
            ShareLink(item: url)
            Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
        }
        Button("Archive", systemImage: "archivebox") {
            if model.currentRef == ref { model.close(ref) }
            model.phone.archiveTab(id: tab.id)
            model.snapshots.remove(tab.id)
        }
        Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(ref) }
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

        /// The drawer's horizontal Space pager waits for this pan to give up first.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            guard let scroll = other.view as? UIScrollView, other === scroll.panGestureRecognizer else { return false }
            return scroll.isPagingEnabled
        }
    }
}
