import SwiftUI
import UIKit

/// This Phone's tabs as a vertical carousel of page cards, most recently used first (Arc Search's tab carousel,
/// turned on its side). Cards snap into place, tilt away as they leave, and a sideways swipe closes one.
struct PhoneTabCarousel: View {
    var tabs: [LocalTab]
    @Environment(AppModel.self) private var model

    var body: some View {
        GeometryReader { geo in
            let cardHeight = max(180, min(geo.size.height * 0.8, geo.size.width * 1.5))
            ScrollView(.vertical) {
                LazyVStack(spacing: 18) {
                    ForEach(tabs) { tab in
                        TabCard(tab: tab, height: cardHeight)
                            .scrollTransition(.interactive, axis: .vertical) { content, phase in
                                let v = phase.value  // < 0 leaving at the top, > 0 still coming from below
                                return content
                                    .scaleEffect(1 - min(abs(v), 1) * (v < 0 ? 0.14 : 0.06), anchor: v < 0 ? .bottom : .top)
                                    .rotation3DEffect(.degrees(v < 0 ? Double(v) * -24 : Double(v) * 10), axis: (x: 1, y: 0, z: 0),
                                                      anchor: v < 0 ? .bottom : .top, perspective: 0.45)
                                    .opacity(v < 0 ? 1 + Double(v) * 0.6 : 1 - Double(v) * 0.15)
                                    .blur(radius: v < 0 ? -v * 4 : 0)
                            }
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollIndicators(.hidden)
            .contentMargins(.top, 6, for: .scrollContent)
            .contentMargins(.bottom, max(24, geo.size.height - cardHeight - 6), for: .scrollContent)
            .scrollClipDisabled()
        }
    }
}

/// One tab: the page as it last looked, its title bar on top, the current tab ringed in the Space's accent.
private struct TabCard: View {
    var tab: LocalTab
    var height: CGFloat
    @Environment(AppModel.self) private var model
    @State private var dragX: CGFloat = 0
    @State private var closing = false

    var body: some View {
        let ref = TabRef.phone(tab.id)
        let selected = model.currentRef == ref
        let accent = model.theme(for: AppModel.phoneSpaceId).accent
        Button {
            model.open(ref)
            model.isDrawerPresented = false
        } label: {
            VStack(spacing: 0) {
                titleBar(ref)
                preview.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
                .frame(height: height)
                .clipShape(.rect(cornerRadius: 28, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 28, style: .continuous)
                        .strokeBorder(selected ? accent : .primary.opacity(0.08), lineWidth: selected ? 3 : 1)
                }
                .shadow(color: .black.opacity(0.18), radius: 18, y: 8)
                .contentShape(.rect(cornerRadius: 28, style: .continuous))
        }
        .buttonStyle(CardPressStyle())
        .offset(x: dragX)
        .rotationEffect(.degrees(Double(dragX) / 40), anchor: .bottom)
        .opacity(1 - min(abs(dragX) / 420, 0.7))
        .gesture(SidewaysPan { dx in
            dragX = dx
        } ended: { dx, velocity in
            if abs(dx) > 110 || abs(velocity) > 900 {
                closing = true
                Haptics.tap()
                withAnimation(.easeIn(duration: 0.18)) { dragX = dx < 0 ? -600 : 600 }
                Task {
                    try? await Task.sleep(for: .milliseconds(170))
                    withAnimation(.snappy) { model.close(ref) }
                }
            } else {
                withAnimation(.spring(response: 0.35, dampingFraction: 0.7)) { dragX = 0 }
            }
        })
        .contextMenu { PhoneTabMenu(tab: tab) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(model.title(for: ref).isEmpty ? (URL(string: tab.url)?.host() ?? tab.url) : model.title(for: ref))
        .accessibilityValue(selected ? "Current tab" : "")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.open(ref); model.isDrawerPresented = false }
        .accessibilityAction(named: "Close Tab") { model.close(ref) }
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
            let accent = model.theme(for: AppModel.phoneSpaceId).accent
            ZStack {
                LinearGradient(colors: [accent.opacity(0.28), accent.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing)
                    .background(Color(uiColor: .secondarySystemBackground))
                VStack(spacing: 12) {
                    Favicon(url: URL(string: tab.url), size: 48)
                        .padding(14)
                        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
                    Text(URL(string: tab.url)?.host() ?? tab.url)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 24)
            }
        }
    }

    private func titleBar(_ ref: TabRef) -> some View {
        let title = model.title(for: ref)
        let host = URL(string: tab.url).map { URLInput.display($0) } ?? tab.url
        return HStack(spacing: 10) {
            Favicon(url: URL(string: tab.url), size: 20)
            VStack(alignment: .leading, spacing: 0) {
                Text(title.isEmpty ? host : title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                if !title.isEmpty {
                    Text(host).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            Button { closeWithAnimation(ref) } label: {
                Image(systemName: "xmark")
                    .font(.footnote.weight(.bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .contentShape(.circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close tab")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 9)
        .background(.bar)
    }

    private func closeWithAnimation(_ ref: TabRef) {
        Haptics.tap()
        withAnimation(.easeIn(duration: 0.18)) { dragX = -600 }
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
