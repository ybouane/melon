import AppKit

/// While a Glass window is recorded with real transparency, its glass moves out of the window into a borderless window
/// just behind it: the same frame, rounded corners, material and tint. On screen nothing changes, but the window itself
/// is see-through where the glass was, so a capture of the window alone carries the glass as alpha.
///
/// The backdrop is its own window ordered directly below the browser window, not a child (a window's capture includes
/// its child windows); it follows the window's moves, resizes and ordering by observation.
@MainActor
final class GlassRecordingBackdrop {
    private weak var window: NSWindow?
    private weak var background: ChromeBackgroundView?
    private let panel: NSPanel
    private let surface: ChromeBackgroundView
    private var observers: [NSObjectProtocol] = []
    private var saved: (opaque: Bool, color: NSColor?)?

    /// A backdrop for `window` showing `background`'s look with corners of `radius` points. nil when the background
    /// has no look to copy.
    init?(window: NSWindow, background: ChromeBackgroundView, radius: CGFloat) {
        guard let look = background.lastLook else { return nil }
        self.window = window
        self.background = background
        panel = NSPanel(contentRect: window.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        // The browser window keeps its own shadow (the window server shapes it by the window, the same as before).
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .none
        panel.level = window.level
        panel.appearance = window.appearance
        surface = ChromeBackgroundView(frame: NSRect(origin: .zero, size: window.frame.size))
        // Never key, so its Liquid Glass leaves the tint off: the background lays the tint on as a layer instead, as it
        // does for an inactive browser window.
        surface.autoresizingMask = [.width, .height]
        surface.apply(hex: look.hex, hex2: look.hex2, background: look.background, animated: false)
        surface.setCornerRadius(radius)
        panel.contentView = surface
    }

    /// Show the backdrop behind the window, then take the glass out of the window. Waits for the window server to show
    /// the backdrop first, so the glass never blinks.
    func engage() async {
        guard let window, let background else { return }
        panel.setFrame(window.frame, display: true)
        panel.order(.below, relativeTo: window.windowNumber)
        observe(window)
        try? await Task.sleep(for: .milliseconds(80))
        saved = (window.isOpaque, window.backgroundColor)
        background.mirror = surface
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        background.isHidden = true
        CATransaction.commit()
        window.isOpaque = false
        // Not fully clear: a fully transparent pixel lets clicks through to what's behind, so the sidebar's empty parts
        // would stop working while recording. One step of alpha is invisible and keeps them.
        window.backgroundColor = Self.almostClear
    }
    private static let almostClear = NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 1.0 / 255)

    /// Put the glass back in the window and remove the backdrop.
    func restore() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        if let background {
            if background.mirror === surface { background.mirror = nil }
            background.isHidden = false
        }
        // Unless the window changed its background meanwhile (a Space switch to an opaque one sets its own).
        if let window, let saved, window.backgroundColor == Self.almostClear {
            window.isOpaque = saved.opaque
            window.backgroundColor = saved.color
        }
        saved = nil
        // After the window has drawn its glass again.
        let panel = panel
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { panel.orderOut(nil) }
    }

    private func observe(_ window: NSWindow) {
        let nc = NotificationCenter.default
        let follow: [Notification.Name] = [NSWindow.didMoveNotification, NSWindow.didResizeNotification,
                                           NSWindow.didEndLiveResizeNotification]
        for name in follow {
            observers.append(nc.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.sync() }
            })
        }
        // Ordering: the window coming forward (a click, activation) leaves the backdrop behind other windows.
        let reorder: [(Notification.Name, Any?)] = [
            (NSWindow.didBecomeKeyNotification, window), (NSWindow.didBecomeMainNotification, window),
            (NSWindow.didChangeOcclusionStateNotification, window), (NSWindow.didChangeScreenNotification, window),
            (NSApplication.didBecomeActiveNotification, nil),
        ]
        for (name, object) in reorder {
            observers.append(nc.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.sync(reorder: true) }
            })
        }
        observers.append(nc.addObserver(forName: NSWindow.willMiniaturizeNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.panel.orderOut(nil) }
        })
        observers.append(nc.addObserver(forName: NSWindow.didDeminiaturizeNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.sync(reorder: true) }
        })
    }

    private func sync(reorder: Bool = false) {
        guard let window, !window.isMiniaturized else { return }
        if panel.frame != window.frame { panel.setFrame(window.frame, display: true) }
        if reorder || !panel.isVisible {
            panel.level = window.level
            panel.order(.below, relativeTo: window.windowNumber)
        }
    }
}

