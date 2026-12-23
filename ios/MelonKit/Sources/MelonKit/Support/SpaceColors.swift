import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// A Space's colors, worked out the way the Mac app does it (macos/Sources/Melon/UI/Theme.swift and ChromeLook.swift), so a
/// Space looks like itself on the phone. Pure math on sRGB values, no UIKit/AppKit.
///
/// The Mac mixes colors with `NSColor.blended(withFraction:of:)` and builds its palette with `NSColor(calibratedHue:…)`.
/// Both work in Generic RGB (gamma 1.8, ColorSync's own primaries), not sRGB, which makes every mix lighter and
/// more saturated than a plain sRGB mix: melon green over the dark base is #5B933D on the Mac and #578A3B as an sRGB
/// mix. This file does the same conversion, from the profiles' own primaries and curves.
///
/// `SpaceColorsTests` checks every function against outputs the Mac app's own functions wrote
/// (Tests/Fixtures/space-colors.json, from the Mac's `SpaceColorFixtureTests`).
public enum SpaceColors {
    /// An sRGB color, components 0…1.
    public struct RGB: Equatable, Hashable, Sendable {
        public var r: Double, g: Double, b: Double
        public init(_ r: Double, _ g: Double, _ b: Double) { self.r = r; self.g = g; self.b = b }
        public init(hex v: UInt32) {
            self.init(Double((v >> 16) & 0xFF) / 255, Double((v >> 8) & 0xFF) / 255, Double(v & 0xFF) / 255)
        }
        /// "#rrggbb", rounded.
        public var hex: String {
            func c(_ v: Double) -> Int { Int((min(1, max(0, v)) * 255).rounded()) }
            return String(format: "#%02X%02X%02X", c(r), c(g), c(b))
        }
        /// Rec. 601 luma, what the Mac's ink choice uses.
        public var luma: Double { 0.299 * r + 0.587 * g + 0.114 * b }
        /// WCAG relative luminance.
        public var luminance: Double { 0.2126 * SpaceColors.decode(r) + 0.7152 * SpaceColors.decode(g) + 0.0722 * SpaceColors.decode(b) }
        public static let black = RGB(0, 0, 0)
        public static let white = RGB(1, 1, 1)
    }

    // MARK: Accent

    /// The Mac's color when a Space has none: a neutral slate, not melon green.
    public static let defaultAccent: UInt32 = 0x6B7280
    /// A private window's fixed color (never a Space's).
    public static let privateAccent = "#4B3F72"

    /// A stored accent ("7AC74F" or "#7AC74F") as the Mac reads it; anything unreadable is the default slate.
    public static func accent(_ hex: String?) -> RGB { RGB(hex: accentValue(hex)) }

    /// The Mac's parse: strip "#", read the rest as hex.
    public static func accentValue(_ hex: String?) -> UInt32 {
        guard let hex, let v = UInt32(hex.replacingOccurrences(of: "#", with: ""), radix: 16) else { return defaultAccent }
        return v
    }

    /// Whether a second color is set (it turns a Flat background into the two-color gradient).
    public static func hasSecond(_ hex2: String?) -> Bool { !(hex2 ?? "").isEmpty }

    // MARK: Frame (Theme.nsFrame and friends)

    static let darkBase = RGB(hex: 0x121214)
    static let paper = RGB(hex: 0xF5F3EF)

    /// The window frame's tone: the accent over a near-black base (dark) or over paper (light). `Theme.nsFrame`.
    public static func frame(_ accent: RGB, light: Bool) -> RGB {
        light ? blend(paper, accent, 0.20) : blend(darkBase, accent, 0.66)
    }

    /// Glass's tint color: the frame leaning dark, or pale. `Theme.glassInk`.
    public static func glassInk(_ accent: RGB, light: Bool) -> RGB {
        let f = frame(accent, light: light)
        return light ? blend(f, .white, 0.25) : blend(f, .black, 0.45)
    }

    /// How strongly the tint covers the glass, the inverse of see-through. `Theme.glassTint`.
    public static func glassTint(_ seeThrough: Double) -> Double { 0.82 - 0.66 * seeThrough }

