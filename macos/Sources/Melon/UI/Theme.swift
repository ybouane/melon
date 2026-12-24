import SwiftUI
import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins

/// The measurements every toolbar and sidebar-header control is laid out by, so the gaps between them match.
enum ChromeMetrics {
    /// The hit box of a pane header's icon button.
    static let button: CGFloat = 30
    /// The hit box of a button in the sidebar's top strip (narrower, so the row fits beside the traffic lights).
    static let sidebarButton: CGFloat = 28
    /// Between a header's neighbouring buttons, and between a button and the address field.
    static let spacing: CGFloat = 1
    /// The inset at either end of a header or sidebar strip.
    static let edge: CGFloat = 8
    static let icon: CGFloat = 13
    /// The split glyph is much wider than the arrows at the same size; a point smaller, its gap to the address field
    /// reads the same as Reload's on the other side.
    static let splitIcon: CGFloat = 12
    /// The Spaces column (Settings ▸ Appearance ▸ Switcher position ▸ Left): its width and its inset from the window edge.
    static let railColumn: CGFloat = 46
    /// The page margin, so the column sits as far from the window's edge as from the page beside it.
    @MainActor static var railInset: CGFloat { Theme.cardInset }
    /// The sidebar's width when only that column shows: nothing after it, the page's own margin follows.
    @MainActor static var railWidth: CGFloat { railColumn + railInset }
}

/// Shared visual language for the native chrome — tuned to match the Arc browser:
/// a neutral near-black sidebar, very low-contrast text, soft translucent active pills, and a
/// floating rounded content card.
enum Theme {
    // Surfaces — neutral near-black, barely-there gradient (Arc's "Entertainment" space look).
    private static var light: Bool { look.background.isLight }
    static var isLight: Bool { light }
    static var sidebarTop: Color { light ? Color(hex: 0xF6F5F2) : Color(hex: 0x1C1C20) }
    static var sidebarBottom: Color { light ? Color(hex: 0xEFEEEA) : Color(hex: 0x171719) }
    static let cardBackground = Color(hex: 0x121214)   // dark backing behind the inset web card
    /// Opaque dark for floating chrome (command bar, find bar, popovers) so it stays legible over LIGHT
    /// web pages — a translucent material let white page content bleed through and wash out gray text.
    static var raised: Color { light ? Color(hex: 0xFBFAF8) : Color(hex: 0x232327) }
    static var raisedBorder: Color { light ? Color.black.opacity(0.12) : Color.white.opacity(0.10) }

    private static var ink: Color { light ? .black : .white }
    static var elevated: Color { ink.opacity(0.05) }
    static var elevatedHover: Color { ink.opacity(0.07) }
    static var activePill: Color { ink.opacity(light ? 0.12 : 0.16) }   // Arc's active-tab pill — prominent, no accent bar
    static var separator: Color { ink.opacity(light ? 0.09 : 0.06) }

    // URL capsule (top bar)
    static var capsule: Color { ink.opacity(0.08) }
    static var capsuleHover: Color { ink.opacity(0.11) }

    // Text — low contrast like Arc
    static var text: Color { light ? Color(hex: 0x1D1D21) : Color(hex: 0xECECEF) }
    static var textMuted: Color {
        if light { return A11y.increaseContrast ? Color(hex: 0x3A3A40) : Color(hex: 0x62626A) }
        return A11y.increaseContrast ? Color(hex: 0xC4C4CC) : Color(hex: 0x9B9BA3)
    }
    static var textFaint: Color {
        if light { return A11y.increaseContrast ? Color(hex: 0x55555C) : Color(hex: 0x8C8C94) }
        return A11y.increaseContrast ? Color(hex: 0xA2A2AB) : Color(hex: 0x6C6C75)
    }

    // Status (ambient badges, §13.3)
    static let running = Color(hex: 0xE7B85B)
    static let needsYou = Color(hex: 0xE8924A)
    static let doneUnseen = Color(hex: 0x6FCF7F)

    static let radius: CGFloat = 9
    static let radiusSmall: CGFloat = 7
    static var cardRadius: CGFloat { look.cardRadius }
    static var cardInset: CGFloat { look.cardInset }
    /// Height of the EMPTY window-drag / double-click-maximize strip at the very top of a pane that sits at
    /// the WINDOW's top edge — a dedicated title-bar band ABOVE the tab header (so dragging a tab never moves
    /// the window). Stacked panes get 0 (no band; the inter-tab gap stays just the resize gutter).
    static let headerDragStrip: CGFloat = 8
    /// Height of the address-bar / tool-title ROW itself (snug around the 30pt controls). The full header is
    /// this plus the drag strip — so a stacked pane (no strip) has a short header and hugs the gutter.
    static let addressRowHeight: CGFloat = 34
    /// The one line the traffic lights, the sidebar toggle and every pane header sit on, measured from the window's top.
    static var chromeCenterY: CGFloat { headerDragStrip + addressRowHeight / 2 }
    /// The left edge shared by the traffic lights and the sidebar's favicons.
    static let chromeLeading: CGFloat = 16

