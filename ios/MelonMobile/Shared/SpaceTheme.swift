import SwiftUI
import MelonKit

/// Space colors and backgrounds, following the desktop's `Theme` + `SpaceBackground` (macos/Sources/Melon/UI/ChromeLook.swift)
/// closely enough that a Space looks like itself on the phone.
struct SpaceTheme: Equatable {
    /// `liquid` is This Phone's own: the system's Liquid Glass over whatever is behind the drawer.
    enum Style: Equatable { case flat, gradient, aurora, glass, midnight, paper, liquid }

    var accentHex: String?
    var accent2Hex: String?
    var style: Style
    var isLight: Bool
    /// Flat: grain strength 0…1.
    var noise: Double
    /// Glass: how much shows through 0…1.
    var seeThrough: Double

    static let melonGreen = "#7AC74F"
    /// A private window's fixed color (the desktop's `Theme.privateAccent`), never a Space's.
    static let privateAccent = "#4B3F72"

    init(accent: String?, accent2: String? = nil, background raw: String?) {
        accentHex = accent; accent2Hex = accent2
        style = .flat; isLight = false; noise = 0.5; seeThrough = 0.5
        let words = (raw ?? "").trimmingCharacters(in: .whitespaces).split(separator: " ").map(String.init)
        switch words.first {
        case "gradient": style = .gradient
        case "aurora": style = .aurora
        case "glass": style = .glass
        case "midnight": style = .midnight
        case "paper": style = .paper; isLight = true
        case "liquid": style = .liquid
        default: style = .flat
        }
        for w in words.dropFirst() {
            let kv = w.split(separator: "=", maxSplits: 1).map(String.init)
            if kv.count == 1 { if kv[0] == "light" { isLight = true } else if kv[0] == "dark" { isLight = false } }
            else if kv.count == 2, let v = Double(kv[1]) {
                if kv[0] == "noise" { noise = min(1, max(0, v)) }
                if kv[0] == "see" { seeThrough = min(1, max(0, v)) }
            }
        }
        // A flat background with a second color is the desktop's lit two-color gradient.
        if style == .flat, let a2 = accent2, !a2.isEmpty { style = .gradient }
    }

    init(space: SyncedSpace) { self.init(accent: space.accent, accent2: space.accent2, background: space.background) }

    /// This Phone is neutral (no Space color of its own): graphite on Liquid Glass.
    static let phone = SpaceTheme(accent: "#A3A6AD", background: "liquid dark")
    static let phoneLight = SpaceTheme(accent: "#6C6F76", background: "liquid light")
    static let privateBrowsing = SpaceTheme(accent: privateAccent, background: "midnight dark noise=0.35")

    var accent: Color { Color(hex: accentHex) ?? Color(hex: Self.melonGreen)! }
    var accent2: Color { Color(hex: accent2Hex) ?? accent.hueShifted(-0.09) }

    /// The desktop's frame tone: the accent over a near-black base (dark) or over paper (light).
    var frame: Color {
        let a = UIColor(accent)
        if isLight { return Color(uiColor: UIColor(red: 0xF5/255, green: 0xF3/255, blue: 0xEF/255, alpha: 1).mixed(with: a, 0.20)) }
        return Color(uiColor: UIColor(red: 0x12/255, green: 0x12/255, blue: 0x14/255, alpha: 1).mixed(with: a, 0.66))
    }

    /// Glass tint strength, the inverse of see-through (desktop `Theme.glassTint`).
    var glassTint: Double { 0.82 - 0.66 * seeThrough }

    var colorScheme: ColorScheme { isLight ? .light : .dark }

    /// The tint for floating glass controls over this Space's surface.
    var controlTint: Color { accent.opacity(isLight ? 0.18 : 0.28) }
}

// MARK: - Background

