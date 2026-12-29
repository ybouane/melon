import AppKit
import SwiftUI
import ScreenCaptureKit

/// Coordinates "take a screenshot": when invoked it shows a small premium CHOOSER (Visible area · Window ·
/// Full screen · Full page · Selected region · Pick element), performs the chosen capture against the active tab's engine
/// WebContents, then hands the PNG to the editor modal (ScreenshotRelay → ScreenshotStudio).
///
/// • Visible area — the rendered viewport (engine compositor read-back).
/// • Window       — pick any on-screen window (WindowPickOverlay), like macOS's own tool; Melon's own keeps its glass.
/// • Full screen  — the whole display the Melon window is on.
/// • Full page    — scroll-and-stitch the whole document into one tall image.
/// • Region       — a native drag-select overlay over the page; crop the viewport to it.
/// • Element       — inject a hover/click picker into the page; cut the element out of the page as it shows (scrolling
///                  it into view part by part when it doesn't fit).
@MainActor
final class ScreenshotCapture: NSObject {
    static let shared = ScreenshotCapture()
    enum Mode { case viewport, window, pickWindow, screen, fullPage, region, element }

    private let chooserCtl = ChooserPanelController()
    private var regionOverlay: RegionSelectWindow?
    private var windowPicker: WindowPickOverlay?

    /// Entry point — used by the toolbar / omnibar / ⇧⌘S. Shows the chooser over `window`.
    func begin(browser: BrowserModel, over window: NSWindow) {
        guard browser.activeTabId != nil else { return }
        InWindowPanel.dismiss()   // the controls popover it was started from goes away
        presentChooser(over: window) { [weak self] mode in
            self?.capture(mode, browser: browser, over: window)
        }
    }

    /// The test hook's way in (`screenshot viewport|window`): capture without the chooser.
    func testCapture(_ mode: Mode, browser: BrowserModel, over window: NSWindow) { capture(mode, browser: browser, over: window) }
    /// The test hook's way to take a picked window (without the pointer): any on-screen window by its number.
    func testCapture(windowNumber: Int, browser: BrowserModel) {
        guard let w = WindowPickOverlay.pickableWindows().first(where: { $0.id == CGWindowID(windowNumber) }) else { return }
        captureOtherWindow(w, browser: browser)
    }

    // MARK: - Chooser

    private func presentChooser(over parent: NSWindow, pick: @escaping (Mode) -> Void) {
        let view = CaptureChooserView(
            onPick: { [weak self] m in self?.chooserCtl.dismiss(); pick(m) },
            onCancel: { [weak self] in self?.chooserCtl.dismiss() })
        // Shared chooser controller → identical Esc + click-outside-to-dismiss as the recording chooser.
        chooserCtl.present(view, size: NSSize(width: 660, height: 168), over: parent) { [weak self] in self?.chooserCtl.dismiss() }
    }

    // MARK: - Capture dispatch

    private func capture(_ mode: Mode, browser: BrowserModel, over window: NSWindow) {
        guard let id = browser.activeTabId, let host = browser.host(for: id) else { return }
        let view = host.view
        switch mode {
        case .viewport:
            if let data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil { ScreenshotRelay.shared.open(pngData: data, browser: browser, kind: "viewport") }
        case .window:
            captureWindow(window: window, browser: browser)
        case .pickWindow:
            pickWindow(browser: browser, over: window)
        case .screen:
            captureScreen(window: window, browser: browser)
        case .fullPage:
            captureFullPage(host: host, view: view, browser: browser)
        case .region:
            captureRegion(host: host, view: view, browser: browser, over: window)
        case .element:
            captureElement(host: host, view: view, browser: browser)
        }
    }

    // MARK: - Whole window (chrome + web content)

