import AppKit
import SwiftUI

/// Where the address field lives: on each pane's header (default), or in the sidebar like Arc / Zen, which lets a single
/// page's card run to the top of the window.
enum AddressPlacement: String, CaseIterable, Identifiable {
    case top, sidebar
    var id: String { rawValue }
    var title: String { self == .top ? "Above page" : "In sidebar" }
}

/// How the active tab reads in the sidebar: a translucent pill, or a solid light pill with dark text (Arc).
enum TabPillStyle: String, CaseIterable, Identifiable {
    case soft, solid
    var id: String { rawValue }
    var title: String { self == .soft ? "Soft" : "Solid" }
}

/// The bottom Space switcher: emoji tiles, or small orbs painted with each Space's own gradient.
enum SpaceSwitcherStyle: String, CaseIterable, Identifiable {
    case tiles, orbs
    var id: String { rawValue }
    var title: String { self == .tiles ? "Icons" : "Orbs" }
}

/// How tall sidebar tab rows are.
enum TabDensity: String, CaseIterable, Identifiable {
    case compact, regular, comfortable
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
    var rowHeight: CGFloat { self == .compact ? 28 : self == .regular ? 32 : 36 }
}

/// Which theme the mini apps (agent, terminal, editor, files, git…) use. Match follows the Space's background.
enum ToolTheme: String, CaseIterable, Identifiable {
    case match, dark, light
    var id: String { rawValue }
    var title: String { self == .match ? "Match" : rawValue.capitalized }
}

/// A snapshot of the chrome choices, readable from non-isolated Theme helpers. Prefs keeps it current.
struct ChromeLook {
    var mode: AppearanceMode = .noise
    var address: AddressPlacement = .top
    var pill: TabPillStyle = .soft
    var switcher: SpaceSwitcherStyle = .tiles
    var cardInset: CGFloat = 8
    var cardRadius: CGFloat = 11
    var density: TabDensity = .regular
    /// The active Space's colors, for surfaces that have no direct access to the Space (command bar, start page).
    var accentHex: String?
    var accent2Hex: String?
    /// The key window is a private window, so shared surfaces (the start page) say so.
    var isPrivate = false
}

// MARK: - Palette + mesh

extension Theme {
    nonisolated(unsafe) static var look = ChromeLook()

    /// The colors a Space's gradient is built from. Derived from the accent's hue so any color yields a family, with
    /// saturation lifted (the palette is pastel) and luminance capped so light text on top stays readable.
    struct MeshPalette {
        var base: NSColor, primary: NSColor, warm: NSColor, cool: NSColor
    }

    /// A private window's fixed color. It never comes from a Space, so it can't be mistaken for one.
    static let privateAccent = "#4B3F72"

