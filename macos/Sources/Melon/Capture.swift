import AppKit
import WebKit

/// Dev-only self-capture: the app renders its OWN window to a PNG (no Screen-Recording permission
/// needed, unlike `screencapture`). Triggered by `kill -USR1 <pid>`, so the build/iterate loop can
/// snapshot the real UI. Composites the active WKWebView (which doesn't appear in cacheDisplay)
/// over the chrome so pages show too.
enum WindowCapture {
    static func capture(to path: String) {
        png { data in
            guard let data else { return }
            do { try data.write(to: URL(fileURLWithPath: path)); NSLog("%@", "[Melon] captured \(path) (\(data.count) bytes)") }
            catch { NSLog("%@", "[Melon] capture write failed: \(error.localizedDescription)") }
        }
    }

    /// The window (the key browser window when given, else the first large one) as PNG data; nil when there's none.
    static func png(of target: NSWindow? = nil, _ done: @escaping (Data?) -> Void) {
        guard let window = target ?? NSApp.windows.first(where: { $0.contentView != nil && $0.frame.width > 200 }),
              let content = window.contentView else {
            NSLog("[Melon] capture: no window"); done(nil); return
        }
        let bounds = content.bounds
        guard let base = content.bitmapImageRepForCachingDisplay(in: bounds) else {
            NSLog("[Melon] capture: no base rep"); done(nil); return
        }
        content.cacheDisplay(in: bounds, to: base)

        // Chromium engine panes: cacheDisplay can't grab their GPU surface, so composite the
        // engine's compositor read-back PNG over each pane card.
        // Hidden panes (other tabs kept mounted) are skipped, or their page would be drawn over the visible one.
        var engineShots: [(NSImage, NSRect, CGFloat)] = []
        func collectEngine(_ v: NSView) {
            if v.isHidden { return }
            if let pane = v as? PaneView {
                // capture() always runs on the main thread; PaneView/EngineBridge are @MainActor.
                if let shot = MainActor.assumeIsolated({ pane.engineSnapshot(in: content) }) {
                    engineShots.append(shot)
                }
            }
            v.subviews.forEach(collectEngine)
        }
        collectEngine(content)

        var overlays: [(NSImage, NSRect)] = []
        for child in window.childWindows ?? [] {
            guard let cv = child.contentView, let rep = cv.bitmapImageRepForCachingDisplay(in: cv.bounds) else { continue }
            cv.cacheDisplay(in: cv.bounds, to: rep)
            let img = NSImage(size: cv.bounds.size); img.addRepresentation(rep)
            let originInWindow = window.convertPoint(fromScreen: child.frame.origin)
            overlays.append((img, NSRect(origin: originInWindow, size: cv.bounds.size)))
        }

        // Write exactly once: when the web snapshot returns, or after a timeout (chrome only).
        var wrote = false
        func finish(_ web: NSImage?, _ frame: NSRect) {
            if wrote { return }; wrote = true
            done(compose(base: base, web: web, webFrame: frame, engineShots: engineShots, overlays: overlays, size: bounds.size))
        }
        // Engine panes render synchronously (no WKWebView) → write immediately.
        if !engineShots.isEmpty { finish(nil, .zero); return }

        if let webTab = findWebView(content) {
            let frame = webTab.convert(webTab.bounds, to: content)
            let cfg = WKSnapshotConfiguration()
            cfg.rect = webTab.bounds
            cfg.afterScreenUpdates = true
            webTab.takeSnapshot(with: cfg) { snap, err in
                if let err { NSLog("%@", "[Melon] snapshot error: \(err.localizedDescription)") }
                finish(snap, frame)
            }
            // Guarantee a write even if the snapshot never completes.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { finish(nil, frame) }
        } else {
            finish(nil, .zero)
        }
    }

    private static func compose(base: NSBitmapImageRep, web: NSImage?, webFrame: NSRect,
                                engineShots: [(NSImage, NSRect, CGFloat)] = [],
                                overlays: [(NSImage, NSRect)], size: NSSize) -> Data? {
        let out = NSImage(size: size)
        out.lockFocus()
        base.draw(in: NSRect(origin: .zero, size: size))
        web?.draw(in: webFrame)
        // Clipped to the card's rounded corners, as the card's layer clips the live page.
        for (img, rect, radius) in engineShots {
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).addClip()
            img.draw(in: rect)
            NSGraphicsContext.restoreGraphicsState()
        }
        for (img, rect) in overlays { img.draw(in: rect) }
        out.unlockFocus()
        guard let tiff = out.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    private static func findWebView(_ view: NSView) -> WKWebView? {
        if let w = view as? WKWebView { return w }
        for sub in view.subviews { if let w = findWebView(sub) { return w } }
        return nil
    }
}
