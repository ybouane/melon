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
        let hud = QuitHUD()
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
}

/// The notice in the middle of the screen while ⌘Q is held.
private final class QuitHUD {
    private let panel: NSPanel

    init() {
        let label = NSTextField(labelWithString: "Hold ⌘Q to Quit")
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
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 14
        blur.layer?.cornerCurve = .continuous
        blur.layer?.masksToBounds = true
        label.frame.origin = NSPoint(x: (size.width - label.frame.width) / 2, y: (size.height - label.frame.height) / 2)
        blur.addSubview(label)
        panel.contentView = blur
        panel.setAccessibilityLabel("Hold Command Q to quit")
    }

    func present() {
        let screen = NSApp.keyWindow?.screen ?? NSScreen.main
        if let f = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: f.midX - panel.frame.width / 2, y: f.midY - panel.frame.height / 2))
        }
        panel.alphaValue = 1
        panel.orderFrontRegardless()
        NSAccessibility.post(element: panel, notification: .announcementRequested,
                             userInfo: [.announcement: "Hold Command Q to quit", .priority: NSAccessibilityPriorityLevel.high.rawValue])
    }

    func close() { panel.orderOut(nil) }

    func dismiss(after delay: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [panel] in
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = A11y.reduceMotion ? 0 : 0.25
                panel.animator().alphaValue = 0
            }, completionHandler: { panel.orderOut(nil) })
        }
    }
}
