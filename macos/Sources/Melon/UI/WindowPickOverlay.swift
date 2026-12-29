import AppKit

/// An on-screen window that a screenshot can be taken of.
struct PickableWindow {
    let id: CGWindowID
    /// On the desktop in Core Graphics coordinates (top-left origin of the main display), in points.
    let frame: CGRect
    let owner: String
    let title: String
    let pid: pid_t

    var label: String { title.isEmpty || title == owner ? owner : "\(owner) — \(title)" }
}

/// "Click a window to capture it", like macOS's own screenshot tool (⇧⌘4, then Space): every screen is dimmed, the window
/// under the pointer is lit up with its name, a click picks it, Return takes Melon's own window, Esc cancels.
@MainActor
final class WindowPickOverlay {
    private var panels: [PickPanel] = []
    private var hovered: PickableWindow?
    private var windows: [PickableWindow] = []
    private var onDone: ((PickableWindow?) -> Void)?
    private var mouseMonitor: Any?
    /// The window Return picks (Melon's own, the one the person started from).
    private let defaultWindowID: CGWindowID?

    init(defaultWindowID: CGWindowID?) { self.defaultWindowID = defaultWindowID }

    /// The windows a person would call windows: normal layer, visible, not a sliver, not ours (the overlay).
    static func pickableWindows(excluding skip: Set<CGWindowID> = []) -> [PickableWindow] {
        let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        var out: [PickableWindow] = []
        for d in info {
            guard let num = (d[kCGWindowNumber as String] as? NSNumber)?.uint32Value, !skip.contains(num),
                  (d[kCGWindowLayer as String] as? Int) == 0,
                  ((d[kCGWindowAlpha as String] as? Double) ?? 1) > 0.05,
                  let b = d[kCGWindowBounds as String] as? NSDictionary,
                  let r = CGRect(dictionaryRepresentation: b), r.width >= 40, r.height >= 40 else { continue }
            let pid = (d[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            out.append(PickableWindow(id: num, frame: r, owner: d[kCGWindowOwnerName as String] as? String ?? "",
                                      title: d[kCGWindowName as String] as? String ?? "", pid: pid))
        }
        return out   // front to back
    }

    /// Show the picker; `done` gets the chosen window, or nil when cancelled.
    func begin(done: @escaping (PickableWindow?) -> Void) {
        onDone = done
        let skip = Set(NSApp.windows.filter { $0 is PickPanel }.map { CGWindowID($0.windowNumber) })
        windows = Self.pickableWindows(excluding: skip)
        for screen in NSScreen.screens {
            let p = PickPanel(screen: screen)
            p.pick = self
            p.setFrame(screen.frame, display: false)
            panels.append(p)
        }
        // The overlay's own windows must not be offered.
        let own = Set(panels.map { CGWindowID($0.windowNumber) })
        windows.removeAll { own.contains($0.id) }
        for p in panels { p.orderFrontRegardless() }
        // The panel under the pointer takes the keys (Esc / Return).
        let mouse = NSEvent.mouseLocation
        let key = panels.first { $0.frame.contains(mouse) } ?? panels.first
        key?.makeKeyAndOrderFront(nil)
        NSCursor.pointingHand.push()
        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] _ in
            Task { @MainActor in self?.update() }
        }
        update()
    }

    /// The window under `point` (AppKit screen coordinates), front to back.
    private func window(at point: NSPoint) -> PickableWindow? {
        let primaryH = NSScreen.screens.first?.frame.height ?? 0
        let cg = CGPoint(x: point.x, y: primaryH - point.y)
        return windows.first { $0.frame.contains(cg) }
    }

    fileprivate func update() {
        let w = window(at: NSEvent.mouseLocation)
        guard w?.id != hovered?.id else { return }
        hovered = w
        for p in panels { p.pickView.hovered = hovered.map { appKitRect($0.frame) }; p.pickView.label = hovered?.label }
    }

    /// A Core Graphics desktop rectangle in AppKit screen coordinates.
    private func appKitRect(_ r: CGRect) -> CGRect {
        let primaryH = NSScreen.screens.first?.frame.height ?? 0
        return CGRect(x: r.minX, y: primaryH - r.maxY, width: r.width, height: r.height)
    }

    fileprivate func click() { finish(hovered) }
    fileprivate func returnKey() { finish(windows.first { $0.id == defaultWindowID } ?? hovered) }
    fileprivate func cancel() { finish(nil) }