    /// The backdrop the Mac assumes behind Glass when it decides on ink (a dark or a pale blur).
    public static func glassBackdrop(light: Bool) -> RGB { light ? RGB(0.90, 0.90, 0.91) : RGB(0.16, 0.16, 0.17) }

    /// What the frame really looks like: the frame tone for Flat; for Glass the backdrop with the tint as strong as
    /// see-through leaves it. `Theme.nsVisibleFrame`.
    public static func visibleFrame(_ accent: RGB, _ bg: SpaceBackground) -> RGB {
        guard bg.style == .glass else { return frame(accent, light: bg.isLight) }
        return blend(glassBackdrop(light: bg.isLight), glassInk(accent, light: bg.isLight), glassTint(bg.seeThrough))
    }

    /// Whether text on this frame is dark. The Mac decides by what is visible, not by the tone: a pale color at high
    /// see-through over dark glass gets light text, and a near-white Dark Flat gets dark text. `Theme.inkIsDark`.
    public static func inkIsDark(_ accent: RGB, on bg: SpaceBackground) -> Bool { visibleFrame(accent, bg).luma > 0.6 }

    /// The Mac's foreground opacities over a frame (`Theme.frameText…`, `framePill`, `frameField`), black on light
    /// frames, white on dark ones.
    public struct Ink: Equatable, Sendable {
        public var dark: Bool
        public var text: Double, muted: Double, faint: Double
        public var pillActive: Double, pillHover: Double, field: Double
        public init(dark: Bool, increaseContrast: Bool = false) {
            self.dark = dark
            if dark {
                text = 0.92; muted = increaseContrast ? 0.85 : 0.62; faint = increaseContrast ? 0.72 : 0.45
                pillActive = 0.13; pillHover = 0.06; field = 0.055
            } else {
                text = 0.95; muted = increaseContrast ? 0.92 : 0.74; faint = increaseContrast ? 0.80 : 0.52
                pillActive = 0.16; pillHover = 0.06; field = 0.095
            }
        }
    }

    // MARK: Gradient palette (Theme.meshPalette / meshImage)

    public struct MeshPalette: Equatable, Sendable {
        public var base: RGB, primary: RGB, warm: RGB, cool: RGB
    }

    /// The colors a Space's gradient is built from: the accent's hue family with saturation lifted and luminance capped
    /// (dark), or pale (light); a second color takes the far side.
    public static func meshPalette(_ hex: String?, hex2: String? = nil, light: Bool) -> MeshPalette {
        let (h, s, _) = hsb(accent(hex))
        let neutral = s < 0.14
        func make(_ dh: Double, _ sat: Double, _ bri: Double) -> RGB {
            var nh = (h + dh).truncatingRemainder(dividingBy: 1); if nh < 0 { nh += 1 }
            return calibratedHSB(nh, sat, bri)
        }
        var second: (h: Double, s: Double)?
        if hasSecond(hex2) { let (h2, s2, _) = hsb(accent(hex2)); second = (h2, s2) }
        func far(_ sat: Double, _ bri: Double) -> RGB? {
            guard let second else { return nil }
            let scale = second.s < 0.14 ? second.s / max(sat, 0.01) : 1
            return calibratedHSB(second.h, sat * scale, bri)
        }
        if light {
            let sat = neutral ? s * 0.5 : 0.22
            return MeshPalette(base: make(0, sat * 0.35, 0.965), primary: make(0, sat, 0.93),
                               warm: far(sat * 0.8, 0.96) ?? make(0.08, sat * 0.8, 0.96),
                               cool: far(sat, 0.92) ?? make(-0.09, sat * 0.8, 0.93))
        }
        let sat = neutral ? s : min(0.86, max(0.52, s * 1.3))
        return MeshPalette(base: capped(make(0, sat * 0.9, 0.34), 0.05),
                           primary: capped(make(0, sat, 0.72), 0.2),
                           warm: far(sat * 0.9, 0.5).map { capped($0, 0.12) } ?? capped(make(0.07, sat * 0.95, 0.58), 0.15),
                           cool: far(sat, 0.7).map { capped($0, 0.2) } ?? capped(make(-0.09, sat * 0.95, 0.46), 0.1))
    }

