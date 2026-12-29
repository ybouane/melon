import AppKit

/// Chrome's "Warn Before Quitting": ⌘Q has to be held for a moment, so a stray press (⌘W, ⌘Tab, a mistyped ⌘A)
/// doesn't close every window. Releasing early cancels. Choosing Quit Melon with the mouse, the Dock's Quit, logout and
/// Restart to Update still quit at once. The Melon menu's "Warn Before Quitting (⌘Q)" turns it off.
@MainActor
enum QuitConfirm {
    private static let key = "warnBeforeQuitting"
    /// How long ⌘Q is held before Melon quits.
    private static let hold: TimeInterval = 1.0

    static var enabled: Bool {
        get { UserDefaults.standard.object(forKey: key) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }

    /// The Quit Melon menu item's action.
    static func quit() {
        guard enabled, let ev = NSApp.currentEvent, ev.type == .keyDown,
              ev.charactersIgnoringModifiers?.lowercased() == "q" else {
            NSApp.terminate(nil)
            return
        }
        let hud = NoticeHUD()
        hud.present()
        let deadline = Date().addingTimeInterval(hold)
        // Watch the keys until ⌘Q is let go or held long enough (key repeats are swallowed here).
        while true {
            guard let e = NSApp.nextEvent(matching: [.keyUp, .keyDown, .flagsChanged], until: deadline,
                                          inMode: .eventTracking, dequeue: true) else {
                hud.close()
                NSApp.terminate(nil)
                return
            }
            if e.type == .keyUp, e.charactersIgnoringModifiers?.lowercased() == "q" { break }
            if e.type == .flagsChanged, !e.modifierFlags.contains(.command) { break }
        }
        hud.dismiss(after: 1.2)
    }

    /// Dev: `--melon-test-quithud` shows the notice for a few seconds without quitting (screenshots).
    static func showTestHUD(for seconds: TimeInterval = 6) {
        let hud = NoticeHUD()
        hud.present()
        hud.dismiss(after: seconds)
        NSLog("[Melon] test quit HUD shown, window %d", hud.windowNumber)
    }
}

/// A notice in the middle of the screen: while ⌘Q is held, and as a page goes full screen.
@MainActor
final class NoticeHUD {
    private let panel: NSPanel
    private let spoken: String

    init(_ text: String = t("Hold ⌘Q to Quit"), spoken: String = t("Hold Command Q to quit")) {
        self.spoken = spoken
        let label = NSTextField(labelWithString: text)
        label.font = .systemFont(ofSize: 20, weight: .semibold)
        label.textColor = .labelColor
        label.sizeToFit()
        let size = NSSize(width: label.frame.width + 56, height: 64)
        panel = NSPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .transient]
        let blur = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        // The rounded shape goes in the effect view's mask image, not a layer corner radius: the window server
        // draws a behind-window blur (and the window's shadow) from the mask, so with a layer radius the glass was
        // clipped but its shadow stayed a square.
        blur.maskImage = Self.roundedMask(radius: 14)
        label.frame.origin = NSPoint(x: (size.width - label.frame.width) / 2, y: (size.height - label.frame.height) / 2)
        blur.addSubview(label)
        panel.contentView = blur
        panel.setAccessibilityLabel(spoken)
    }

    /// A stretchable rounded rectangle (continuous corners) for an effect view's mask.
    private static func roundedMask(radius r: CGFloat) -> NSImage {
        let edge = r * 2 + 1
        let image = NSImage(size: NSSize(width: edge, height: edge), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
        image.resizingMode = .stretch
        return image
    }

    func present() {
        let screen = NSApp.keyWindow?.screen ?? NSScreen.main
        if let f = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: f.midX - panel.frame.width / 2, y: f.midY - panel.frame.height / 2))
        }
        panel.alphaValue = 1
        panel.orderFrontRegardless()
        panel.invalidateShadow()
        NSAccessibility.post(element: panel, notification: .announcementRequested,
                             userInfo: [.announcement: spoken, .priority: NSAccessibilityPriorityLevel.high.rawValue])
    }

    func close() { panel.orderOut(nil) }

    var windowNumber: Int { panel.windowNumber }

    func dismiss(after delay: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [panel] in
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = A11y.reduceMotion ? 0 : 0.25
                panel.animator().alphaValue = 0
            }, completionHandler: { panel.orderOut(nil) })
        }
    }
}