    /// Resolve a Space's accent (hex like "#7AC74F") into a Color, default melon green.
    static func accent(_ hex: String?) -> Color { Color(hex: accentHex(hex)) }

    /// AppKit NSColor variant of `accent` (for layer tinting).
    static func nsAccent(_ hex: String?) -> NSColor {
        let v = accentHex(hex)
        return NSColor(srgbRed: Double((v >> 16) & 0xFF)/255, green: Double((v >> 8) & 0xFF)/255,
                       blue: Double(v & 0xFF)/255, alpha: 1)
    }
    /// The Arc "whole window is the space color" frame tone: the accent laid over a dark base, so the
    /// sidebar AND the margin around the web card share ONE continuous color and the page reads as a
    /// card floating inside the space's color. Dark-base blend keeps light text/icons legible.
    static func nsFrame(_ accent: NSColor) -> NSColor { nsFrame(accent, light: look.background.isLight) }
    /// The frame tone for an explicit tone, for previews of a background other than the window's own.
    static func nsFrame(_ accent: NSColor, light: Bool) -> NSColor {
        let base = NSColor(srgbRed: 0x12/255, green: 0x12/255, blue: 0x14/255, alpha: 1)
        if light {
            let paper = NSColor(srgbRed: 0xF5/255, green: 0xF3/255, blue: 0xEF/255, alpha: 1)
            return paper.blended(withFraction: 0.20, of: accent) ?? accent
        }
        return base.blended(withFraction: 0.66, of: accent) ?? accent
    }
    static func nsFrame(_ hex: String?) -> NSColor { nsFrame(nsAccent(hex)) }
    static func frame(_ hex: String?) -> Color { Color(nsColor: nsFrame(hex)) }

    /// True when the space's frame tone is light enough that text/icons on it should be DARK (auto
    /// contrast — feature §11). Uses sRGB relative luminance of the frame color.
    static func frameIsLight(_ hex: String?) -> Bool { inkIsDark(nsAccent(hex), on: look.background) }
    /// Whether text on a frame of this color and background should be dark, by luma of what's really visible.
    static func inkIsDark(_ accent: NSColor, on background: SpaceBackground) -> Bool {
        let c = nsVisibleFrame(accent, background).usingColorSpace(.sRGB) ?? .black
        return (0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent) > 0.6
    }
    /// What the frame really looks like. Glass is mostly its blurred backdrop, with the Space color only as strong as
    /// See-through leaves it: a pale color at high see-through over the dark glass is a dark frame, so its text must
    /// be light, not the dark ink the color alone would ask for.
    static func nsVisibleFrame(_ accent: NSColor, _ bg: SpaceBackground) -> NSColor {
        guard bg.style == .glass else { return nsFrame(accent, light: bg.isLight) }
        let backdrop = bg.isLight ? NSColor(srgbRed: 0.90, green: 0.90, blue: 0.91, alpha: 1)
                                  : NSColor(srgbRed: 0.16, green: 0.16, blue: 0.17, alpha: 1)
        let ink = glassInk(accent, light: bg.isLight)
        return backdrop.blended(withFraction: CGFloat(glassTint(bg.seeThrough)), of: ink) ?? ink
    }
    /// Foreground colors that auto-adapt to the space color (dark on light frames, light on dark).
    /// On dark/colored frames we use WHITE-with-opacity (not the fixed slate greys, which vanish on a
    /// saturated space color) so muted/faint text stays legible on any space color.
    static func frameText(_ hex: String?) -> Color { frameIsLight(hex) ? Color.black.opacity(0.92) : Color.white.opacity(0.95) }
    /// Increase Contrast (System Settings ▸ Accessibility ▸ Display) lifts the muted/faint tones to
    /// near-full strength so secondary text stays above ~4.5:1 on any space color.
    static func frameTextMuted(_ hex: String?) -> Color {
        let hc = A11y.increaseContrast
        return frameIsLight(hex) ? Color.black.opacity(hc ? 0.85 : 0.62) : Color.white.opacity(hc ? 0.92 : 0.74)
    }
    static func frameTextFaint(_ hex: String?) -> Color {
        let hc = A11y.increaseContrast
        return frameIsLight(hex) ? Color.black.opacity(hc ? 0.72 : 0.45) : Color.white.opacity(hc ? 0.80 : 0.52)
    }
    /// The active/hover tab pill tint — light overlay on dark frames, dark overlay on light frames.
    static func framePill(_ hex: String?, active: Bool) -> Color {
        frameIsLight(hex) ? Color.black.opacity(active ? 0.13 : 0.06) : Color.white.opacity(active ? 0.16 : 0.06)
    }
    /// A slightly darker shade of the frame for the bottom of the sidebar gradient (subtle depth).
    static func frameDark(_ hex: String?) -> Color {
        let f = nsFrame(hex)
        return Color(nsColor: (NSColor.black.blended(withFraction: 0.0, of: f) ?? f)
            .blended(withFraction: 0.14, of: .black) ?? f)
    }

