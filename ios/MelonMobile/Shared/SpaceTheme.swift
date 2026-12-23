import SwiftUI
import MelonKit

extension SpaceTheme {
    /// The stored color itself, for small marks (it is never the surface: the Mac always mixes it into a frame tone).
    var accent: Color { Color(rgb) }
    /// The frame tone: the accent over the near-black base (Dark) or over paper (Light). The Flat surface.
    var frame: Color { Color(SpaceColors.frame(rgb, light: isLight)) }
    /// Glass's tint, as the Mac sets it on its window glass: the ink color at the See-through slider's strength.
    var glassTintColor: Color {
        Color(SpaceColors.glassInk(rgb, light: isLight)).opacity(SpaceColors.glassTint(background.seeThrough))
    }
    /// The scheme for content over the Space (text, symbols, controls).
    var colorScheme: ColorScheme { inkIsDark ? .light : .dark }
    /// The scheme for the glass itself: the Mac gives its window glass the background's tone.
    var glassScheme: ColorScheme { isLight ? .light : .dark }
    private var inkColor: Color { inkIsDark ? .black : .white }
    /// The current-item plate (the Mac's active tab pill and current Space in its switcher).
    var pill: Color { inkColor.opacity(ink.pillActive) }
    /// The address field's fill on the Space's surface (the Mac's `frameField`).
    var fieldTint: Color { inkColor.opacity(ink.field) }
    /// The Space's tone for floating glass controls over a page (the bottom toolbar when tinting is on).
    var controlTint: Color { Color(tone).opacity(isLight ? 0.5 : 0.62) }
    /// The start page's accent mark (the Mac's start-page focus ring color): the hue, lifted to read on the frame.
    var mark: Color { Color(SpaceColors.startRing(accentHex, light: isLight)) }
}

extension Color {
    init(_ c: SpaceColors.RGB) { self.init(.sRGB, red: c.r, green: c.g, blue: c.b) }
}


// MARK: - Background

/// The Space's surface: the drawer, the selector and the start page sit on it. The Mac's two backgrounds, painted the
/// way its window paints them: Flat is opaque (the frame tone, or the two-color gradient bitmap stretched over the
/// surface) under film grain; Glass is the system's glass tinted by the ink color. In the drawer (`overGlass`) the
/// panel's real Liquid Glass is underneath and already carries that tint, so Glass and This Phone add nothing on top.
/// Away from glass (the start page) Glass is shown as the Mac judges it: the backdrop it assumes, washed with the tint.
struct SpaceBackgroundView: View {
    var theme: SpaceTheme
    /// Drawn in the drawer, whose panel supplies the real Liquid Glass behind it.
    var overGlass = false
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let t = theme.effective(reduceTransparency: reduceTransparency)
        ZStack {
            if overGlass && !reduceTransparency && t.style != .flat {
                Color.clear
            } else {
                Self.surface(t)
            }
        }
        .ignoresSafeArea()
    }

    @ViewBuilder static func surface(_ t: SpaceTheme) -> some View {
        switch t.style {
        case .liquid:
            t.frame
        case .glass:
            Color(SpaceColors.visibleFrame(t.rgb, t.background))
        case .flat:
            if t.hasGradient, let img = MeshCache.image(t) {
                Image(decorative: img, scale: 1).resizable().interpolation(.medium)
            } else {
                t.frame
            }
            GrainOverlay(opacity: t.background.grainOpacity)
        }
    }

    /// Tint for the drawer's Liquid Glass itself.
    static func glassTint(_ theme: SpaceTheme) -> Color? {
        switch theme.style {
        case .liquid: theme.isLight ? Color.white.opacity(0.18) : Color.black.opacity(0.28)
        case .glass: theme.glassTintColor
        case .flat: nil   // covered by the opaque surface
        }
    }
}

/// One tone for a gradient Space.
@MainActor enum MeshTone {
    static func average(_ t: SpaceTheme) -> SpaceColors.RGB { MeshCache.average(t) }
}

/// The Mac's gradient bitmaps and their average tones, made once per color pair.
@MainActor private enum MeshCache {
    static var images: [String: CGImage] = [:]
    static var averages: [String: SpaceColors.RGB] = [:]
    private static func key(_ t: SpaceTheme) -> String { "\(t.accentHex ?? "-")/\(t.accent2Hex ?? "-")/\(t.isLight)" }
    static func image(_ t: SpaceTheme) -> CGImage? {
        let k = key(t)
        if let hit = images[k] { return hit }
        guard let img = SpaceColors.meshImage(t.accentHex, hex2: t.accent2Hex, light: t.isLight) else { return nil }
        if images.count > 32 { images.removeAll() }
        images[k] = img
        return img
    }
    static func average(_ t: SpaceTheme) -> SpaceColors.RGB {
        let k = key(t)
        if let hit = averages[k] { return hit }
        let avg = SpaceColors.meshAverage(t.accentHex, hex2: t.accent2Hex, light: t.isLight)
        if averages.count > 64 { averages.removeAll() }
        averages[k] = avg
        return avg
    }
}

/// Film grain: the Mac's own tile (MelonKit `SpaceColors.grainBytes`), one speck per device pixel, overlay-blended.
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
        let size = 768
        let provider = CGDataProvider(data: Data(SpaceColors.grainBytes(size)) as CFData)!
        let cg = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: size,
                         space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
                         provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        return UIImage(cgImage: cg)
    }()
}

// MARK: - Space icon

/// A Space's icon: an emoji as text, an SF Symbol name as a symbol, else the first letter.
struct SpaceIcon: View {
    var icon: String?
    var image: String? = nil
    var name: String
    var size: CGFloat = 18

    /// Decoded uploaded icons, by icon id (an id's picture never changes).
    @MainActor private static var decoded: [String: UIImage] = [:]
    @MainActor private static func picture(_ icon: String?, _ data: String?) -> UIImage? {
        guard let icon, icon.hasPrefix("img:") else { return nil }
        if let c = decoded[icon] { return c }
        guard let data, let img = Data(base64Encoded: data).flatMap(UIImage.init(data:)) else { return nil }
        decoded[icon] = img
        return img
    }

    var body: some View {
        Group {
            if let pic = Self.picture(icon, image) {
                Image(uiImage: pic).resizable().interpolation(.high).scaledToFill()
                    .frame(width: size * 1.2, height: size * 1.2)
                    .clipShape(.rect(cornerRadius: size * 0.34, style: .continuous))
            } else if icon?.hasPrefix("img:") == true {
                Text(String(name.first ?? "•").uppercased())
                    .font(.system(size: size * 0.8, weight: .bold, design: .rounded))
            } else if let icon, !icon.isEmpty, icon.unicodeScalars.contains(where: { $0.properties.isEmojiPresentation || $0.value > 0x2000 }),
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
