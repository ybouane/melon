import AppKit

/// The dimming layer behind a modal overlay (command bar, Peek, file picker, studio). It lives inside the window it dims,
/// on top of the content view, so the window's own rounded corners clip it. A dim drawn by a full-size child window is a
/// plain rectangle and spills past those corners.
@MainActor
final class WindowScrim: NSView {
    private var onClick: (() -> Void)?

    /// Dims `window`'s content. Clicking the dim calls `onClick`.
    @discardableResult
    static func show(over window: NSWindow, alpha: CGFloat, animated: Bool = true, onClick: (() -> Void)? = nil) -> WindowScrim? {
        guard let content = window.contentView else { return nil }
        let v = WindowScrim(frame: content.bounds)
        v.autoresizingMask = [.width, .height]
        v.wantsLayer = true
        v.layer?.backgroundColor = NSColor.black.withAlphaComponent(alpha).cgColor
        v.onClick = onClick
        content.addSubview(v, positioned: .above, relativeTo: nil)
        if animated, !A11y.reduceMotion {
            v.alphaValue = 0
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                v.animator().alphaValue = 1
            }
        }
        return v
    }

    func remove(animated: Bool = true) {
        onClick = nil
        guard animated, !A11y.reduceMotion, superview != nil else { removeFromSuperview(); return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            animator().alphaValue = 0
        }, completionHandler: { MainActor.assumeIsolated { self.removeFromSuperview() } })
    }

    // The page underneath must not react to the pointer while it's dimmed.
    override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
    override func mouseDown(with event: NSEvent) { onClick?() }
    override func rightMouseDown(with event: NSEvent) {}
    override func scrollWheel(with event: NSEvent) {}
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }
}
