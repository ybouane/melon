import AppKit
import SwiftUI

/// A custom hover card in place of macOS's tooltip (`.help`): a glass card that fades in under its view after a short
/// hover, follows the view's data while it shows, and never takes clicks. It lives in a child panel of the window, so
/// the sidebar's clipping and scroll views can't cut it off.
///
///     someView.hoverTip(id: value) { MyCard(value) }
///
/// `id` changes re-render the card in place while it shows (a latency that updates, a state that changes).
extension View {
    func hoverTip<ID: Equatable, Tip: View>(id: ID, delay: TimeInterval = 0.45, edge: HoverTip.Edge = .bottom,
                                           @ViewBuilder _ tip: @escaping () -> Tip) -> some View {
        modifier(HoverTipModifier(id: id, delay: delay, edge: edge, tip: tip))
    }
}

@MainActor
final class HoverTip {
    enum Edge { case bottom, trailing }
    static let shared = HoverTip()

    private var panel: NSPanel?
    private var host: NSHostingView<AnyView>?
    private(set) var owner: UUID?
    private weak var anchor: NSView?
    private var edge: Edge = .bottom

    func show(_ content: AnyView, owner: UUID, anchor: NSView, edge: Edge) {
        guard let window = anchor.window, window.isVisible else { return }
        self.owner = owner
        self.anchor = anchor
        self.edge = edge
        let panel = self.panel ?? makePanel()
        host?.rootView = AnyView(HoverTipCard { content })
        if panel.parent !== window {
            panel.parent?.removeChildWindow(panel)
            window.addChildWindow(panel, ordered: .above)
        }
        place()
        if !panel.isVisible || panel.alphaValue < 1 {
            panel.alphaValue = 0
            panel.orderFront(nil)
            NSAnimationContext.runAnimationGroup { c in
                c.duration = A11y.reduceMotion ? 0 : 0.16
                c.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().alphaValue = 1
            }
        }
    }

    /// Fit the tip to its content again (content that updates itself, while it shows).
    func refit() { if owner != nil { place() } }

    /// New content for the card on show (same owner): resized and placed again.
    func update(_ content: AnyView, owner: UUID) {
        guard self.owner == owner, let host else { return }
        host.rootView = AnyView(HoverTipCard { content })
        place()
    }

    func hide(owner: UUID? = nil) {
        if let owner, owner != self.owner { return }
        self.owner = nil
        guard let panel, panel.isVisible else { return }
        NSAnimationContext.runAnimationGroup({ c in
            c.duration = A11y.reduceMotion ? 0 : 0.12
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.owner == nil, let p = self.panel else { return }
                p.parent?.removeChildWindow(p)
                p.orderOut(nil)
            }
        })
    }

    private func makePanel() -> NSPanel {
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10), styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: true)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true           // the window server's, following the card's rounded shape
        p.ignoresMouseEvents = true
        p.isReleasedWhenClosed = false
        p.level = .floating
        p.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        p.animationBehavior = .none
        let h = NSHostingView(rootView: AnyView(EmptyView()))
        h.sizingOptions = [.intrinsicContentSize]
        h.wantsLayer = true
        h.layer?.backgroundColor = NSColor.clear.cgColor
        // In a plain, layer-backed, clear container: a hosting view as the window's content view gets a window
        // background behind it (a faint box around the card).
        let box = NSView()
        box.wantsLayer = true
        box.layer?.backgroundColor = NSColor.clear.cgColor
        box.addSubview(h)
        h.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([h.leadingAnchor.constraint(equalTo: box.leadingAnchor), h.topAnchor.constraint(equalTo: box.topAnchor),
                                     h.trailingAnchor.constraint(equalTo: box.trailingAnchor), h.bottomAnchor.constraint(equalTo: box.bottomAnchor)])
        p.contentView = box
        panel = p
        host = h
        return p
    }

    /// Under the anchor (or beside it), kept on its screen.
    private func place() {
        guard let panel, let host, let anchor, let window = anchor.window else { return }
        host.layoutSubtreeIfNeeded()
        let size = host.fittingSize
        let a = window.convertToScreen(anchor.convert(anchor.bounds, to: nil))
        var origin: NSPoint
        switch edge {
        case .bottom: origin = NSPoint(x: a.midX - size.width / 2, y: a.minY - size.height + HoverTipMetrics.shadowPad - 6)
        case .trailing: origin = NSPoint(x: a.maxX + 6 - HoverTipMetrics.shadowPad, y: a.midY - size.height / 2)
        }
        if let vf = (window.screen ?? NSScreen.main)?.visibleFrame {
            origin.x = min(max(origin.x, vf.minX + 4), vf.maxX - size.width - 4)
            if origin.y < vf.minY + 4 { origin.y = a.maxY + 6 - HoverTipMetrics.shadowPad }   // no room below: above it
        }
        panel.setFrame(NSRect(origin: origin, size: size), display: true)
        panel.invalidateShadow()
    }
}