    /// Capture the entire Melon window as displayed (sidebar + chrome + the GPU-composited web content)
    /// using the on-screen window pixels, then hand it to the editor. Deferred a beat so the dismissed
    /// chooser panel isn't in the shot.
    private func captureWindow(window: NSWindow, browser: BrowserModel) {
        let winID = CGWindowID(window.windowNumber)
        let scale = window.backingScaleFactor
        // Deferred a beat so the dismissed chooser panel isn't in the shot.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            // Prefer ScreenCaptureKit (macOS 14+): it captures JUST the window's pixels — rounded corners
            // stay transparent (its own alpha), and there is NO OS drop shadow. CGWindowListCreateImage's
            // `.optionIncludingWindow` includes that soft shadow, which reads as a black halo/border around
            // the capture; we use it only as a last-resort fallback.
            if #available(macOS 14.0, *) {
                Task { @MainActor in
                    // As it looks on screen: the glass shows what's behind the window (a capture of the window alone
                    // has nothing behind it, so its see-through parts came out flat), with clear rounded corners.
                    // On a Glass background: a PNG that's see-through itself (its glass semi-transparent). Otherwise
                    // the window as it looks on screen.
                    // The window's own corner radius in the capture's pixels: the editor keeps those corners.
                    let radiusPx = Int((await OnScreenWindowCapture.cornerRadius(of: window) * scale).rounded())
                    var shot = await OnScreenWindowCapture.translucentImage(of: window)
                    if shot == nil { shot = try? await OnScreenWindowCapture.image(of: window) }
                    if let cg = shot,
                       let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) {
                        ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "window", radius: radiusPx)
                        return
                    }
                    do {
                        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                        guard let scWindow = content.windows.first(where: { $0.windowID == winID }) else {
                            Self.fallbackWindowCapture(winID: winID, browser: browser); return
                        }
                        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
                        let cfg = SCStreamConfiguration()
                        cfg.width = Int((scWindow.frame.width * scale).rounded())
                        cfg.height = Int((scWindow.frame.height * scale).rounded())
                        cfg.showsCursor = false
                        cfg.ignoreShadowsSingleWindow = true   // belt-and-suspenders: never composite the shadow
                        // Transparent background so the window's ROUNDED CORNERS stay clear instead of being
                        // composited onto opaque black (the "black corners" artifact). The default config
                        // background is NOT guaranteed clear across macOS versions, so set it explicitly.
                        cfg.backgroundColor = .clear
                        cfg.pixelFormat = kCVPixelFormatType_32BGRA   // keep an alpha channel in the capture
                        let cg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                        let rep = NSBitmapImageRep(cgImage: cg)
                        guard let png = rep.representation(using: .png, properties: [:]) else { return }
                        ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "window", radius: radiusPx)
                    } catch {
                        NSLog("%@", "[Melon] SCScreenshotManager window capture failed: \(error.localizedDescription)")
                        Self.fallbackWindowCapture(winID: winID, browser: browser)
                    }
                }
            } else {
                Self.fallbackWindowCapture(winID: winID, browser: browser)
            }
        }
    }

    // MARK: - Whole screen

    /// Everything on the display the Melon window is on (the same one a full-screen recording takes).
    private func captureScreen(window: NSWindow, browser: BrowserModel) {
        guard Self.hasScreenAccess(for: L10n.t("the screen")),
              let screen = window.screen ?? NSScreen.main,
              let displayID = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID else { return }
        let scale = screen.backingScaleFactor
        // A beat for the chooser to leave the screen.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            let open: (CGImage?) -> Void = { cg in
                guard let cg, let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else {
                    NSLog("[Melon] screen screenshot failed (screen-recording permission?)"); return
                }
                ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "screen")
            }
            guard #available(macOS 14.0, *) else { open(CGDisplayCreateImage(displayID)); return }
            Task { @MainActor in
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                    guard let display = content.displays.first(where: { $0.displayID == displayID }) else { return }
                    let cfg = SCStreamConfiguration()
                    cfg.width = Int((CGFloat(display.width) * scale).rounded())
                    cfg.height = Int((CGFloat(display.height) * scale).rounded())
                    cfg.showsCursor = false
                    open(try await SCScreenshotManager.captureImage(
                        contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: cfg))
                } catch {
                    NSLog("%@", "[Melon] screen screenshot failed: \(error.localizedDescription)")
                }
            }
        }
    }

    // MARK: - Any window (pick it, like macOS's own screenshot tool)

    /// Light up the window under the pointer on every screen; the click's window is captured. Melon's own window goes
    /// through the on-screen path above (glass, corners); any other window is captured alone, without its shadow.
    private func pickWindow(browser: BrowserModel, over window: NSWindow) {
        guard Self.hasScreenAccess(for: L10n.t("a window")) else { return }
        let mainID = CGWindowID(window.windowNumber)
        let picker = WindowPickOverlay(defaultWindowID: mainID)
        windowPicker = picker
        picker.begin { [weak self] picked in
            self?.windowPicker = nil
            guard let self, let picked else { return }
            if picked.id == mainID { self.captureWindow(window: window, browser: browser); return }
            self.captureOtherWindow(picked, browser: browser)
        }
    }

    /// Screen Recording permission: asks for it the first time; false (with a note) while it isn't granted.
    private static func hasScreenAccess(for what: String) -> Bool {
        if CGPreflightScreenCaptureAccess() { return true }
        _ = CGRequestScreenCaptureAccess()
        let a = NSAlert()
        a.messageText = L10n.t("Screen Recording permission needed")
        a.informativeText = L10n.t("Allow Melon in System Settings ▸ Privacy & Security ▸ Screen & System Audio Recording to capture {what}, then try again.", ["what": what])
        a.addButton(withTitle: L10n.t("Open Settings"))
        a.addButton(withTitle: L10n.t("Cancel"))
        if a.runModal() == .alertFirstButtonReturn,
           let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") { NSWorkspace.shared.open(u) }
        return false
    }

    private func captureOtherWindow(_ picked: PickableWindow, browser: BrowserModel) {
        // A beat for the picker overlay to leave the screen.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            guard #available(macOS 14.0, *) else {
                Self.fallbackWindowCapture(winID: picked.id, browser: browser); return
            }
            Task { @MainActor in
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                    guard let sc = content.windows.first(where: { $0.windowID == picked.id }) else {
                        NSLog("[Melon] window screenshot: the window is gone"); return
                    }
                    // Its screen's pixels per point (the window's centre, in AppKit coordinates).
                    let primaryH = NSScreen.screens.first?.frame.height ?? 0
                    let centre = CGPoint(x: sc.frame.midX, y: primaryH - sc.frame.midY)
                    let scale = NSScreen.screens.first { $0.frame.contains(centre) }?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
                    let cfg = SCStreamConfiguration()
                    cfg.width = Int((sc.frame.width * scale).rounded())
                    cfg.height = Int((sc.frame.height * scale).rounded())
                    cfg.showsCursor = false
                    cfg.ignoreShadowsSingleWindow = true
                    cfg.backgroundColor = .clear
                    cfg.pixelFormat = kCVPixelFormatType_32BGRA
                    let cg = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: sc), configuration: cfg)
                    let radius = Int((await OnScreenWindowCapture.cornerRadius(of: sc, scale: scale) * scale).rounded())
                    guard let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else { return }
                    ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "window", radius: radius)
                } catch {
                    NSLog("%@", "[Melon] window screenshot of \(picked.label) failed: \(error.localizedDescription)")
                    Self.fallbackWindowCapture(winID: picked.id, browser: browser)
                }
            }
        }
    }

    /// Pre-macOS-14 fallback: the composited window (rounded alpha, but includes the OS drop shadow).
    private static func fallbackWindowCapture(winID: CGWindowID, browser: BrowserModel) {
        guard let cg = CGWindowListCreateImage(.null, .optionIncludingWindow, winID, [.bestResolution]) else {
            NSLog("[Melon] window screenshot failed (screen-recording permission?)"); return
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "window")
    }

    // MARK: - Full page (scroll + stitch)

    /// Run JS and await its stringified result (bridges the engine's completion-handler API to async).
    private func eval(_ host: WebTabHosting, _ js: String) async -> String? {
        await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            host.evaluateJS(js) { cont.resume(returning: $0) }
        }
    }

    private func captureFullPage(host: WebTabHosting, view: NSView, browser: BrowserModel) {
        // Prefer the DevTools-protocol capture (renders the whole scrollable page off-screen, so
        // sticky/fixed elements appear exactly once — no scroll-and-stitch artifacts). Fall back to the
        // scroll-and-stitch path only if the engine method is unavailable or returns nothing.
        guard let engine = EngineBridge.shared.engine, engine.captureFullPagePNG != nil else {
            captureFullPageStitch(host: host, view: view, browser: browser)
            return
        }
        // The compositor cannot allocate a surface taller than the GPU's max texture (16384 device px):
        // asking for one loses the GPU context (it restarts, the page flashes) and returns nothing. So a
        // page taller than that is captured by scroll-and-stitch instead.
        let scale = view.window?.backingScaleFactor ?? 2
        Task { @MainActor [weak self] in
            let m = Self.json(await self?.eval(host, "({sh:Math.max(document.body.scrollHeight,document.documentElement.scrollHeight)})"))
            let sh = (m?["sh"] as? Double) ?? (m?["sh"] as? Int).map(Double.init) ?? 0
            guard let self else { return }
            if sh * Double(scale) > 15_000 {
                self.captureFullPageStitch(host: host, view: view, browser: browser)
                return
            }
            engine.captureFullPagePNG!(forView: view) { [weak self] data in
                DispatchQueue.main.async {
                    if let data, !data.isEmpty {
                        ScreenshotRelay.shared.open(pngData: data, browser: browser, kind: "fullpage")
                    } else {
                        self?.captureFullPageStitch(host: host, view: view, browser: browser)
                    }
                }
            }
        }
    }

    private func captureFullPageStitch(host: WebTabHosting, view: NSView, browser: BrowserModel) {
        // The engine JSON-ENCODES every eval result, so we return raw values/objects (NOT JSON.stringify,
        // which would double-encode) and parse the engine's JSON here.
        let metricsJS = "({sh:Math.max(document.body.scrollHeight,document.documentElement.scrollHeight,document.body.offsetHeight),ih:window.innerHeight,iw:window.innerWidth,sy:window.scrollY})"
        Task { @MainActor in
            guard let m = Self.json(await eval(host, metricsJS)),
                  let sh = (m["sh"] as? Double) ?? (m["sh"] as? Int).map(Double.init),
                  let ih = (m["ih"] as? Double) ?? (m["ih"] as? Int).map(Double.init), ih > 0 else {
                if let data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil { ScreenshotRelay.shared.open(pngData: data, browser: browser, kind: "viewport") }
                return
            }
            let originalScrollY = (m["sy"] as? Double) ?? 0
            let steps = max(1, Int(ceil(sh / ih)))
            var tiles: [(y: Double, img: NSImage)] = []
            // Fixed/sticky bars belong at the top only: after the first tile they are hidden, so a header does
            // not repeat down the whole page. Restored below.
            let hideFixedJS = "(()=>{const a=[];for(const e of document.querySelectorAll('*')){const p=getComputedStyle(e).position;if(p==='fixed'||p==='sticky'){a.push([e,e.style.getPropertyValue('visibility'),e.style.getPropertyPriority('visibility')]);e.style.setProperty('visibility','hidden','important')}}window.__melonHidden=a;return {n:a.length}})()"
            let restoreFixedJS = "(()=>{for(const [e,v,pr] of (window.__melonHidden||[])){v?e.style.setProperty('visibility',v,pr):e.style.removeProperty('visibility')}window.__melonHidden=null;return {ok:1}})()"
            for i in 0..<steps {
                if i == 1 { _ = await eval(host, hideFixedJS) }
                let res = await eval(host, "window.scrollTo(0,\(Double(i) * ih)); window.scrollY")
                let y = Double(res ?? "") ?? Double(i) * ih
                try? await Task.sleep(nanoseconds: 160_000_000)   // let the compositor paint the new scroll
                if let data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil, let img = NSImage(data: data) {
                    tiles.append((y, img))
                }
            }
            if steps > 1 { _ = await eval(host, restoreFixedJS) }
            _ = await eval(host, "window.scrollTo(0,\(originalScrollY)); 0")
            stitch(tiles: tiles, viewportCSSHeight: ih, totalCSSHeight: sh, view: view, browser: browser)
        }
    }

    private func stitch(tiles: [(y: Double, img: NSImage)], viewportCSSHeight: Double, totalCSSHeight: Double,
                        view: NSView, browser: BrowserModel) {
        guard let first = tiles.first?.img else { return }
        // Snapshot pixels per CSS px (≈ backing scale): the viewport image height ÷ CSS innerHeight.
        let pxW = first.size.width
        let scale = first.size.height / viewportCSSHeight
        let totalH = (totalCSSHeight * scale).rounded()
        let out = NSImage(size: NSSize(width: pxW, height: totalH))
        out.lockFocus()
        for tile in tiles {
            let topPx = tile.y * scale
            // Flip: NSImage origin is bottom-left; place each tile at its document offset from the top.
            let drawY = totalH - topPx - tile.img.size.height
            tile.img.draw(at: NSPoint(x: 0, y: drawY), from: .zero, operation: .copy, fraction: 1)
        }
        out.unlockFocus()
        if let data = out.pngData() { ScreenshotRelay.shared.open(pngData: data, browser: browser, kind: "fullpage") }
    }

    // MARK: - Region (native overlay)

    private func captureRegion(host: WebTabHosting, view: NSView, browser: BrowserModel, over window: NSWindow) {
        guard let win = view.window, let screen = win.screen else { return }
        // The web view's rect in screen coords (bottom-left origin) is the ALLOWED selection area; the
        // overlay itself covers the WHOLE screen so the size badge can render OUTSIDE the web view (above
        // the selection) without being clipped.
        let viewScreenRect = win.convertToScreen(view.convert(view.bounds, to: nil))
        let overlay = RegionSelectWindow(screenFrame: screen.frame, allowedScreenRect: viewScreenRect) { [weak self] rectInView in
            self?.regionOverlay = nil
            guard let rectInView else { return }   // cancelled
            guard let data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil,
                  let img = NSImage(data: data) else { return }
            // Map the view-point rect to snapshot PIXELS. Use the bitmap's real pixel dimensions — NSImage
            // .size is in POINTS (DPI-dependent), which previously mis-scaled the crop on Retina.
            let rep = img.representations.compactMap { $0 as? NSBitmapImageRep }.first
            let pxW = Double(rep?.pixelsWide ?? Int(img.size.width))
            let pxH = Double(rep?.pixelsHigh ?? Int(img.size.height))
            let sx = pxW / Double(view.bounds.width)
            let sy = pxH / Double(view.bounds.height)
            let cropPx = CGRect(x: rectInView.minX * sx, y: rectInView.minY * sy,
                                width: rectInView.width * sx, height: rectInView.height * sy)
            if let cropped = img.cropped(toPixels: cropPx)?.pngData() {
                ScreenshotRelay.shared.open(pngData: cropped, browser: browser, kind: "region")
            }
        }
        overlay.makeKeyAndOrderFront(nil)
        regionOverlay = overlay
    }

    // MARK: - Element (inject hover/click picker, then picture the element as it shows, part by part)

    /// The page script (ElementShotScript.swift) picks the element and brings it into view; each part is cut out of a
    /// picture of the page as it is on screen, so nothing is laid out again (CDP's captureBeyondViewport resizes the page,
    /// which moved fixed headers, re-filled virtualised lists and lost inner scrollers).
    private func captureElement(host: WebTabHosting, view: NSView, browser: BrowserModel) {
        Task { @MainActor in
            _ = await eval(host, elementShotScript)
            var parts: [(image: CGImage, at: CGPoint)] = []
            for _ in 0..<1200 {   // ~2 minutes of picking
                guard let reply = Self.json(await eval(host, "window.__melonShot ? window.__melonShot.step() : null")),
                      reply["cancel"] == nil else { return }   // cancelled, or the page went away
                if let ms = reply["wait"] as? Double {
                    try? await Task.sleep(nanoseconds: UInt64(ms * 1_000_000))
                } else if let t = reply["tile"] as? [String: Any] {
                    guard let part = await Self.part(of: view, tile: t) else { break }
                    parts.append(part)
                } else {
                    break   // done
                }
            }
            _ = await eval(host, "window.__melonShot && window.__melonShot.cancel(); null")
            if let png = Self.compose(parts) { ScreenshotRelay.shared.open(pngData: png, browser: browser, kind: "element") }
        }
    }

    /// The page as it is on screen now.
    private static func snapshot(of view: NSView) async -> CGImage? {
        var data = EngineBridge.shared.engine?.snapshotPNG?(for: view, maxPixelWidth: 0) ?? nil
        if data == nil { data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil }
        return data.flatMap { NSBitmapImageRep(data: $0)?.cgImage }
    }

    /// One part of the element: cut out of a picture of the page, with its place (top-left, pixels) in the whole.
    private static func part(of view: NSView, tile t: [String: Any]) async -> (image: CGImage, at: CGPoint)? {
        func n(_ key: String) -> Double { (t[key] as? NSNumber)?.doubleValue ?? 0 }
        guard n("vw") > 0, let shot = await snapshot(of: view) else { return nil }
        let k = Double(shot.width) / n("vw")   // picture pixels per CSS px (page zoom × the screen's scale)
        let x0 = (n("sx") * k).rounded(), y0 = (n("sy") * k).rounded()
        let rect = CGRect(x: x0, y: y0, width: ((n("sx") + n("sw")) * k).rounded() - x0, height: ((n("sy") + n("sh")) * k).rounded() - y0)
            .intersection(CGRect(x: 0, y: 0, width: shot.width, height: shot.height))
        // CGImage rects are from the top-left, as the page's.
        guard rect.width >= 1, rect.height >= 1, let cut = shot.cropping(to: rect) else { return nil }
        return (cut, CGPoint(x: rect.minX - ((n("sx") - n("dx")) * k).rounded(), y: rect.minY - ((n("sy") - n("dy")) * k).rounded()))
    }

    private static func compose(_ parts: [(image: CGImage, at: CGPoint)]) -> Data? {
        let bounds = parts.reduce(CGRect.null) { $0.union(CGRect(x: $1.at.x, y: $1.at.y, width: CGFloat($1.image.width), height: CGFloat($1.image.height))) }
        guard !bounds.isNull, bounds.width * bounds.height <= 120_000_000,
              let ctx = CGContext(data: nil, width: Int(bounds.width), height: Int(bounds.height), bitsPerComponent: 8, bytesPerRow: 0,
                                  space: parts[0].image.colorSpace ?? CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        for p in parts {
            // The context's origin is bottom-left.
            ctx.draw(p.image, in: CGRect(x: p.at.x - bounds.minX, y: bounds.maxY - p.at.y - CGFloat(p.image.height),
                                         width: CGFloat(p.image.width), height: CGFloat(p.image.height)))
        }
        return ctx.makeImage().flatMap { NSBitmapImageRep(cgImage: $0).representation(using: .png, properties: [:]) }
    }

    private static func json(_ s: String?) -> [String: Any]? {
        guard let s, let d = s.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
    }
}

// MARK: - NSImage cropping

extension NSImage {
    /// Crop to a pixel rect counted from the top-left (as the page and CGImage count; flipping it took the mirrored
    /// part of the page: a region near the top came out as one near the bottom).
    func cropped(toPixels rect: CGRect) -> NSImage? {
        guard let tiff = tiffRepresentation, let src = NSBitmapImageRep(data: tiff)?.cgImage else { return nil }
        let clamped = rect.integral.intersection(CGRect(x: 0, y: 0, width: src.width, height: src.height))
        guard clamped.width > 1, clamped.height > 1, let cg = src.cropping(to: clamped) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: clamped.width, height: clamped.height))
    }
    func pngData() -> Data? {
        guard let tiff = tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }
}
