import AppKit
import SwiftUI

/// Where the address field lives: on each pane's header (default), or in the sidebar like Arc / Zen, which lets a single
/// page's card run to the top of the window.
enum AddressPlacement: String, CaseIterable, Identifiable {
    case top, sidebar
    var id: String { rawValue }
    var title: String { self == .top ? L10n.t("Above page") : L10n.t("In sidebar") }
}

/// How the active tab reads in the sidebar: a translucent pill, or a solid light pill with dark text (Arc).
enum TabPillStyle: String, CaseIterable, Identifiable {
    case soft, solid
    var id: String { rawValue }
    var title: String { self == .soft ? L10n.t("Soft") : L10n.t("Solid") }
}

/// The bottom Space switcher: emoji tiles, or small orbs painted with each Space's own gradient.
enum SpaceSwitcherStyle: String, CaseIterable, Identifiable {
    case tiles, orbs
    var id: String { rawValue }
    var title: String { self == .tiles ? L10n.t("Icons") : L10n.t("Orbs") }
}

/// Where the Space switcher sits: along the bottom of the sidebar, or as a column of icons down its left edge.
enum SpaceSwitcherPosition: String, CaseIterable, Identifiable {
    case bottom, left
    var id: String { rawValue }
    var title: String { self == .bottom ? L10n.t("Bottom") : L10n.t("Left") }
}

/// How tall sidebar tab rows are.
enum TabDensity: String, CaseIterable, Identifiable {
    case compact, regular, comfortable
    var id: String { rawValue }
    var title: String { self == .compact ? L10n.t("Compact") : self == .regular ? L10n.t("Regular") : L10n.t("Comfortable") }
    /// Regular is Arc's, measured against Arc itself: 40-point rows 1 point apart, 14-point titles, 18-point icons.
    var rowHeight: CGFloat { self == .compact ? 32 : self == .regular ? 40 : 46 }
    /// The space between tab rows in the sidebar: tight when compact, airier as the rows grow.
    var rowGap: CGFloat { self == .comfortable ? 2 : 1 }
    /// The title and icon size of tab, folder and New Tab rows.
    var titleSize: CGFloat { self == .compact ? 13 : 14 }
    var iconSize: CGFloat { self == .compact ? 16 : 18 }
    /// Where a row's icon starts inside its pill, and the gap between the icon and the title: tabs, folders and the
    /// New Tab row share them, so every icon sits in one column (and the Space name above lines up with it). With the
    /// list's 8-point margin the icon starts 17 points from the sidebar's edge, as in Arc.
    static let rowInset: CGFloat = 9
    static let iconGap: CGFloat = 8
}

/// How a split shows in the sidebar. Hybrid keeps side-by-side chips for two columns or two rows and switches to the grid
/// card for three panes or a mixed layout; the others use one drawing for every layout.
enum SplitTabStyle: String, CaseIterable, Identifiable {
    case hybrid, map, rows, card
    var id: String { rawValue }
    var title: String {
        switch self {
        case .hybrid: return L10n.t("Hybrid")
        case .map: return L10n.t("Mini-map")
        case .rows: return L10n.t("Rows")
        case .card: return L10n.t("Grid card")
        }
    }
    var summary: String {
        switch self {
        case .hybrid: return L10n.t("Chips with titles for two columns or two rows, and the grid card once there are three panes or a mix.")
        case .map: return L10n.t("The split's real shape: every pane is a chip in its place, and a pane that spans two rows is drawn two rows tall.")
        case .rows: return L10n.t("Like a folder: each pane is a full tab row with its title, marked with where it sits in the split.")
        case .card: return L10n.t("One two-line row for any layout: the panes' icons in their positions, the focused pane's title, and the others' names.")
        }
    }
}

/// Which theme the mini apps (agent, terminal, editor, files, git…) use. Match follows the Space's background.
enum ToolTheme: String, CaseIterable, Identifiable {
    case match, dark, light
    var id: String { rawValue }
    var title: String { self == .match ? L10n.t("Match") : self == .dark ? L10n.t("Dark") : L10n.t("Light") }
}

/// What fills the window frame. Flat is an opaque tone (or a two-color gradient when a second color is set) under film
/// grain; Glass shows the desktop blurred through the window, tinted by one color.
enum BackgroundStyle: String, CaseIterable, Identifiable {
    case flat, glass
    var id: String { rawValue }
    var title: String { self == .flat ? L10n.t("Flat") : L10n.t("Glass") }
}

