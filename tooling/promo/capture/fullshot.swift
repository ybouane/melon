import AppKit
import ScreenCaptureKit

// Full-display screenshots of Melon over a real wallpaper, for the design review.
//
//   audit-fullshot backdrop <image>   A borderless window covering the main display with <image> (aspect-fill). The harness
//                                     brings Melon in front of it, so translucent chrome blurs this wallpaper and nothing else.
//   audit-fullshot capture <out.png> [image]
//                                     Captures the whole main display with ScreenCaptureKit, excluding every app but Melon and
//                                     the backdrop, so other apps and the Dock never reach the image. The menu bar is drawn by
//                                     the system, not an app, so its band is repainted from the same wallpaper [image].
//
// Use Apple's built-in wallpapers (/System/Library/Desktop Pictures/*.heic), not the user's own.

let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 2 || (args.count == 3 && args[0] == "capture") else {
    FileHandle.standardError.write("usage: audit-fullshot backdrop <image> | capture <out.png> [image]\n".data(using: .utf8)!)
    exit(2)
}

final class ImageView: NSView {
    let image: NSImage
    init(frame: NSRect, image: NSImage) { self.image = image; super.init(frame: frame) }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ r: NSRect) {
        // Aspect-fill, centered, like the desktop does.
        let s = max(bounds.width / image.size.width, bounds.height / image.size.height)
        let w = image.size.width * s, h = image.size.height * s
        image.draw(in: NSRect(x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, width: w, height: h))
    }
}

func runBackdrop(_ path: String) {
    guard let image = NSImage(contentsOfFile: path) else {
        FileHandle.standardError.write("can't read \(path)\n".data(using: .utf8)!)
        exit(1)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let frame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let win = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    win.title = "audit-fullshot backdrop"
    win.contentView = ImageView(frame: NSRect(origin: .zero, size: frame.size), image: image)
    win.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) + 1)   // under every app window
    win.ignoresMouseEvents = true
    win.collectionBehavior = [.canJoinAllSpaces, .stationary]
    win.orderFrontRegardless()
    app.run()
}

/// Draws `image` aspect-filled over the menu bar band of a display-sized capture, the same way the backdrop lays it out.
func coverMenuBar(_ shot: CGImage, wallpaper path: String?) -> CGImage {
    guard let path, let wall = NSImage(contentsOfFile: path)?.cgImage(forProposedRect: nil, context: nil, hints: nil),
          let screen = NSScreen.main else { return shot }
    let scale = CGFloat(shot.width) / screen.frame.width
    let band = (screen.frame.maxY - screen.visibleFrame.maxY) * scale
    guard band > 0, let ctx = CGContext(data: nil, width: shot.width, height: shot.height, bitsPerComponent: 8, bytesPerRow: 0,
                                        space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return shot }
    let W = CGFloat(shot.width), H = CGFloat(shot.height)
    ctx.draw(shot, in: CGRect(x: 0, y: 0, width: W, height: H))
    let s = max(W / CGFloat(wall.width), H / CGFloat(wall.height))
    let w = CGFloat(wall.width) * s, h = CGFloat(wall.height) * s
    ctx.clip(to: CGRect(x: 0, y: H - band, width: W, height: band))   // CG's origin is bottom-left: the band is on top
    ctx.draw(wall, in: CGRect(x: (W - w) / 2, y: (H - h) / 2, width: w, height: h))
    return ctx.makeImage() ?? shot
}

func runCapture(_ out: String, wallpaper: String?) async {
    // Park the cursor over the wallpaper on the right, away from the window and the corners, so no tooltip or hover state
    // from an earlier click ends up in the shot. It only moves; nothing is clicked.
    if let screen = NSScreen.main {
        CGWarpMouseCursorPosition(CGPoint(x: screen.frame.width - 160, y: screen.frame.height / 2))
        try? await Task.sleep(nanoseconds: 900_000_000)
    }
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
            throw NSError(domain: "fullshot", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"])
        }
        // Melon's windows (main window, panels, popovers, menus it owns) plus the backdrop. Nothing else.
        // FULLSHOT_APP names another process to capture instead (a material test harness, say).
        let appName = ProcessInfo.processInfo.environment["FULLSHOT_APP"] ?? "Melon"
        let onlyPid = ProcessInfo.processInfo.environment["FULLSHOT_PID"].flatMap { Int32($0) }
        let windows = content.windows.filter { w in
            let app = w.owningApplication
            if (w.title ?? "") == "audit-fullshot backdrop" { return true }
            if let onlyPid { return app?.processID == onlyPid }
            return app?.applicationName == appName || (appName == "Melon" && app?.bundleIdentifier == "surf.melon.browser")
        }
        guard windows.contains(where: { $0.owningApplication?.applicationName == appName && (onlyPid == nil || $0.owningApplication?.processID == onlyPid) }) else {
            throw NSError(domain: "fullshot", code: 2, userInfo: [NSLocalizedDescriptionKey: "no \(appName) window on screen"])
        }
        // Behind-window blur (NSVisualEffectView) is composited by the WindowServer from what is really underneath, and
        // an include-only filter gets the material's flat fallback instead. Excluding every other app keeps that
        // compositing: the result is the real screen with only Melon, the backdrop and the system shell left.
        let keep = Set(windows.compactMap { $0.owningApplication?.processID })
        let others = content.applications.filter { !keep.contains($0.processID) }
        let filter = SCContentFilter(display: display, excludingApplications: others, exceptingWindows: [])
        let config = SCStreamConfiguration()
        let scale = Int(NSScreen.main?.backingScaleFactor ?? 2)
        config.width = display.width * scale
        config.height = display.height * scale
        config.showsCursor = false
        config.captureResolution = .best
        let image = coverMenuBar(try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config),
                                 wallpaper: wallpaper)
        let rep = NSBitmapImageRep(cgImage: image)
        guard let data = rep.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "fullshot", code: 3, userInfo: [NSLocalizedDescriptionKey: "encode failed"])
        }
        try data.write(to: URL(fileURLWithPath: out))
        print("captured \(out) (\(image.width)x\(image.height), \(windows.count) windows)")
        exit(0)
    } catch {
        FileHandle.standardError.write("capture failed: \(error.localizedDescription)\n".data(using: .utf8)!)
        exit(1)
    }
}

switch args[0] {
case "backdrop": runBackdrop(args[1])
case "capture":
    Task { await runCapture(args[1], wallpaper: args.count == 3 ? args[2] : nil) }
    RunLoop.main.run()
default: exit(2)
}