/// The card around a tip's content: glass, a hairline edge and a soft shadow (room for it is padded around the card).
private enum HoverTipMetrics { static let shadowPad: CGFloat = 0 }

private struct HoverTipCard<Content: View>: View {
    static var shadowPad: CGFloat { HoverTipMetrics.shadowPad }
    @ViewBuilder var content: () -> Content
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        content()
            .padding(.horizontal, 14).padding(.vertical, 12)
            .frame(minWidth: 200, maxWidth: 300, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .background(Color(nsColor: .windowBackgroundColor).opacity(scheme == .dark ? 0.25 : 0.35))
            .background(TipGlass(material: .popover))
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.primary.opacity(scheme == .dark ? 0.16 : 0.09), lineWidth: 0.5))

    }
}

private struct TipGlass: NSViewRepresentable {
    var material: NSVisualEffectView.Material
    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = .behindWindow
        v.state = .active
        v.wantsLayer = true
        v.layer?.cornerRadius = 12
        v.layer?.cornerCurve = .continuous
        v.layer?.masksToBounds = true
        return v
    }
    func updateNSView(_ v: NSVisualEffectView, context: Context) { v.material = material }
}

private struct HoverTipModifier<ID: Equatable, Tip: View>: ViewModifier {
    let id: ID
    let delay: TimeInterval
    let edge: HoverTip.Edge
    let tip: () -> Tip
    @State private var owner = UUID()
    @State private var anchor = AnchorBox()
    @State private var pending: DispatchWorkItem?

    func body(content: Content) -> some View {
        content
            .background(AnchorView(box: anchor))
            .onHover { inside in
                pending?.cancel()
                if inside {
                    let work = DispatchWorkItem { [owner, anchor] in
                        guard let v = anchor.view else { return }
                        HoverTip.shared.show(AnyView(tip()), owner: owner, anchor: v, edge: edge)
                    }
                    pending = work
                    // Another tip already showing: move over at once, as menus and tooltips do.
                    DispatchQueue.main.asyncAfter(deadline: .now() + (HoverTip.shared.owner == nil ? delay : 0.05), execute: work)
                } else {
                    pending = nil
                    HoverTip.shared.hide(owner: owner)
                }
            }
            .onChange(of: id) { _ in HoverTip.shared.update(AnyView(tip()), owner: owner) }
            // A click (it opens the menu) or the view going away ends the tip.
            .simultaneousGesture(TapGesture().onEnded { pending?.cancel(); HoverTip.shared.hide(owner: owner) })
            .onDisappear { pending?.cancel(); HoverTip.shared.hide(owner: owner) }
    }
}

private final class AnchorBox { weak var view: NSView? }

private struct AnchorView: NSViewRepresentable {
    let box: AnchorBox
    func makeNSView(context: Context) -> NSView {
        let v = PassthroughView()
        box.view = v
        return v
    }
    func updateNSView(_ v: NSView, context: Context) { box.view = v }
    private final class PassthroughView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
