import AppKit
import SwiftUI

/// A floating "chooser" card (the screenshot- and recording-scope pickers): a borderless rounded panel
/// pinned over the main window. Dismissed by Esc OR a left-click anywhere outside it.
///
/// Both the screenshot and recording flows present their chooser through this one controller, so the
/// dismiss behavior (Esc + click-outside) is IDENTICAL and stays consistent as new choosers are added.
@MainActor
final class ChooserPanelController {
    private var panel: ChooserPanel?
    private var clickMonitor: Any?

    /// Present `content` (a SwiftUI card) of `size`, centered-ish over `parent`. `onDismiss` fires on Esc
    /// or a click outside the card; callers should route it to their own teardown.
    func present(_ content: some View, size: NSSize, over parent: NSWindow, onDismiss: @escaping () -> Void) {
        dismiss()
        let hosting = NSHostingView(rootView: content)
        hosting.frame = NSRect(origin: .zero, size: size)
        // Mask the host layer to the SAME continuous radius as the card so the shadow + fill share one
        // corner shape (no faint second radius at the edge).
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        let p = ChooserPanel(contentRect: hosting.frame,
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isFloatingPanel = true; p.level = .modalPanel
        p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = true
        p.contentView = hosting
        p.onCancel = onDismiss
        let pf = parent.frame
        p.setFrameOrigin(NSPoint(x: pf.midX - size.width / 2, y: pf.midY - size.height / 2 + pf.height * 0.18))
        parent.addChildWindow(p, ordered: .above)
        p.makeKeyAndOrderFront(nil)
        panel = p
        // Click-outside-to-dismiss: any left click that isn't on the chooser closes it. A click ON a card
        // hits the panel (ev.window === p) so it does NOT dismiss — the card's own button action runs.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak p] ev in
            if ev.window !== p { onDismiss() }
            return ev
        }
    }

    /// Resize the panel to its content's height, keeping its top edge where it is.
    func fit(animated: Bool = true) {
        guard let p = panel, let content = p.contentView else { return }
        let h = content.fittingSize.height
        guard h > 0, abs(h - p.frame.height) > 0.5 else { return }
        var f = p.frame
        f.origin.y = f.maxY - h
        f.size.height = h
        p.setFrame(f, display: true, animate: animated)
    }

    /// Tear down the panel + click monitor. Safe to call repeatedly (idempotent).
    func dismiss() {
        if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
        if let panel { panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil }
    }
}

/// The borderless panel backing a chooser card. Esc (keyCode 53) cancels.
final class ChooserPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onCancel?() }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { onCancel?() } else { super.keyDown(with: event) }
    }
}