    #if canImport(CoreGraphics)
    /// The Mac's gradient bitmap, pixel for pixel: three soft radial blobs over the base, 240×150, stretched over the
    /// surface. Rows run top-down in the returned image (the Mac draws with CG's bottom-left origin; so does this).
    public static func meshImage(_ hex: String?, hex2: String? = nil, light: Bool) -> CGImage? {
        let w = 240, h = 150
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let p = meshPalette(hex, hex2: hex2, light: light)
        func cg(_ c: RGB, _ a: Double) -> CGColor { CGColor(colorSpace: space, components: [c.r, c.g, c.b, a])! }
        ctx.setFillColor(cg(p.base, 1)); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        func blob(_ c: RGB, _ x: Double, _ y: Double, _ r: Double) {
            let center = CGPoint(x: x * Double(w), y: y * Double(h))
            guard let g = CGGradient(colorsSpace: space, colors: [cg(c, 1), cg(c, 0.55), cg(c, 0)] as CFArray,
                                     locations: [0, 0.45, 1]) else { return }
            ctx.drawRadialGradient(g, startCenter: center, startRadius: 0, endCenter: center, endRadius: r * Double(w),
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        blob(p.cool, 0.92, 0.10, 0.72)
        blob(p.warm, 0.62, 1.05, 0.62)
        blob(p.primary, 0.05, 0.92, 0.70)
        return ctx.makeImage()
    }

    /// The average color of the gradient, for places that need one tone for a gradient Space (chips, controls).
    public static func meshAverage(_ hex: String?, hex2: String? = nil, light: Bool) -> RGB {
        guard let img = meshImage(hex, hex2: hex2, light: light), let data = img.dataProvider?.data,
              let p = CFDataGetBytePtr(data) else { return frame(accent(hex), light: light) }
        var r = 0.0, g = 0.0, b = 0.0
        let n = img.width * img.height, row = img.bytesPerRow
        for y in 0..<img.height { for x in 0..<img.width {
            let o = y * row + x * 4
            r += Double(p[o]); g += Double(p[o + 1]); b += Double(p[o + 2])
        } }
        return RGB(r / Double(n) / 255, g / Double(n) / 255, b / Double(n) / 255)
    }
    #else
    public static func meshAverage(_ hex: String?, hex2: String? = nil, light: Bool) -> RGB {
        let p = meshPixels(hex, hex2: hex2, light: light)
        var r = 0.0, g = 0.0, b = 0.0
        for o in stride(from: 0, to: p.count, by: 4) { r += Double(p[o]); g += Double(p[o + 1]); b += Double(p[o + 2]) }
        let n = Double(p.count / 4) * 255
        return RGB(r / n, g / n, b / n)
    }
    #endif

    /// `meshImage` without CoreGraphics (Android): the same base and three radial blobs, as opaque RGBA rows, top first.
    public static func meshPixels(_ hex: String?, hex2: String? = nil, light: Bool, width w: Int = 240, height h: Int = 150) -> [UInt8] {
        let p = meshPalette(hex, hex2: hex2, light: light)
        let blobs: [(RGB, Double, Double, Double)] = [(p.cool, 0.92, 0.10, 0.72), (p.warm, 0.62, 1.05, 0.62), (p.primary, 0.05, 0.92, 0.70)]
        var out = [UInt8](repeating: 255, count: w * h * 4)
        for row in 0..<h {
            let y = Double(h) - Double(row) - 0.5   // CoreGraphics counts from the bottom
            for col in 0..<w {
                let x = Double(col) + 0.5
                var r = p.base.r, g = p.base.g, b = p.base.b
                for (c, cx, cy, radius) in blobs {
                    let dx = x - cx * Double(w), dy = y - cy * Double(h)
                    let t = (dx * dx + dy * dy).squareRoot() / (radius * Double(w))
                    guard t < 1 else { continue }
                    let a = t < 0.45 ? 1 - t / 0.45 * 0.45 : 0.55 * (1 - (t - 0.45) / 0.55)
                    r += (c.r - r) * a; g += (c.g - g) * a; b += (c.b - b) * a
                }
                let o = (row * w + col) * 4
                out[o] = UInt8((r * 255).rounded()); out[o + 1] = UInt8((g * 255).rounded()); out[o + 2] = UInt8((b * 255).rounded())
            }
        }
        return out
    }

    /// The start page's accent (its focus ring, `StartPage.palette(…).ring` on the Mac): the Space's hue, lifted so it
    /// reads on the frame whatever the stored color's own brightness.
    public static func startRing(_ hex: String?, light: Bool) -> RGB {
        let (h, s, _) = hsb(accent(hex))
        let sat = s < 0.14 ? s : min(0.78, max(0.5, s))
        return light ? calibratedHSB(h, sat, 0.55) : calibratedHSB(h, sat * 0.75, 0.82)
    }

    // MARK: Film grain (Theme.grain)

    /// The Mac's grain tile: Gaussian-ish grey noise from a fixed SplitMix64 stream, `px`×`px` bytes (one speck per
    /// device pixel). Overlay-blended at `SpaceBackground.grainOpacity`.
    public static func grainBytes(_ px: Int = 768) -> [UInt8] {
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        func next() -> Double {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return Double((z ^ (z >> 31)) >> 11) / Double(1 << 53)
        }
        var bytes = [UInt8](repeating: 128, count: px * px)
        for i in 0..<bytes.count {
            let g = (next() + next() + next() + next() - 2) / 0.577
            bytes[i] = UInt8(max(0, min(255, 128 + g * 38)))
        }
        return bytes
    }

    // MARK: Color math

    /// `NSColor.blended(withFraction:of:)`: a straight mix in Generic RGB, back to sRGB.
    public static func blend(_ a: RGB, _ b: RGB, _ fraction: Double) -> RGB {
        let f = min(1, max(0, fraction))
        let x = toGeneric(a), y = toGeneric(b)
        return fromGeneric((x.0 + (y.0 - x.0) * f, x.1 + (y.1 - x.1) * f, x.2 + (y.2 - x.2) * f))
    }

    /// Hue, saturation, brightness of an sRGB color (`NSColor.getHue` on an sRGB color), each 0…1.
    public static func hsb(_ c: RGB) -> (Double, Double, Double) {
        let mx = max(c.r, c.g, c.b), mn = min(c.r, c.g, c.b), d = mx - mn
        let s = mx == 0 ? 0 : d / mx
        guard d > 0 else { return (0, s, mx) }
        var h: Double
        if mx == c.r { h = (c.g - c.b) / d } else if mx == c.g { h = 2 + (c.b - c.r) / d } else { h = 4 + (c.r - c.g) / d }
        h /= 6; if h < 0 { h += 1 }
        return (h, s, mx)
    }

    /// `NSColor(calibratedHue:saturation:brightness:)` in sRGB: HSB is taken in Generic RGB.
    public static func calibratedHSB(_ h: Double, _ s: Double, _ b: Double) -> RGB {
        let s = min(1, max(0, s)), b = min(1, max(0, b))
        let hh = (h - floor(h)) * 6, i = Int(hh) % 6, f = hh - floor(hh)
        let p = b * (1 - s), q = b * (1 - s * f), t = b * (1 - s * (1 - f))
        let rgb: (Double, Double, Double)
        switch i {
        case 0: rgb = (b, t, p)
        case 1: rgb = (q, b, p)
        case 2: rgb = (p, b, t)
        case 3: rgb = (p, q, b)
        case 4: rgb = (t, p, b)
        default: rgb = (b, p, q)
        }
        return fromGeneric(rgb)
    }

    /// Darkens until relative luminance is at most `limit` (the Mac's `cappedLuminance`).
    static func capped(_ c: RGB, _ limit: Double) -> RGB {
        var c = c
        for _ in 0..<24 {
            if c.luminance <= limit { break }
            c = RGB(c.r * 0.96, c.g * 0.96, c.b * 0.96)
        }
        return c
    }

    // sRGB and Generic RGB as ColorSync defines them: the profiles' D50 primaries, sRGB's curve, and Generic RGB's
    // gamma 1.8 (461/256) with ColorSync's slope-16 linear toe.
    private static let srgbToGenericM: [[Double]] = [
        [0.9748491797477007, 0.02730955610966678, -0.0021511098458265043],
        [-0.020014545215952802, 1.054191992763122, -0.034223538833221254],
        [0.0016844140792443077, 0.0015574332292297988, 0.996742595188067],
    ]
    private static let genericToSrgbM: [[Double]] = [
        [1.0252521192065478, -0.026561770636452986, 0.0013006288137804023],
        [0.019407870427636306, 0.9480428846407376, 0.03259330051315311],
        [-0.0017629181045961222, -0.00143645157511757, 1.003214924435504],
    ]
    private static let gamma = 461.0 / 256
    private static let toe = pow(16.0, -gamma / (gamma - 1))

    static func decode(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
    static func encode(_ v: Double) -> Double { v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1 / 2.4) - 0.055 }
    private static func clamp(_ v: Double) -> Double { min(1, max(0, v)) }
    private static func apply(_ m: [[Double]], _ v: (Double, Double, Double)) -> (Double, Double, Double) {
        (m[0][0] * v.0 + m[0][1] * v.1 + m[0][2] * v.2,
         m[1][0] * v.0 + m[1][1] * v.1 + m[1][2] * v.2,
         m[2][0] * v.0 + m[2][1] * v.1 + m[2][2] * v.2)
    }
    static func toGeneric(_ c: RGB) -> (Double, Double, Double) {
        func enc(_ x: Double) -> Double { let x = clamp(x); return x < toe ? 16 * x : pow(x, 1 / gamma) }
        let l = apply(srgbToGenericM, (decode(c.r), decode(c.g), decode(c.b)))
        return (enc(l.0), enc(l.1), enc(l.2))
    }
    static func fromGeneric(_ v: (Double, Double, Double)) -> RGB {
        func dec(_ y: Double) -> Double { let y = clamp(y); return y < 16 * toe ? y / 16 : pow(y, gamma) }
        let l = apply(genericToSrgbM, (dec(v.0), dec(v.1), dec(v.2)))
        return RGB(encode(clamp(l.0)), encode(clamp(l.1)), encode(clamp(l.2)))
    }
}

/// A Space's window background as the Mac stores it (`SpaceBackground` in macos/…/ChromeLook.swift): style Flat or
/// Glass, tone Dark or Light, grain for Flat, see-through for Glass. One string in the Space record, e.g.
/// `"glass light noise=0.50 see=0.62"`; the single words older versions stored map onto the nearest style and tone.
public struct SpaceBackground: Equatable, Hashable, Sendable {
    public enum Style: String, Sendable { case flat, glass }
    public var style: Style = .flat
    public var isLight = false
    /// Flat: film-grain strength 0…1.
    public var noise = 0.5
    /// Glass: how much shows through 0…1.
    public var seeThrough = 0.5

    public init(style: Style = .flat, light: Bool = false, noise: Double = 0.5, seeThrough: Double = 0.5) {
        self.style = style; self.isLight = light; self.noise = noise; self.seeThrough = seeThrough
    }

    /// nil for an empty or unknown first word (the Mac then uses its own default background).
    public init?(raw: String?) {
        guard let raw = raw?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
        let words = raw.split(separator: " ").map(String.init)
        switch words[0] {
        case "flat", "noise", "gradient", "midnight": style = .flat
        case "paper": style = .flat; isLight = true
        case "glass", "aurora": style = .glass
        default: return nil
        }
        for w in words.dropFirst() {
            let kv = w.split(separator: "=", maxSplits: 1).map(String.init)
            if kv.count == 1 {
                if kv[0] == "light" { isLight = true } else if kv[0] == "dark" { isLight = false }
            } else if kv.count == 2, let v = Double(kv[1]) {
                if kv[0] == "noise" { noise = min(1, max(0, v)) }
                if kv[0] == "see" { seeThrough = min(1, max(0, v)) }
            }
        }
    }

    public var raw: String {
        "\(style.rawValue) \(isLight ? "light" : "dark") noise=\(String(format: "%.2f", noise)) see=\(String(format: "%.2f", seeThrough))"
    }

    /// The grain layer's opacity (overlay blend). Glass carries none.
    public var grainOpacity: Double { style == .flat ? noise * 0.5 * (isLight ? 1 : 0.75) : 0 }

    /// What renders under Reduce Transparency: Glass becomes Flat in the same tone.
    public func effective(reduceTransparency: Bool) -> SpaceBackground {
        guard reduceTransparency, style == .glass else { return self }
        var flat = self; flat.style = .flat; return flat
    }
}
