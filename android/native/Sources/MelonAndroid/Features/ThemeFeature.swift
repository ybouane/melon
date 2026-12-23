import Foundation
import MelonKit

/// A Space's colors as Kotlin paints them, from the same math as iOS and the Mac (`SpaceTheme`). ARGB integers.
struct ThemeState: Encodable {
    var style: String
    var light: Bool
    var inkIsDark: Bool
    var accent: UInt32
    var frame: UInt32
    var tone: UInt32
    /// The surface where no glass is: what Glass looks like over the Mac's assumed backdrop.
    var surface: UInt32
    var glassTint: UInt32
    var mark: UInt32
    var pillAlpha: Double
    var fieldAlpha: Double
    var grain: Double
    var accentHex: String?
    var accent2Hex: String?

    init(_ t: SpaceTheme) {
        func argb(_ c: SpaceColors.RGB, _ a: Double = 1) -> UInt32 {
            func byte(_ v: Double) -> UInt32 { UInt32((min(1, max(0, v)) * 255).rounded()) }
            return byte(a) << 24 | byte(c.r) << 16 | byte(c.g) << 8 | byte(c.b)
        }
        style = switch t.style {
        case .flat: "flat"
        case .glass: "glass"
        case .liquid: "liquid"
        }
        light = t.isLight
        inkIsDark = t.inkIsDark
        accent = argb(t.rgb)
        frame = argb(SpaceColors.frame(t.rgb, light: t.isLight))
        tone = argb(t.tone)
        surface = argb(t.style == .glass ? SpaceColors.visibleFrame(t.rgb, t.background) : SpaceColors.frame(t.rgb, light: t.isLight))
        glassTint = argb(SpaceColors.glassInk(t.rgb, light: t.isLight), SpaceColors.glassTint(t.background.seeThrough))
        mark = argb(SpaceColors.startRing(t.accentHex, light: t.isLight))
        pillAlpha = t.ink.pillActive
        fieldAlpha = t.ink.field
        grain = t.style == .flat ? t.background.grainOpacity : 0
        accentHex = t.accentHex
        accent2Hex = t.accent2Hex
    }
}

enum ThemeFeature {
    private struct Mesh: Decodable {
        var accent: String?
        var accent2: String?
        var light: Bool
        var width: Int
        var height: Int
    }

    static func register() {
        /// A two-color Space's gradient, RGBA.
        Bridge.query("theme.mesh") { (p: Mesh) in
            Data(SpaceColors.meshPixels(p.accent, hex2: p.accent2, light: p.light, width: p.width, height: p.height)).base64EncodedString()
        }
        /// The Mac's film grain tile, one byte a pixel.
        Bridge.query("theme.grain") { Data(SpaceColors.grainBytes(384)).base64EncodedString() }
    }
}