/// The Space's surface: the drawer and the selector sit on it. Approximates the desktop styles without the desktop's
/// wallpaper. Away from the drawer (`overGlass` false) Glass is a tinted material over a soft mesh; in the drawer the
/// panel's real Liquid Glass is underneath, so each style becomes a layer on that glass the way its desktop style means
/// it: Glass and This Phone let the page show through, Gradient, Aurora and Midnight lay their colors over the glass as
/// a translucent wash, and the opaque desktop looks (Noise/flat, Paper) stay opaque.
struct SpaceBackgroundView: View {
    var theme: SpaceTheme
    /// Drawn in the drawer, whose panel supplies the real Liquid Glass behind it.
    var overGlass = false
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        ZStack {
            if overGlass && !reduceTransparency {
                glassLayer
            } else {
                surface
            }
        }
        .ignoresSafeArea()
    }

    /// What a style adds on top of the drawer's glass.
    @ViewBuilder private var glassLayer: some View {
        switch theme.style {
        case .liquid:
            Color.clear
        case .glass:
            // The desktop's see-through setting decides how much of the page shows.
            theme.frame.opacity(theme.glassTint * 0.75)
        case .gradient:
            MeshSurface(theme: theme).opacity(theme.isLight ? 0.55 : 0.62)
            GrainOverlay(opacity: grainOpacity * 0.6)
        case .aurora:
            MeshSurface(theme: theme, aurora: true).opacity(theme.isLight ? 0.55 : 0.62)
            GrainOverlay(opacity: grainOpacity * 0.6)
        case .midnight:
            LinearGradient(colors: [Color(white: 0.04).opacity(0.82), theme.frame.opacity(0.6), Color(white: 0.02).opacity(0.85)],
                           startPoint: .top, endPoint: .bottom)
            GrainOverlay(opacity: grainOpacity)
        case .flat, .paper:
            surface
        }
    }

    /// The opaque look (and every look with Reduce Transparency on).
    @ViewBuilder private var surface: some View {
        switch theme.style {
        case .flat, .paper, .liquid:
            theme.frame
        case .gradient:
            MeshSurface(theme: theme)
        case .aurora:
            MeshSurface(theme: theme, aurora: true)
        case .midnight:
            LinearGradient(colors: [Color(white: 0.04), theme.frame.opacity(0.9), Color(white: 0.02)],
                           startPoint: .top, endPoint: .bottom)
        case .glass:
            MeshSurface(theme: theme)
            if reduceTransparency {
                theme.frame
            } else {
                Rectangle().fill(.ultraThinMaterial)
                theme.frame.opacity(theme.glassTint)
            }
        }
        if theme.style != .glass && theme.style != .liquid {
            GrainOverlay(opacity: grainOpacity)
        }
    }

    /// Tint for the drawer's Liquid Glass itself, so the glass reads as this Space even where its layer is thin.
    static func glassTint(_ theme: SpaceTheme) -> Color {
        switch theme.style {
        case .liquid: theme.isLight ? Color.white.opacity(0.18) : Color.black.opacity(0.28)
        case .midnight: Color.black.opacity(0.4)
        default: theme.accent.opacity(theme.isLight ? 0.16 : 0.26)
        }
    }

    private var grainOpacity: Double {
        let n = theme.style == .midnight ? 0.35 : theme.noise
        return n * 0.5 * (theme.isLight ? 1 : 0.75)
    }
}

/// Soft radial blobs over a base, the desktop's `meshImage` palette.
private struct MeshSurface: View {
    var theme: SpaceTheme
    var aurora = false

