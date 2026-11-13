import AppKit
import CoreText
import SwiftUI

/// melon.surf's look, for the places Melon speaks as the brand (the first-run guide): the palette the site is served
/// with (its "graphite" look in light mode), Instrument Serif for display type and Inter for text (bundled in
/// Resources/Fonts), and its Bayer-dithered field. Everywhere else the app keeps the system's type and the Space's colors.
enum Brand {
    static let bg = Color(hex: 0xF5F5F3)
    static let fg = Color(hex: 0x1A1B1D)
    static let fgSoft = fg.opacity(0.78)
    static let muted = fg.opacity(0.56)
    static let dim = fg.opacity(0.46)
    static let line = fg.opacity(0.09)
    static let line2 = fg.opacity(0.16)
    static let glass = Color.white.opacity(0.7)
    static let glassHi = Color.black.opacity(0.035)
    static let rind = Color(hex: 0x5F6863)
    /// The rind tone for text and small marks: dark enough to read on the light page.
    static let rindLight = Color(hex: 0x3F4744)
    static let flesh = Color(hex: 0xC9583F)
    /// A warm third tint between rind and flesh, for icons that need one.
    static let cream = Color(hex: 0xA8743F)
    /// The site's dither-field ink in this look.
    static let field: UInt32 = 0xD6D8D9

    private static var registered = false

