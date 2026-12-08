import AppKit
import ScreenCaptureKit

/// A Melon window captured as it looks on screen, see-through glass included.
///
/// A capture of the window alone has nothing behind it, so its glass (what the desktop and the windows below show
/// through) comes out flat. Instead this captures the part of the screen the window covers, with everything under it
/// and nothing on top of it, and cuts out the window's own rounded shape: the corners measured from a capture of the
/// window alone, where outside the corners is fully transparent.
@available(macOS 14.0, *)
@MainActor
enum OnScreenWindowCapture {
    /// The content filter and the window's rectangle on its display (in points, top-left origin) for capturing what the
    /// window looks like on screen: the display, without the windows above this one (menus, tips, other apps' windows).
    static func onScreenFilter(for window: NSWindow) async throws -> (filter: SCContentFilter, rect: CGRect, scale: CGFloat) {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let winID = CGWindowID(window.windowNumber)
        guard let scWindow = content.windows.first(where: { $0.windowID == winID }) else { throw ScreenRecorder.RecorderError.windowNotFound }
        let screenNumber = (window.screen ?? NSScreen.main)?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
        guard let display = content.displays.first(where: { $0.displayID == screenNumber })
            ?? content.displays.first(where: { $0.frame.intersects(scWindow.frame) }) else { throw ScreenRecorder.RecorderError.displayNotFound }
        // What's in front of the window (front to back above it), as the window server orders them right now.
        let above = Set(((CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], winID) as? [[String: Any]]) ?? [])
            .compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value })
        let excluded = content.windows.filter { above.contains($0.windowID) }
        let filter = SCContentFilter(display: display, excludingWindows: excluded)
        let rect = scWindow.frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
            .intersection(CGRect(origin: .zero, size: display.frame.size))
        return (filter, rect, window.backingScaleFactor)
    }

    /// The window's corner radius in points, measured from a capture of it alone (outside its corners is clear).
    static func cornerRadius(of window: NSWindow) async -> CGFloat {
        let fallback: CGFloat = 16
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let scWindow = content.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else { return fallback }
        return await cornerRadius(of: scWindow, scale: window.backingScaleFactor)
    }

    /// The corner radius (points) of any on-screen window, measured the same way.
    static func cornerRadius(of scWindow: SCWindow, scale: CGFloat) async -> CGFloat {
        let fallback: CGFloat = 16
        let cfg = SCStreamConfiguration()
        cfg.width = Int(scWindow.frame.width * scale)
        cfg.height = Int(scWindow.frame.height * scale)
        cfg.ignoreShadowsSingleWindow = true
        cfg.backgroundColor = .clear
        cfg.showsCursor = false
        guard let img = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: scWindow),
                                                                    configuration: cfg) else { return fallback }
        // Along the top-left diagonal, the first pixel with anything in it: a circular corner of radius r starts at
        // d = r(1 − 1/√2) along it.
        let n = min(img.width, img.height, 400)
        guard n > 0, let data = alphaColumn(img, n: n) else { return fallback }
        guard let d = data.firstIndex(where: { $0 > 24 }), d > 0 else { return fallback }
        return CGFloat(d) / (1 - 1 / 2.0.squareRoot()) / scale
    }

    /// The alpha of the first `n` pixels along the image's top-left diagonal.
    private static func alphaColumn(_ img: CGImage, n: Int) -> [UInt8]? {
        let space = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n * 4, space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        // Draw the image's top-left n×n corner (CG's origin is bottom-left: shift it down by the rest of its height).
        ctx.draw(img, in: CGRect(x: 0, y: CGFloat(n - img.height), width: CGFloat(img.width), height: CGFloat(img.height)))
        guard let buf = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
        // Row 0 of the buffer is the TOP row.
        return (0..<n).map { i in buf[(i * n + i) * 4 + 3] }
    }

    /// A screenshot of a window on a see-through (Glass) background that IS see-through: the window's glass comes out
    /// semi-transparent (its tint at its real strength), the rest (sidebar text and icons, the page) opaque, the corners
    /// clear. Laid over anything, it shows through like the window does. nil when the window's background is opaque.
    ///
    /// macOS draws the glass from what's behind the window only on screen; a capture of the window alone has it flat
    /// and opaque. So the background is hidden for the moment of the capture (behind a still of the window, so nothing
    /// visibly changes) and the tint is laid back under it.
    static func translucentImage(of window: NSWindow) async -> CGImage? {
        guard let wc = window.windowController as? MainWindowController, let bg = wc.chromeBackground else { return nil }
        guard let tint = bg.translucentTint else {
            NSLog("[Melon] window screenshot: the background isn't see-through")
            return nil
        }
        guard
              let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let scWindow = content.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else { return nil }
        NSLog("%@", "[Melon] window screenshot: see-through, tint \(tint)")
        let scale = window.backingScaleFactor
        let radius = await cornerRadius(of: window)
        // A still of the window over it while its background is away.
        let cover = NSPanel(contentRect: window.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        cover.isOpaque = false
        cover.backgroundColor = .clear
        cover.hasShadow = false
        cover.ignoresMouseEvents = true
        if let still = try? await image(of: window) {
            let v = NSImageView(frame: NSRect(origin: .zero, size: window.frame.size))
            v.image = NSImage(cgImage: still, size: window.frame.size)
            v.imageScaling = .scaleAxesIndependently
            cover.contentView = v
            // Its own window just above (not a child: a window's capture includes its child windows).
            cover.level = window.level
            cover.order(.above, relativeTo: window.windowNumber)
        }
        let wasOpaque = window.isOpaque, wasColor = window.backgroundColor
        window.isOpaque = false
        window.backgroundColor = .clear
        bg.isHidden = true
        defer {
            bg.isHidden = false
            window.isOpaque = wasOpaque
            window.backgroundColor = wasColor
            cover.orderOut(nil)
        }
        // Let the window server show the window without it before capturing.
        try? await Task.sleep(for: .milliseconds(90))
        let cfg = SCStreamConfiguration()
        cfg.width = Int((scWindow.frame.width * scale).rounded())
        cfg.height = Int((scWindow.frame.height * scale).rounded())
        cfg.ignoreShadowsSingleWindow = true
        cfg.backgroundColor = .clear
        cfg.showsCursor = false
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        guard let fg = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: scWindow),
                                                                   configuration: cfg) else { return nil }
        let w = fg.width, h = fg.height
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        let r = radius * scale
        ctx.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: w, height: h), cornerWidth: r, cornerHeight: r, transform: nil))
        ctx.clip()
        // The glass: its tint at the strength it covers what's behind with, then everything on it.
        ctx.setFillColor(tint.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.draw(fg, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage()
    }

    /// The window as it looks on screen (see-through glass and all), with transparent rounded corners.
    static func image(of window: NSWindow) async throws -> CGImage {
        let (filter, rect, scale) = try await onScreenFilter(for: window)
        let radius = await cornerRadius(of: window)
        let cfg = SCStreamConfiguration()
        cfg.sourceRect = rect
        cfg.width = Int((rect.width * scale).rounded())
        cfg.height = Int((rect.height * scale).rounded())
        cfg.showsCursor = false
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        let shot = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        // Cut out the window's shape: transparent past its rounded corners.
        let w = shot.width, h = shot.height
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return shot }
        let r = radius * scale
        ctx.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: w, height: h), cornerWidth: r, cornerHeight: r, transform: nil))
        ctx.clip()
        ctx.draw(shot, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage() ?? shot
    }
}