    var body: some View {
        let base = theme.frame
        let primary = theme.accent.opacity(theme.isLight ? 0.45 : 0.85)
        let warm = theme.accent2.opacity(theme.isLight ? 0.4 : 0.7)
        let cool = theme.accent.hueShifted(aurora ? 0.33 : -0.09).opacity(theme.isLight ? 0.35 : 0.6)
        GeometryReader { geo in
            let w = geo.size.width, h = geo.size.height, r = max(w, h)
            ZStack {
                base
                RadialGradient(colors: [primary, .clear], center: UnitPoint(x: 0.05, y: 0.08), startRadius: 0, endRadius: r * 0.75)
                RadialGradient(colors: [warm, .clear], center: UnitPoint(x: 0.62, y: aurora ? 0.45 : -0.05), startRadius: 0, endRadius: r * 0.6)
                RadialGradient(colors: [cool, .clear], center: UnitPoint(x: 0.92, y: 0.9), startRadius: 0, endRadius: r * 0.72)
                if !theme.isLight { Color.black.opacity(0.18) }
            }
            .frame(width: w, height: h)
        }
    }
}

/// Film grain: seeded grey noise tiled with an overlay blend (the desktop's `Theme.grain`).
struct GrainOverlay: View {
    var opacity: Double
    @Environment(\.displayScale) private var displayScale
    var body: some View {
        if opacity > 0.001 {
            Rectangle()
                .fill(ImagePaint(image: Image(uiImage: Self.tile), scale: 1 / max(1, displayScale)))
                .blendMode(.overlay)
                .opacity(opacity)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    static let tile: UIImage = {
        let size = 256
        var rng = SeededRandom(seed: 0x6D656C6F6E)
        var bytes = [UInt8](repeating: 0, count: size * size)
        for i in 0..<bytes.count {
            // Approximately Gaussian: average of three uniforms around mid grey.
            let v = (Double(rng.next() % 256) + Double(rng.next() % 256) + Double(rng.next() % 256)) / 3
            bytes[i] = UInt8(max(0, min(255, 128 + (v - 128) * 1.6)))
        }
        let provider = CGDataProvider(data: Data(bytes) as CFData)!
        let cg = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: size,
                         space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
                         provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        return UIImage(cgImage: cg)
    }()
}

struct SeededRandom {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}

// MARK: - Color helpers

extension Color {
    init?(hex: String?) {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }
        if s.hasPrefix("#") { s.removeFirst() }
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(.sRGB, red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }

    func hueShifted(_ delta: Double) -> Color {
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(self).getHue(&h, saturation: &s, brightness: &b, alpha: &a)
        var nh = (h + delta).truncatingRemainder(dividingBy: 1); if nh < 0 { nh += 1 }
        return Color(hue: nh, saturation: s, brightness: b, opacity: a)
    }
}

extension UIColor {
    func mixed(with other: UIColor, _ fraction: CGFloat) -> UIColor {
        var r1: CGFloat = 0, g1: CGFloat = 0, b1: CGFloat = 0, a1: CGFloat = 0
        var r2: CGFloat = 0, g2: CGFloat = 0, b2: CGFloat = 0, a2: CGFloat = 0
        getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
        other.getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
        let f = min(1, max(0, fraction))
        return UIColor(red: r1 + (r2 - r1) * f, green: g1 + (g2 - g1) * f, blue: b1 + (b2 - b1) * f, alpha: a1 + (a2 - a1) * f)
    }
}

// MARK: - Space icon

/// A Space's icon: an emoji as text, an SF Symbol name as a symbol, else the first letter.
struct SpaceIcon: View {
    var icon: String?
    var name: String
    var size: CGFloat = 18

    var body: some View {
        Group {
            if let icon, !icon.isEmpty, icon.unicodeScalars.contains(where: { $0.properties.isEmojiPresentation || $0.value > 0x2000 }),
               !icon.contains(".") {
                Text(icon).font(.system(size: size))
            } else if let icon, !icon.isEmpty, UIImage(systemName: icon) != nil {
                Image(systemName: icon).font(.system(size: size * 0.85, weight: .semibold))
            } else {
                Text(String(name.first ?? "•").uppercased())
                    .font(.system(size: size * 0.8, weight: .bold, design: .rounded))
            }
        }
        .frame(width: size * 1.4, height: size * 1.4)
        .accessibilityHidden(true)
    }
}