    static func meshPalette(_ hex: String?, hex2: String? = nil, mode: AppearanceMode = Theme.look.mode) -> MeshPalette {
        let c = nsAccent(hex).usingColorSpace(.sRGB) ?? .gray
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        c.getHue(&h, saturation: &s, brightness: &b, alpha: &a)
        let neutral = s < 0.14
        func hsb(_ dh: CGFloat, _ sat: CGFloat, _ bri: CGFloat) -> NSColor {
            var nh = (h + dh).truncatingRemainder(dividingBy: 1); if nh < 0 { nh += 1 }
            return NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 1).hsbColor(nh, sat, bri)
        }
        // A second color replaces the derived neighbors, so the far side of the gradient is exactly what was picked.
        var second: (h: CGFloat, s: CGFloat)?
        if let hex2, !hex2.isEmpty, let c2 = nsAccent(hex2).usingColorSpace(.sRGB) {
            var h2: CGFloat = 0, s2: CGFloat = 0, b2: CGFloat = 0, a2: CGFloat = 0
            c2.getHue(&h2, saturation: &s2, brightness: &b2, alpha: &a2)
            second = (h2, s2)
        }
        func far(_ sat: CGFloat, _ bri: CGFloat) -> NSColor? {
            guard let second else { return nil }
            let scale = second.s < 0.14 ? second.s / max(sat, 0.01) : 1
            return NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 1).hsbColor(second.h, sat * scale, bri)
        }
        switch mode {
        case .midnight:
            let sat = neutral ? s : 0.55
            return MeshPalette(base: hsb(0, min(sat, 0.22), 0.075), primary: hsb(0, sat, 0.26),
                               warm: far(sat, 0.15) ?? hsb(0.06, sat, 0.13), cool: far(sat, 0.24) ?? hsb(-0.07, sat, 0.17))
        case .paper:
            let sat = neutral ? s * 0.5 : 0.22
            return MeshPalette(base: hsb(0, sat * 0.35, 0.965), primary: hsb(0, sat, 0.93),
                               warm: far(sat * 0.8, 0.96) ?? hsb(0.08, sat * 0.8, 0.96), cool: far(sat, 0.92) ?? hsb(-0.09, sat * 0.8, 0.93))
        default:
            let sat = neutral ? s : min(0.86, max(0.52, s * 1.3))
            return MeshPalette(base: hsb(0, sat * 0.9, 0.34).cappedLuminance(0.05),
                               primary: hsb(0, sat, 0.72).cappedLuminance(0.2),
                               warm: far(sat * 0.9, 0.5)?.cappedLuminance(0.12) ?? hsb(0.07, sat * 0.95, 0.58).cappedLuminance(0.15),
                               cool: far(sat, 0.7)?.cappedLuminance(0.2) ?? hsb(-0.09, sat * 0.95, 0.46).cappedLuminance(0.1))
        }
    }

    /// A small soft-blob bitmap, scaled up by the layer. Radial blobs over a base so it reads as a lit surface and not a
    /// two-stop linear gradient. Low-res is deliberate: the blobs have no detail, and the grain layer hides any banding.
    static func meshImage(_ hex: String?, hex2: String? = nil, mode: AppearanceMode) -> CGImage? {
        let key = "\(hex ?? "-")/\(hex2 ?? "-")/\(mode.rawValue)"
        if let hit = meshCache[key] { return hit }
        let w = 240, h = 150
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let p = meshPalette(hex, hex2: hex2, mode: mode)
        ctx.setFillColor(p.base.cgColor); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        func blob(_ color: NSColor, _ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
            let center = CGPoint(x: x * CGFloat(w), y: y * CGFloat(h))
            let colors = [color.withAlphaComponent(1).cgColor, color.withAlphaComponent(0.55).cgColor, color.withAlphaComponent(0).cgColor] as CFArray
            guard let g = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colors, locations: [0, 0.45, 1]) else { return }
            ctx.drawRadialGradient(g, startCenter: center, startRadius: 0, endCenter: center, endRadius: r * CGFloat(w),
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        // CG's origin is bottom-left: the brightest light sits behind the top of the sidebar, where the eye starts.
        blob(p.cool, 0.92, 0.10, 0.72)
        blob(p.warm, 0.62, 1.05, 0.62)
        blob(p.primary, 0.05, 0.92, 0.70)
        guard let img = ctx.makeImage() else { return nil }
        if meshCache.count > 96 { meshCache.removeAll() }   // dragging the custom color picker mints one per step
        meshCache[key] = img
        return img
    }
    nonisolated(unsafe) private static var meshCache: [String: CGImage] = [:]

    /// A 135° CSS gradient of the same palette, for HTML surfaces (start page).
    static func cssMesh(_ hex: String?, hex2: String? = nil) -> String {
        let p = meshPalette(hex, hex2: hex2)
        return "radial-gradient(90% 90% at 12% 0%, \(p.primary.cssHex) 0%, transparent 70%),"
            + "radial-gradient(80% 90% at 95% 100%, \(p.cool.cssHex) 0%, transparent 72%),"
            + "radial-gradient(70% 70% at 70% 0%, \(p.warm.cssHex) 0%, transparent 70%),"
            + p.base.cssHex
    }

    /// The selected-row color in dark floating surfaces (command bar): a readable version of the Space's hue.
    static func selectionFill(_ hex: String?) -> Color {
        Color(nsColor: meshPalette(hex, mode: .gradient).primary)
    }

    /// The address field's fill. Quieter than a tab pill: it sits on every page and shouldn't compete with it.
    static func frameField(_ hex: String?, hover: Bool) -> Color {
        frameIsLight(hex) ? Color.black.opacity(hover ? 0.09 : 0.055) : Color.white.opacity(hover ? 0.14 : 0.095)
    }
}

