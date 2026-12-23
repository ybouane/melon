import AppKit

/// Hosts an extension action popup (a Chromium WebContents NSView from the engine) in a borderless child
/// window — NOT an NSPopover. An NSPopover puts its content in a private `_NSPopoverWindow` that Chromium's
/// RenderWidgetHostView never attaches a compositor surface to, so the popup renders BLANK. A real
/// borderless window (what Chrome/Arc use for the action popup) gives the WebContents a stable window so it
/// paints. Auto-sizes to the popup's reported content size, dismisses on outside click / Escape, and
/// releases the popup WebContents on close.
@MainActor
final class ExtensionPopupWindow: NSObject, NSWindowDelegate {
    static let shared = ExtensionPopupWindow()
    /// The popup's corner radius — applied to BOTH the container and the hosted web view so they share one
    /// rounded edge (Chrome's action-popup bubble radius).
    static let cornerRadius: CGFloat = 12

    private var panel: KeyPanel?
    private var onClose: (() -> Void)?
    private var sizeObserver: NSObjectProtocol?
    private var clickMonitors: [Any] = []
    private var activationObserver: NSObjectProtocol?
    private var anchor: NSPoint = .zero
    /// When true, the popover stays open through outside-clicks AND resign-key — set while the user is
    /// inspecting the popup (its DevTools window steals focus + generates clicks that would dismiss it).
    private var pinnedOpen = false

    /// Pin the live popover open (called when the user inspects it) so it and its DevTools target survive.
    func pinOpenForInspect() { pinnedOpen = true }
    static func pinOpenForInspect() { shared.pinOpenForInspect() }
    /// The inspected popup's DevTools closed: stop pinning and restore dismiss-on-blur. If the popover is
    /// already unfocused (DevTools/main window has key), dismiss it now — it has "lost focus".
    func unpinAfterInspect() {
        pinnedOpen = false
        if panel != nil, panel?.isKeyWindow != true { close() }
    }
    static func unpinAfterInspect() { shared.unpinAfterInspect() }

    /// Show `view` anchored just below `anchorScreenPoint` (a screen-coords point, e.g. the click).
    static func show(_ view: NSView, anchorScreenPoint: NSPoint, onClose: @escaping () -> Void) {
        shared.present(view, anchor: anchorScreenPoint, onClose: onClose)
    }
    static func dismiss() { shared.close() }

