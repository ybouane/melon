import AppKit
import SwiftUI

/// A popover replacement that lives inside the window, so it can never hang past the window's edge or cover another app.
/// One at a time. A click anywhere else or Escape closes it, and it grows and shrinks with its content.
@MainActor
final class InWindowPanel {
    private static var catcher: NSView?
    private static var container: NSView?
    private static var keyMonitor: Any?
    private static var ownerID: AnyHashable?
    private static var onClose: (() -> Void)?

    static func isShowing(_ owner: AnyHashable) -> Bool { ownerID == owner }
    /// The panel's corner radius (its glass, clip and shadow share it).
    static let radius: CGFloat = 14

    /// Shows `content` next to `anchor`: under it when there's room to line up with its right edge, else beside it (the sidebar's field).
    static func show<Content: View>(owner: AnyHashable, from anchor: NSView, width: CGFloat = 320, onClose: (() -> Void)? = nil,
                                    @ViewBuilder content: () -> Content) {
        dismiss()
        guard let root = anchor.window?.contentView else { return }
        let margin: CGFloat = 8
        let a = anchor.convert(anchor.bounds, to: root)
        let opensBeside = a.maxX - width < margin
        let x = opensBeside ? a.maxX + margin : min(a.maxX - width, root.bounds.width - width - margin)
        // An anchor in the lower half (the sidebar's bottom bar) grows the panel UPWARD, so it never runs off the window.
        let growsUp = a.midY < root.bounds.midY
        // A little air between the button and the panel, so it doesn't sit on the toolbar's edge.
        let anchorEdge: CGFloat = opensBeside ? (growsUp ? a.minY : a.maxY) : (growsUp ? a.maxY + 10 : a.minY - 10)
        let originY: (CGFloat) -> CGFloat = { h in growsUp ? anchorEdge : anchorEdge - h }
        let maxHeight = max(160, growsUp ? root.bounds.height - anchorEdge - margin : anchorEdge - margin)

        let catcher = ClickCatcher(frame: root.bounds)
        catcher.autoresizingMask = [.width, .height]
        catcher.onClick = { dismiss() }
        root.addSubview(catcher)

        let box = PanelContainer(frame: NSRect(x: x, y: originY(120), width: width, height: 120))
        box.wantsLayer = true
        box.layer?.shadowColor = NSColor.black.cgColor
        box.layer?.shadowOpacity = 0.32
        box.layer?.shadowRadius = 22
        box.layer?.shadowOffset = NSSize(width: 0, height: -8)
        box.layer?.shadowPath = CGPath(roundedRect: box.bounds, cornerWidth: Self.radius, cornerHeight: Self.radius, transform: nil)
        // The content is clipped to the rounded shape by its own layer: unclipped, the glass and its backdrop drew past
        // the corners and the shadow (on the outer box, which can't clip without losing it) showed them as square corners.
        let clip = NSView(frame: box.bounds)
        clip.wantsLayer = true
        clip.layer?.cornerRadius = Self.radius
        clip.layer?.cornerCurve = .continuous
        clip.layer?.masksToBounds = true
        clip.autoresizingMask = [.width, .height]
        let host = NSHostingView(rootView: PanelChrome(width: width, maxHeight: maxHeight, content: content()) { [weak box] h in
            guard let box else { return }
            box.frame = NSRect(x: x, y: originY(h), width: width, height: h)
            box.layer?.shadowPath = CGPath(roundedRect: box.bounds, cornerWidth: Self.radius, cornerHeight: Self.radius, transform: nil)
        })
        host.frame = clip.bounds
        host.autoresizingMask = [.width, .height]
        clip.addSubview(host)
        box.addSubview(clip)
        root.addSubview(box)

        self.catcher = catcher
        self.container = box
        self.ownerID = owner
        self.onClose = onClose
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
            guard e.keyCode == 53 else { return e }
            dismiss()
            return nil
        }
        if !A11y.reduceMotion, let layer = box.layer {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0; fade.toValue = 1
            let lift = CABasicAnimation(keyPath: "transform.translation.y")
            lift.fromValue = 5; lift.toValue = 0
            let group = CAAnimationGroup()
            group.animations = [fade, lift]
            group.duration = 0.14
            group.timingFunction = CAMediaTimingFunction(name: .easeOut)
            layer.add(group, forKey: "appear")
        }
    }

    static func dismiss() {
        guard container != nil else { return }
        catcher?.removeFromSuperview(); catcher = nil
        container?.removeFromSuperview(); container = nil
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        keyMonitor = nil
        ownerID = nil
        let done = onClose
        onClose = nil
        done?()
    }

    private final class ClickCatcher: NSView {
        var onClick: () -> Void = {}
        override func mouseDown(with event: NSEvent) { onClick() }
        override func rightMouseDown(with event: NSEvent) { onClick() }
    }
    private final class PanelContainer: NSView {
        override func mouseDown(with event: NSEvent) {}   // a click on the panel's own padding isn't a click outside
    }
}

private struct PanelHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct PanelChrome<Content: View>: View {
    let width: CGFloat
    let maxHeight: CGFloat
    let content: Content
    var onHeight: (CGFloat) -> Void
    @State private var natural: CGFloat = 0

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            content
                .frame(width: width)
                .background(GeometryReader { g in Color.clear.preference(key: PanelHeightKey.self, value: g.size.height) })
        }
        .scrollDisabled(natural <= maxHeight)
        .frame(width: width, height: natural > 0 ? min(natural, maxHeight) : nil)
        .glassSurface(cornerRadius: InWindowPanel.radius, veil: 0.72, shadow: false)
        .onPreferenceChange(PanelHeightKey.self) { h in
            guard h > 0, h != natural else { return }
            natural = h
            onHeight(min(h, maxHeight))
        }
    }
}

/// Exposes the NSView behind a SwiftUI control, for anchoring a panel to it.
final class PanelAnchor {
    weak var view: NSView?
}
struct PanelAnchorReader: NSViewRepresentable {
    let anchor: PanelAnchor
    func makeNSView(context: Context) -> NSView {
        let v = PassthroughView()
        anchor.view = v
        return v
    }
    func updateNSView(_ v: NSView, context: Context) { anchor.view = v }
    private final class PassthroughView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