/// Dark keeps light text on a deep version of the color; Light is a pale version with dark text. Applies to both styles.
enum BackgroundTone: String, CaseIterable, Identifiable {
    case dark, light
    var id: String { rawValue }
    var title: String { self == .dark ? L10n.t("Dark") : L10n.t("Light") }
}

/// A window background: style, tone, and the style's own amount (grain for Flat, see-through for Glass).
struct SpaceBackground: Equatable {
    var style: BackgroundStyle = .flat
    var tone: BackgroundTone = .dark
    /// Flat: film-grain strength, 0…1.
    var noise: Double = 0.5
    /// Glass: how much of the desktop shows through, 0…1 (the rest is the color's tint).
    var seeThrough: Double = 0.5

    /// Whether the window is see-through (needs a blur, a non-opaque window, and falls back under Reduce Transparency).
    var isTranslucent: Bool { style == .glass }
    var isLight: Bool { tone == .light }
    /// The grain layer's opacity (overlay blend). Glass is the desktop itself, so it carries no grain.
    /// The slider's full strength is what half used to be (more was too strong); overlay barely moves a pale surface, so
    /// Light gets more to look as grainy as Dark.
    var grainOpacity: Double { style == .flat ? noise * 0.5 * (isLight ? 1 : 0.75) : 0 }

    init(style: BackgroundStyle = .flat, tone: BackgroundTone = .dark, noise: Double = 0.5, seeThrough: Double = 0.5) {
        self.style = style; self.tone = tone; self.noise = noise; self.seeThrough = seeThrough
    }

    /// A Space stores its background as one string (`"glass light see=0.62"`), so it persists and syncs like any other
    /// field. The single words older versions stored map onto the nearest style and tone.
    init?(raw: String?) {
        guard let raw = raw?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
        let words = raw.split(separator: " ").map(String.init)
        switch words[0] {
        case "flat", "noise", "gradient", "midnight": style = .flat
        case "paper": style = .flat; tone = .light
        case "glass", "aurora": style = .glass
        default: return nil
        }
        for w in words.dropFirst() {
            let kv = w.split(separator: "=", maxSplits: 1).map(String.init)
            if kv.count == 1, let t = BackgroundTone(rawValue: kv[0]) { tone = t }
            else if kv.count == 2, let v = Double(kv[1]) {
                if kv[0] == "noise" { noise = min(1, max(0, v)) }
                if kv[0] == "see" { seeThrough = min(1, max(0, v)) }
            }
        }
    }

    var raw: String {
        "\(style.rawValue) \(tone.rawValue) noise=\(String(format: "%.2f", noise)) see=\(String(format: "%.2f", seeThrough))"
    }
}

/// A snapshot of the chrome choices, readable from non-isolated Theme helpers. Prefs keeps it current.
struct ChromeLook {
    var background = SpaceBackground()
    var address: AddressPlacement = .top
    var pill: TabPillStyle = .soft
    var switcher: SpaceSwitcherStyle = .tiles
    var switcherPosition: SpaceSwitcherPosition = .bottom
    var cardInset: CGFloat = 8
    var cardRadius: CGFloat = 11
    var density: TabDensity = .regular
    var splitTabs: SplitTabStyle = .hybrid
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

    static func meshPalette(_ hex: String?, hex2: String? = nil, light: Bool = Theme.isLight) -> MeshPalette {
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
        if light {
            let sat = neutral ? s * 0.5 : 0.22
            return MeshPalette(base: hsb(0, sat * 0.35, 0.965), primary: hsb(0, sat, 0.93),
                               warm: far(sat * 0.8, 0.96) ?? hsb(0.08, sat * 0.8, 0.96), cool: far(sat, 0.92) ?? hsb(-0.09, sat * 0.8, 0.93))
        }
        let sat = neutral ? s : min(0.86, max(0.52, s * 1.3))
        return MeshPalette(base: hsb(0, sat * 0.9, 0.34).cappedLuminance(0.05),
                           primary: hsb(0, sat, 0.72).cappedLuminance(0.2),
                           warm: far(sat * 0.9, 0.5)?.cappedLuminance(0.12) ?? hsb(0.07, sat * 0.95, 0.58).cappedLuminance(0.15),
                           cool: far(sat, 0.7)?.cappedLuminance(0.2) ?? hsb(-0.09, sat * 0.95, 0.46).cappedLuminance(0.1))
    }