extension NSColor {
    fileprivate func hsbColor(_ h: CGFloat, _ s: CGFloat, _ b: CGFloat) -> NSColor {
        (NSColor(calibratedHue: h, saturation: s, brightness: b, alpha: 1).usingColorSpace(.sRGB)) ?? self
    }
    /// Darkens until relative luminance is at or below `limit`, so a yellow and a blue feel equally deep.
    fileprivate func cappedLuminance(_ limit: CGFloat) -> NSColor {
        guard var c = usingColorSpace(.sRGB) else { return self }
        func lin(_ v: CGFloat) -> CGFloat { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        for _ in 0..<24 {
            let l = 0.2126 * lin(c.redComponent) + 0.7152 * lin(c.greenComponent) + 0.0722 * lin(c.blueComponent)
            if l <= limit { break }
            c = NSColor(srgbRed: c.redComponent * 0.96, green: c.greenComponent * 0.96, blue: c.blueComponent * 0.96, alpha: 1)
        }
        return c
    }
    var cssHex: String {
        let c = usingColorSpace(.sRGB) ?? self
        return String(format: "#%02x%02x%02x", Int(c.redComponent * 255), Int(c.greenComponent * 255), Int(c.blueComponent * 255))
    }
}

// MARK: - Shared interaction polish

/// A hover plate + press feedback for chrome icon buttons, which previously gave no feedback at all.
struct ChromeButtonStyle: ButtonStyle {
    var accentHex: String?
    var radius: CGFloat = 7
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(ChromeHover(accentHex: accentHex, radius: radius, pressed: configuration.isPressed))
            .scaleEffect(configuration.isPressed ? 0.92 : 1)
            .animation(Motion.anim(.easeOut(duration: 0.1)), value: configuration.isPressed)
    }
}

/// The same hover plate for labels that aren't Buttons (Menu labels, tappable tiles).
struct ChromeHover: ViewModifier {
    var accentHex: String?
    var radius: CGFloat = 7
    var pressed = false
    @State private var hover = false
    @Environment(\.isEnabled) private var enabled
    func body(content: Content) -> some View {
        content
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(Theme.framePill(accentHex, active: pressed))
                    .opacity(enabled && (hover || pressed) ? 1 : 0)
                    .padding(2)
            )
            .onHover { hover = $0 }
            .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
    }
}

/// The active-tab plate. Lives in one view so the sidebar's rows and the sliding transition share it.
struct ActiveTabPill: View {
    var accentHex: String?
    var radius: CGFloat = 8
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        if Theme.look.pill == .solid {
            shape.fill(Color.white.opacity(Theme.frameIsLight(accentHex) ? 1 : 0.94))
                .shadow(color: .black.opacity(0.16), radius: 3, y: 1)
        } else {
            shape.fill(Theme.framePill(accentHex, active: true))
                .overlay(shape.strokeBorder(Color.white.opacity(Theme.frameIsLight(accentHex) ? 0.35 : 0.09), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.10), radius: 2, y: 1)
        }
    }
}

// MARK: - Chrome background