    /// Registers the bundled faces for this process; until then (or in a build without them) the helpers below fall
    /// back to the system's.
    static func registerFonts() {
        guard !registered else { return }
        registered = true
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("Fonts"),
              let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for url in files where url.pathExtension == "woff2" {
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }

    /// Display type: Instrument Serif, which has one weight (the site sets it at 400 with -0.03em tracking).
    static func serif(_ size: CGFloat, italic: Bool = false) -> Font {
        if let f = NSFont(name: italic ? "InstrumentSerif-Italic" : "InstrumentSerif-Regular", size: size) { return Font(f) }
        let f = Font.system(size: size, weight: .regular, design: .serif)
        return italic ? f.italic() : f
    }

    /// Text: Inter at any weight, through its variable `wght` axis.
    static func sans(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> Font {
        let wght: Double
        switch weight {
        case .medium: wght = 500
        case .semibold: wght = 600
        case .bold: wght = 700
        case .light: wght = 300
        default: wght = 400
        }
        let d = NSFontDescriptor(fontAttributes: [.family: "Inter", .variation: [NSNumber(value: 0x7767_6874): NSNumber(value: wght)]])
        if let f = NSFont(descriptor: d, size: size), f.familyName == "Inter" { return Font(f) }
        return .system(size: size, weight: Font.Weight(weight))
    }
}

private extension Font.Weight {
    init(_ w: NSFont.Weight) {
        switch w {
        case .medium: self = .medium
        case .semibold: self = .semibold
        case .bold: self = .bold
        case .light: self = .light
        default: self = .regular
        }
    }
}

extension Text {
    /// The site's display setting: tight tracking on the serif.
    func display(_ size: CGFloat, italic: Bool = false) -> Text {
        font(Brand.serif(size, italic: italic)).tracking(-0.03 * size)
    }

    /// Small uppercase labels, spaced out.
    func eyebrow() -> Text {
        font(Brand.sans(11, .semibold)).tracking(1.5)
    }
}

// MARK: - Dithered glows

/// The site's section backdrops: soft color blobs, Bayer-dithered at one image pixel per cell and scaled up without
/// smoothing, so they read as a field of dots rather than a gradient.
struct DitherField: View {
    struct Blob: Hashable {
        var x: CGFloat, y: CGFloat, r: CGFloat   // centre and radius as fractions of the height
        var color: UInt32
        var strength: CGFloat = 0.8
    }
    var blobs: [Blob]
    var cell: CGFloat = 3
    /// Draw at this size instead of the space offered (a field laid out for a whole screen, shown through a window).
    var size: CGSize? = nil

    var body: some View {
        Group {
            if let size {
                image(size)
            } else {
                GeometryReader { geo in image(geo.size) }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    @ViewBuilder private func image(_ s: CGSize) -> some View {
        if let img = DitherField.render(blobs, size: s, cell: cell) {
            Image(decorative: img, scale: 1).resizable().interpolation(.none).frame(width: s.width, height: s.height)
        }
    }

    private static let bayer: [CGFloat] = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38,
                                           60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25,
                                           15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21].map { ($0 + 0.5) / 64 }
    private static var cache: [String: CGImage] = [:]

    static func render(_ blobs: [Blob], size: CGSize, cell: CGFloat) -> CGImage? {
        let w = max(1, Int((size.width / cell).rounded())), h = max(1, Int((size.height / cell).rounded()))
        let key = "\(blobs.hashValue)-\(w)x\(h)"
        if let hit = cache[key] { return hit }
        var px = [UInt8](repeating: 0, count: w * h * 4)
        let aspect = CGFloat(w) / CGFloat(h)
        for y in 0..<h {
            for x in 0..<w {
                var best: CGFloat = 0, bi = -1, sum: CGFloat = 0
                for (i, b) in blobs.enumerated() {
                    let dx = (CGFloat(x) / CGFloat(w) - b.x) * aspect, dy = CGFloat(y) / CGFloat(h) - b.y
                    let v = pow(max(0, 1 - (dx * dx + dy * dy).squareRoot() / b.r), 1.8) * b.strength
                    sum += v
                    if v > best { best = v; bi = i }
                }
                guard bi >= 0, min(sum, 1) > bayer[(y % 8) * 8 + x % 8] else { continue }
                let c = blobs[bi].color, o = (y * w + x) * 4
                px[o] = UInt8((c >> 16) & 0xFF); px[o + 1] = UInt8((c >> 8) & 0xFF); px[o + 2] = UInt8(c & 0xFF); px[o + 3] = 255
            }
        }
        let img = px.withUnsafeMutableBytes { buf -> CGImage? in
            CGContext(data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage()
        }
        if cache.count > 24 { cache.removeAll() }
        cache[key] = img
        return img
    }
}

// MARK: - Buttons and cards

/// The site's solid button: ink with light text and a soft shadow; it lifts a point on hover.
struct BrandSolidButton: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Brand.sans(14.5, .medium))
            .foregroundStyle(Brand.bg)
            .padding(.horizontal, 22).frame(height: 42)
            .background(Capsule().fill(hover && enabled ? Brand.fg.opacity(0.86) : Brand.fg))
            .shadow(color: Brand.fg.opacity(enabled ? (hover ? 0.32 : 0.22) : 0), radius: 18, y: 8)
            .contentShape(Capsule())
            .offset(y: hover && enabled && !configuration.isPressed ? -1 : 0)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .opacity(enabled ? 1 : 0.45)
            .onHover { hover = $0 }
            .animation(Motion.anim(.easeOut(duration: 0.18)), value: hover)
            .animation(Motion.anim(.easeOut(duration: 0.08)), value: configuration.isPressed)
    }
}

/// The site's ghost button: a faint fill and hairline over the glass.
struct BrandGhostButton: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Brand.sans(14, .medium))
            .foregroundStyle(Brand.fg)
            .padding(.horizontal, 18).frame(height: 40)
            .background(Capsule().fill(hover ? Brand.fg.opacity(0.07) : Brand.glassHi))
            .overlay(Capsule().strokeBorder(hover ? Brand.dim : Brand.line2))
            .contentShape(Capsule())
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .opacity(enabled ? 1 : 0.45)
            .onHover { hover = $0 }
            .animation(Motion.anim(.easeOut(duration: 0.18)), value: hover)
    }
}

extension View {
    /// The site's glass panels: a dim green-black fill with a hairline edge and a faint top light.
    func brandCard(_ radius: CGFloat = 18) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return background(shape.fill(Brand.glass))
            .background(shape.fill(LinearGradient(colors: [Brand.fg.opacity(0.05), .clear], startPoint: .top, endPoint: .center)))
            .overlay(shape.strokeBorder(Brand.line2, lineWidth: 0.75))
    }
}