    private func finish(_ w: PickableWindow?) {
        guard let cb = onDone else { return }
        onDone = nil
        if let m = mouseMonitor { NSEvent.removeMonitor(m); mouseMonitor = nil }
        NSCursor.pop()
        for p in panels { p.orderOut(nil) }
        panels.removeAll()
        cb(w)
    }
}

/// One screen's overlay.
private final class PickPanel: NSPanel {
    weak var pick: WindowPickOverlay?
    let pickView: PickView

    init(screen: NSScreen) {
        pickView = PickView(frame: NSRect(origin: .zero, size: screen.frame.size))
        super.init(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .screenSaver
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        ignoresMouseEvents = false
        acceptsMouseMovedEvents = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        contentView = pickView
        pickView.owner = self
    }
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { Task { @MainActor in pick?.cancel() } }
}

private final class PickView: NSView {
    weak var owner: PickPanel?
    /// The hovered window, in AppKit screen coordinates.
    var hovered: CGRect? { didSet { needsDisplay = true } }
    var label: String? { didSet { needsDisplay = true } }
    private var area: NSTrackingArea?

    override var acceptsFirstResponder: Bool { true }
    override func viewDidMoveToWindow() { window?.makeFirstResponder(self) }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let a = area { removeTrackingArea(a) }
        let a = NSTrackingArea(rect: bounds, options: [.mouseMoved, .activeAlways, .inVisibleRect, .mouseEnteredAndExited], owner: self)
        addTrackingArea(a)
        area = a
    }
    override func mouseMoved(with event: NSEvent) { Task { @MainActor in owner?.pick?.update() } }
    override func mouseEntered(with event: NSEvent) { Task { @MainActor in owner?.pick?.update() } }
    override func mouseDown(with event: NSEvent) { Task { @MainActor in owner?.pick?.click() } }
    override func rightMouseDown(with event: NSEvent) { Task { @MainActor in owner?.pick?.cancel() } }
    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 53: Task { @MainActor in owner?.pick?.cancel() }          // Esc
        case 36, 76: Task { @MainActor in owner?.pick?.returnKey() }   // Return / Enter
        default: super.keyDown(with: event)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext, let screenFrame = window?.frame else { return }
        NSColor.black.withAlphaComponent(0.30).setFill()
        bounds.fill()
        // The hovered window in this screen's own coordinates.
        guard let h = hovered?.offsetBy(dx: -screenFrame.minX, dy: -screenFrame.minY), h.intersects(bounds) else {
            drawHint()
            return
        }
        ctx.setBlendMode(.clear); ctx.fill(h); ctx.setBlendMode(.normal)
        let tint = NSColor.systemBlue
        tint.withAlphaComponent(0.20).setFill(); h.fill()
        tint.setStroke()
        let path = NSBezierPath(roundedRect: h.insetBy(dx: 1.5, dy: 1.5), xRadius: 8, yRadius: 8)
        path.lineWidth = 3; path.stroke()
        guard let label, !label.isEmpty else { return }
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white]
        let text = label.count > 70 ? String(label.prefix(69)) + "…" : label
        let sz = (text as NSString).size(withAttributes: attrs)
        let pill = NSRect(x: min(max(h.midX - (sz.width + 20) / 2, 6), bounds.maxX - sz.width - 26),
                          y: min(max(h.midY - 12, 6), bounds.maxY - 30), width: sz.width + 20, height: 24)
        NSColor.black.withAlphaComponent(0.78).setFill()
        NSBezierPath(roundedRect: pill, xRadius: 12, yRadius: 12).fill()
        (text as NSString).draw(at: NSPoint(x: pill.minX + 10, y: pill.minY + 5), withAttributes: attrs)
    }

    private func drawHint() {
        let hint = t("Click a window to capture it   ·   Return: this Melon window   ·   Esc: cancel")
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: NSColor.white]
        let sz = (hint as NSString).size(withAttributes: attrs)
        let box = NSRect(x: bounds.midX - sz.width / 2 - 14, y: bounds.maxY - 90, width: sz.width + 28, height: 32)
        NSColor.black.withAlphaComponent(0.7).setFill()
        NSBezierPath(roundedRect: box, xRadius: 10, yRadius: 10).fill()
        (hint as NSString).draw(at: NSPoint(x: box.minX + 14, y: box.minY + 8), withAttributes: attrs)
    }
}