/// Everything behind the transparent split: the blur (translucent modes), the Space's gradient or flat tone, and grain.
/// A Space switch cross-fades the image layer, so all regions change together rather than stepping a flat color.
///
/// The blur is the system's own material. On macOS 26 and later that is Liquid Glass (`NSGlassEffectView`), tinted toward the
/// Space color by the glass itself, so the desktop stays visible through it; earlier systems get a behind-window
/// `NSVisualEffectView` with the tint laid on top.
final class ChromeBackgroundView: NSView {
    private let glass: NSView = {
        if #available(macOS 26, *) {
            let g = NSGlassEffectView()
            g.style = .regular
            g.cornerRadius = 0          // the window's own corner mask shapes it
            g.contentView = NSView()
            return g
        }
        let v = NSVisualEffectView()
        v.blendingMode = .behindWindow
        v.state = .active
        v.material = .hudWindow
        return v
    }()
    // Real subviews, not bare sublayers: AppKit keeps subview layers above any sublayer, which hid these under the blur.
    private let surfaceView = NSView()
    private let grainView = NSView()
    private var surface: CALayer { surfaceView.layer! }
    private var grain: CALayer { grainView.layer! }

    override init(frame f: NSRect) { super.init(frame: f); setup() }
    required init?(coder: NSCoder) { super.init(coder: coder); setup() }

    private func setup() {
        wantsLayer = true
        glass.appearance = NSAppearance(named: .darkAqua)   // stable dark glass under light text, however light the desktop is
        glass.frame = bounds; glass.autoresizingMask = [.width, .height]
        glass.isHidden = true
        addSubview(glass)
        for v in [surfaceView, grainView] {
            v.wantsLayer = true
            v.frame = bounds; v.autoresizingMask = [.width, .height]
            addSubview(v)
        }
        surface.contentsGravity = .resize
        surface.magnificationFilter = .linear
        grain.backgroundColor = NSColor(patternImage: Theme.grain).cgColor
    }

    func apply(hex: String?, hex2: String? = nil, mode: AppearanceMode, frost: CGFloat, noise: CGFloat, animated: Bool) {
        glass.isHidden = !mode.isTranslucent
        var image: CGImage?
        var opacity: Float = 1
        switch mode {
        case .noise:
            image = Self.flatImage(Theme.nsFrame(hex))
        case .glass:
            if #available(macOS 26, *) {
                // The glass tints itself; a layer on top would only flatten it.
                image = nil
            } else {
                image = Self.flatImage(Theme.nsFrame(hex))
                opacity = Float(min(0.8, frost * 0.55))
            }
        case .aurora:
            image = Theme.meshImage(hex, hex2: hex2, mode: .gradient)
            opacity = Float(0.3 + frost * 0.45)
        case .gradient, .midnight, .paper:
            image = Theme.meshImage(hex, hex2: hex2, mode: mode)
        }
        CATransaction.begin()
        if animated {
            let fade = CATransition()
            fade.type = .fade; fade.duration = 0.32
            fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            surface.add(fade, forKey: "contents")
        } else {
            CATransaction.setDisableActions(true)
        }
        surface.contents = image
        surface.opacity = opacity
        if #available(macOS 26, *), let g = glass as? NSGlassEffectView {
            // Tint strength follows the Tint slider: from a whisper of the Space color to a clearly colored pane. The
            // tint leans dark so the sidebar's light text holds up over a bright desktop.
            let ink = Theme.nsFrame(hex).blended(withFraction: 0.45, of: .black) ?? Theme.nsFrame(hex)
            g.tintColor = mode == .glass ? ink.withAlphaComponent(0.3 + frost * 0.45) : nil
        }
        grain.opacity = Float(noise * (mode == .paper ? 0.05 : 0.11)) * (mode == .glass ? 0.4 : 1)
        CATransaction.commit()
    }

    private static func flatImage(_ c: NSColor) -> CGImage? {
        guard let ctx = CGContext(data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.setFillColor((c.usingColorSpace(.sRGB) ?? c).cgColor); ctx.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        return ctx.makeImage()
    }
}