    private static func accentHex(_ hex: String?) -> UInt32 {
        // Default to a NEUTRAL slate (not a saturated green) — Arc's default space reads near-neutral.
        // Per-Space colors still override via the picker.
        guard let hex, let v = UInt32(hex.replacingOccurrences(of: "#", with: ""), radix: 16) else { return 0x6B7280 }
        return v
    }

    /// A cached monochrome film-grain tile — Arc's sidebar isn't a clean gradient; it has a subtle
    /// noisy texture. Overlaid at low opacity over the sidebar gradient. Generated once.
    static let grain: NSImage = makeGrain()
    /// Gaussian grey noise from a seeded generator, one speck per device pixel on Retina. The tile is large (384 points)
    /// so its repeat doesn't show: a small tile under overlay blend reads as a recurring pattern of clumps.
    private static func makeGrain(_ px: Int = 768) -> NSImage {
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        func next() -> Double {   // SplitMix64 → [0, 1)
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return Double((z ^ (z >> 31)) >> 11) / Double(1 << 53)
        }
        var bytes = [UInt8](repeating: 128, count: px * px)
        for i in 0..<bytes.count {
            // Irwin–Hall (four uniforms) is close to Gaussian: soft film grain rather than harsh salt-and-pepper.
            let g = (next() + next() + next() + next() - 2) / 0.577   // mean 0, sd ≈ 1
            bytes[i] = UInt8(max(0, min(255, 128 + g * 38)))
        }
        let data = Data(bytes) as CFData
        guard let provider = CGDataProvider(data: data),
              let cg = CGImage(width: px, height: px, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: px,
                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                               provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { return NSImage(size: NSSize(width: px / 2, height: px / 2)) }
        return NSImage(cgImage: cg, size: NSSize(width: px / 2, height: px / 2))
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB,
                  red: Double((hex >> 16) & 0xFF) / 255,
                  green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255,
                  opacity: alpha)
    }
}

extension View {
    /// Floating chrome (command bar, tab switcher, find bar, panels) on Liquid Glass where the system has it: the glass
    /// shows what's behind, and a veil of the surface color on top keeps text legible over bright pages. Earlier systems
    /// get the opaque raised surface.
    /// `glassTint` colors the glass itself (the Space color, faintly), under the veil. With Reduce Transparency the veil
    /// goes nearly opaque, so text never sits on a busy backdrop.
    @ViewBuilder
    func glassSurface(cornerRadius r: CGFloat, tint: Color? = nil, veil: Double = 0.55, shadow: Bool = true,
                      glassTint: Color? = nil) -> some View {
        let shape = RoundedRectangle(cornerRadius: r, style: .continuous)
        let base = tint ?? Theme.raised
        if #available(macOS 26, *) {
            self.background(shape.fill(base.opacity(A11y.reduceTransparency ? max(veil, 0.96) : veil)))
                .clipShape(shape)
                .glassEffect(glassTint.map { .regular.tint($0) } ?? .regular, in: shape)
                .environment(\.colorScheme, Theme.isLight && tint == nil ? .light : .dark)
                .shadow(color: .black.opacity(shadow ? 0.3 : 0), radius: 26, y: 12)
        } else {
            self.background(base).clipShape(shape)
                .overlay(shape.strokeBorder(Theme.raisedBorder, lineWidth: 0.5))
                .shadow(color: .black.opacity(shadow ? 0.42 : 0), radius: 32, y: 14)
        }
    }

    /// Something that floats on the sidebar (a card) on the system's Liquid Glass (`glassEffect`), nothing painted under
    /// it. Before macOS 26 it is the frosted card the sidebar always had. `interactive` makes the glass react to the pointer.
    @ViewBuilder
    func sidebarGlass<S: InsettableShape>(_ shape: S, light: Bool, interactive: Bool = false, shadow: Bool = true) -> some View {
        if #available(macOS 26, *) {
            self.glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
                .environment(\.colorScheme, light ? .light : .dark)
        } else {
            self.background(
                shape.fill(Color.white.opacity(light ? 0.6 : 0.09))
                    .shadow(color: .black.opacity(shadow ? (light ? 0.06 : 0.18) : 0), radius: 6, y: 2)
            )
        }
    }

    /// A round control on Liquid Glass (the peek's action rail), or the raised circle before macOS 26.
    @ViewBuilder
    func glassCircle(hover: Bool) -> some View {
        if #available(macOS 26, *) {
            self.background(Circle().fill(Theme.raised.opacity(hover ? 0.6 : 0.4)))
                .glassEffect(.regular.interactive(), in: Circle())
                .environment(\.colorScheme, Theme.isLight ? .light : .dark)
        } else {
            self.background(hover ? Theme.elevatedHover : Color.clear)
                .background(Theme.raised)
                .clipShape(Circle())
                .overlay(Circle().strokeBorder(Theme.raisedBorder, lineWidth: 0.5))
                .shadow(color: .black.opacity(0.3), radius: 6, y: 2)
        }
    }
}

/// NSVisualEffectView wrapper for native vibrancy behind the chrome.
struct VisualEffect: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .sidebar
    var blending: NSVisualEffectView.BlendingMode = .behindWindow

    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = blending
        v.state = .active
        return v
    }
    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = material
        nsView.blendingMode = blending
    }
}