    private func present(_ view: NSView, anchor: NSPoint, onClose: @escaping () -> Void) {
        close()
        pinnedOpen = false   // a fresh popover starts unpinned
        self.onClose = onClose
        self.anchor = anchor
        let pref = EngineBridge.shared.engine?.extensionPopupPreferredSize?() ?? .zero
        let size = (pref.width > 1 && pref.height > 1) ? pref : NSSize(width: 360, height: 420)

        let p = KeyPanel(contentRect: NSRect(origin: .zero, size: size),
                         styleMask: [.borderless], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .popUpMenu
        p.hidesOnDeactivate = false   // stays up beside a system dialog; going to another app closes it (below)
        p.hasShadow = true
        // Transparent PANEL so only the rounded container shows — the panel was opaque white (square), so
        // its corners peeked out behind the rounded container as a mismatched "outer square / inner radius".
        // The white container below still backs any transparent popup pixels; the shadow follows its shape.
        p.isOpaque = false
        p.backgroundColor = .clear
        p.delegate = self

        let container = NSView(frame: NSRect(origin: .zero, size: size))
        container.wantsLayer = true
        container.layer?.cornerRadius = Self.cornerRadius
        container.layer?.masksToBounds = true
        container.layer?.backgroundColor = NSColor.white.cgColor
        view.frame = container.bounds
        view.autoresizingMask = [.width, .height]
        // Clip the Chromium WebContents surface to the SAME rounded rect as the container. Without this the
        // compositor layer paints a square, so the container's rounded white backing peeks out at each
        // corner — reading as a second, mismatched "inner" radius. Rounding the web view's own layer makes
        // its corners flush with the container so there's a single, consistent popup radius.
        view.wantsLayer = true
        view.layer?.cornerRadius = Self.cornerRadius
        view.layer?.masksToBounds = true
        container.addSubview(view)
        p.contentView = container

        position(p, size: size)
        p.makeKeyAndOrderFront(nil)
        // Re-assert visibility so the WebContents attaches a surface + paints in the new window. Done now
        // AND on the next runloop ticks — the surface attaches once the view is really on-screen, and a
        // single early call sometimes lands before that (→ a blank popup until the user moused over it).
        let reassert: () -> Void = { _ = EngineBridge.shared.engine?.presentExtensionPopupContents?() }
        reassert()
        DispatchQueue.main.async(execute: reassert)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08, execute: reassert)

        // Grow/shrink to the renderer's reported content size.
        sizeObserver = NotificationCenter.default.addObserver(
            forName: .melonExtensionPopupResized, object: nil, queue: .main) { [weak self] note in
            Task { @MainActor in
                guard let self, let w = note.userInfo?["width"] as? CGFloat,
                      let h = note.userInfo?["height"] as? CGFloat, w > 1, h > 1 else { return }
                self.resize(to: NSSize(width: w, height: h))
            }
        }
        // Dismiss on a click outside the panel, or on going to another app — UNLESS the
        // popover is pinned open for inspection (its DevTools window is a separate window the user clicks).
        // The monitors capture THIS panel and only close if it's still the current one: re-opening the popup
        // replaces `panel`, and a stale monitor's queued (async) close would otherwise tear down the NEW
        // popup's WebContents → "GPU state invalid" crash.
        let myPanel = p
        clickMonitors.append(NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] e in
            if e.window !== myPanel { Task { @MainActor in guard let self, self.panel === myPanel, !self.pinnedOpen else { return }; self.close() } }
            return e
        } as Any)
        // Another app in front closes it. A system agent's dialog doesn't (the Touch ID or password prompt a popup's own
        // action asks for, a password manager's pairing code): closing the popup there would lose what it was doing.
        activationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] n in
            let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            guard app?.activationPolicy == .regular, app != NSRunningApplication.current else { return }
            MainActor.assumeIsolated {
                guard let self, self.panel === myPanel, !self.pinnedOpen else { return }
                self.close()
            }
        }
        self.panel = p
    }

    private func position(_ p: NSPanel, size: NSSize) {
        // Anchor the window's TOP edge just below the click, right edge near the click (drops down-left,
        // like a menu). Clamp into the screen.
        let screen = NSScreen.screens.first(where: { $0.frame.contains(anchor) }) ?? NSScreen.main
        var x = anchor.x - size.width - 12   // sit 12px left of the anchor (tab top-right)
        var y = anchor.y - size.height - 6
        if let vis = screen?.visibleFrame {
            x = min(max(x, vis.minX + 6), vis.maxX - size.width - 6)
            y = max(y, vis.minY + 6)
        }
        p.setFrame(NSRect(x: x, y: y, width: size.width, height: size.height), display: true)
    }

    private func resize(to size: NSSize) {
        guard let p = panel else { return }
        position(p, size: size)
        // The engine already set the web view's frame to the reported size, and the container's autoresizing mask then
        // applied the window's size DELTA on top of it — leaving the view out of step with the panel (the page painted
        // only its first, smaller frame). Pin the view to the panel's bounds so the renderer lays out at exactly the
        // window's size, then re-attach the surface.
        if let content = p.contentView, let web = content.subviews.first {
            web.frame = content.bounds
            DispatchQueue.main.async { _ = EngineBridge.shared.engine?.presentExtensionPopupContents?() }
        }
    }

    private func close() {
        guard panel != nil else { return }
        clickMonitors.forEach { NSEvent.removeMonitor($0) }
        clickMonitors.removeAll()
        if let o = activationObserver { NSWorkspace.shared.notificationCenter.removeObserver(o); activationObserver = nil }
        if let o = sizeObserver { NotificationCenter.default.removeObserver(o); sizeObserver = nil }
        panel?.orderOut(nil)
        panel = nil
        let cb = onClose; onClose = nil
        cb?()
    }

    /// Closes when another of Melon's windows takes the keyboard. Focus going outside Melon is the activation observer's
    /// business: a system dialog keeps the popup.
    func windowDidResignKey(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in   // once the new key window is in place
            MainActor.assumeIsolated {
                guard let self, let panel = self.panel, !self.pinnedOpen, NSApp.isActive,
                      let key = NSApp.keyWindow, key !== panel else { return }
                self.close()
            }
        }
    }

    /// A borderless panel that can still become key (so it receives keyboard + Escape).
    final class KeyPanel: NSPanel {
        override var canBecomeKey: Bool { true }
        override func cancelOperation(_ sender: Any?) { ExtensionPopupWindow.dismiss() }
    }
}