    /// A small soft-blob bitmap, scaled up by the layer. Radial blobs over a base so it reads as a lit surface and not a
    /// two-stop linear gradient. Low-res is deliberate: the blobs have no detail, and the grain layer hides any banding.
    static func meshImage(_ hex: String?, hex2: String? = nil, light: Bool = false) -> CGImage? {
        let key = "\(hex ?? "-")/\(hex2 ?? "-")/\(light)"
        if let hit = meshCache[key] { return hit }
        let w = 240, h = 150
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let p = meshPalette(hex, hex2: hex2, light: light)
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

    /// A Flat background's surface: the frame tone, or the two-color gradient when a second color is set.
    static func surfaceImage(_ hex: String?, hex2: String?, light: Bool) -> CGImage? {
        if let hex2, !hex2.isEmpty { return meshImage(hex, hex2: hex2, light: light) }
        return solidImage(nsFrame(nsAccent(hex), light: light))
    }

    static func solidImage(_ c: NSColor) -> CGImage? {
        guard let ctx = CGContext(data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.setFillColor((c.usingColorSpace(.sRGB) ?? c).cgColor); ctx.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        return ctx.makeImage()
    }

    /// Glass's tint color: the frame tone leaning dark (so light text holds over a bright desktop) or pale.
    static func glassInk(_ accent: NSColor, light: Bool) -> NSColor {
        let frame = nsFrame(accent, light: light)
        return frame.blended(withFraction: light ? 0.25 : 0.45, of: light ? .white : .black) ?? frame
    }

    /// How strongly the tint covers the glass: the inverse of see-through, never fully clear or fully opaque.
    static func glassTint(_ seeThrough: Double) -> Double { 0.82 - 0.66 * seeThrough }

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
        Color(nsColor: meshPalette(hex, light: false).primary)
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
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the tab look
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

    /// For a panel floating over the page (the peeking sidebar): before macOS 26 the blur takes what's behind it in
    /// the window, not the desktop behind the window.
    func blurWithinWindow() {
        (glass as? NSVisualEffectView)?.blendingMode = .withinWindow
    }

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
        // Overlay keeps the surface's own tone (mid-grey grain is neutral) and only adds contrast, so strong grain reads
        // as texture instead of washing a dark frame toward grey.
        grain.compositingFilter = "overlayBlendMode"
    }

    /// Shows `bg`. Animated, the switch cross-fades every layer together: going to Glass, the blur comes up under the
    /// old surface as it fades out; going from Glass to Flat, the blur stays under the new surface until it has faded
    /// fully in, then hides. `settled` runs once the change is complete (at once when not animated), which is when the
    /// window may turn opaque again.
    func apply(hex: String?, hex2: String? = nil, background bg: SpaceBackground, animated: Bool, settled: (() -> Void)? = nil) {
        lastLook = (hex, hex2, bg)
        mirror?.apply(hex: hex, hex2: hex2, background: bg, animated: animated)
        let duration: CFTimeInterval = 0.42
        let wasTranslucent = !glass.isHidden
        generation += 1
        let gen = generation
        glass.appearance = NSAppearance(named: bg.isLight ? .aqua : .darkAqua)
        if bg.isTranslucent { glass.isHidden = false }
        var image: CGImage?
        var opacity: Float = 1
        let tint = Theme.glassTint(bg.seeThrough)
        let ink = Theme.glassInk(Theme.nsAccent(hex), light: bg.isLight)
        switch bg.style {
        case .flat:
            // One color is a flat tone; a second color turns it into the lit two-color gradient.
            image = Theme.surfaceImage(hex, hex2: hex2, light: bg.isLight)
        case .glass:
            if #available(macOS 26, *) {
                // The glass tints itself; a layer on top would only flatten it.
                image = nil
            } else {
                image = Theme.solidImage(ink)
                opacity = Float(tint)
            }
        }
        CATransaction.begin()
        if animated {
            let ease = CAMediaTimingFunction(name: .easeInEaseOut)
            let fade = CATransition()
            fade.type = .fade; fade.duration = duration; fade.timingFunction = ease
            surface.add(fade, forKey: "contents")
            // View-backed layers don't animate implicitly: the surface's own opacity and the grain fade explicitly.
            for (layer, to) in [(surface, opacity), (grain, Float(bg.grainOpacity))] where layer.opacity != to {
                let a = CABasicAnimation(keyPath: "opacity")
                a.fromValue = layer.presentation()?.opacity ?? layer.opacity
                a.toValue = to
                a.duration = duration; a.timingFunction = ease
                layer.add(a, forKey: "opacity")
            }
        } else {
            CATransaction.setDisableActions(true)
        }
        surface.contents = image
        surface.opacity = opacity
        if #available(macOS 26, *), let g = glass as? NSGlassEffectView {
            // Tint strength follows the See-through slider: from a clearly colored pane to a whisper of the Space color.
            g.tintColor = bg.isTranslucent ? ink.withAlphaComponent(tint) : nil
        }
        grain.opacity = Float(bg.grainOpacity)
        CATransaction.commit()
        glassTint = (bg.style == .glass && bg.isTranslucent) ? ink.withAlphaComponent(tint) : nil
        updateInactiveTint()
        let finish = { [weak self] in
            guard let self, self.generation == gen else { return }
            if !bg.isTranslucent { self.glass.isHidden = true }
            settled?()
        }
        if animated && wasTranslucent && !bg.isTranslucent {
            DispatchQueue.main.asyncAfter(deadline: .now() + duration) { finish() }
        } else {
            finish()
        }
    }
    private var generation = 0

    /// The look last applied, so another background (a glass recording's backdrop) can show the same.
    private(set) var lastLook: (hex: String?, hex2: String?, background: SpaceBackground)?
    /// A copy elsewhere that follows every look this one gets (a Space switch while recording).
    weak var mirror: ChromeBackgroundView?

    /// Round the background's corners (a backdrop window has no window mask to shape it).
    func setCornerRadius(_ r: CGFloat) {
        wantsLayer = true
        layer?.cornerRadius = r
        layer?.cornerCurve = .continuous
        layer?.masksToBounds = true
        if #available(macOS 26, *), let g = glass as? NSGlassEffectView { g.cornerRadius = r }
        if let v = glass as? NSVisualEffectView {
            let mask = NSImage(size: NSSize(width: 2 * r + 1, height: 2 * r + 1), flipped: false) { rect in
                NSColor.black.setFill()
                NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
                return true
            }
            mask.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
            mask.resizingMode = .stretch
            v.maskImage = mask
        }
    }

    /// Liquid Glass drops its tint while its window isn't the active one, so a Glass Space's window went grey whenever
    /// another app was in front. While inactive, the tint is laid on as a layer of its own (on macOS 26 the surface
    /// layer is otherwise empty in Glass), and taken off again when the window is active.
    private var glassTint: NSColor?
    /// The glass's color and how much of it covers what's behind (nil: an opaque background), for a screenshot that
    /// keeps the window see-through.
    var translucentTint: NSColor? { isHidden ? nil : glassTint }
    private var inactiveTint: NSView?
    private var windowObservers: [NSObjectProtocol] = []

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        windowObservers.forEach(NotificationCenter.default.removeObserver)
        windowObservers = []
        guard let window else { return }
        for name in [NSWindow.didBecomeMainNotification, NSWindow.didResignMainNotification,
                     NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
                     NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
            let object: Any? = name.rawValue.hasPrefix("NSApplication") ? nil : window
            windowObservers.append(NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.updateInactiveTint() }
            })
        }
        updateInactiveTint()
    }

    private func updateInactiveTint() {
        guard #available(macOS 26, *) else { return }
        // The window that owns the chrome (a child panel such as the peeking sidebar follows its parent).
        let owner = window.map { $0.parent ?? $0 }
        let active = NSApp.isActive && (owner?.isMainWindow ?? false || owner?.isKeyWindow ?? false)
        guard let tint = glassTint, !active else { inactiveTint?.isHidden = true; return }
        if inactiveTint == nil {
            let v = NSView(frame: bounds)
            v.wantsLayer = true
            v.autoresizingMask = [.width, .height]
            addSubview(v, positioned: .above, relativeTo: glass)
            inactiveTint = v
        }
        inactiveTint?.layer?.backgroundColor = tint.cgColor
        inactiveTint?.isHidden = false
    }
}
