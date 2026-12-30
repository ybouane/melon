import AppKit
import CoreImage
import SwiftUI

/// The top-left corner of a Melon window in a given background: traffic lights, the address field, favorites, a few tabs
/// and the page card, over the same surface, grain and glass tint as the real window. Used by the Space editor and
/// Settings so a style choice reads as the window it will produce.
struct BackgroundPreview: View {
    let background: SpaceBackground
    let hex: String
    var hex2: String? = nil

    private var light: Bool { background.isLight }
    private var accent: NSColor { Theme.nsAccent(hex) }
    /// The frame's ink, picked by the same luma rule the window uses for its text.
    private var inkIsDark: Bool { Theme.inkIsDark(accent, on: background) }
    private func ink(_ a: Double) -> Color { (inkIsDark ? Color.black : Color.white).opacity(a) }

    var body: some View {
        ZStack(alignment: .topLeading) {
            surface
            chrome
        }
        .clipped()
    }

    private var surface: some View { BackgroundSurface(background: background, hex: hex, hex2: hex2) }

    /// Laid out at a third of the window's real points, so the proportions match what the window will show.
    private var chrome: some View {
        GeometryReader { geo in
            let sidebar: CGFloat = 70, top: CGFloat = 19, inset: CGFloat = 4
            ZStack(alignment: .topLeading) {
                // Traffic lights
                HStack(spacing: 3.2) {
                    ForEach([0xFF5F57, 0xFEBC2E, 0x28C840], id: \.self) { Circle().fill(Color(hex: UInt32($0))).frame(width: 4.4, height: 4.4) }
                }
                .offset(x: 6, y: 7.5)
                // Address field above the card
                RoundedRectangle(cornerRadius: 3.5, style: .continuous).fill(ink(inkIsDark ? 0.07 : 0.11))
                    .frame(width: max(0, geo.size.width - sidebar - inset * 2), height: 9.5)
                    .overlay(Capsule().fill(ink(0.45)).frame(width: 26, height: 2.2))
                    .offset(x: sidebar + inset, y: 5)
                // Favorites
                HStack(spacing: 3) {
                    ForEach(0..<3, id: \.self) { i in
                        RoundedRectangle(cornerRadius: 3, style: .continuous).fill(ink(0.08))
                            .frame(width: 18, height: 12)
                            .overlay(RoundedRectangle(cornerRadius: 1.2).fill(Self.favColors[i]).frame(width: 5, height: 5))
                    }
                }
                .offset(x: 5, y: top)
                // Tabs: the active one on its pill
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(0..<4, id: \.self) { i in
                        HStack(spacing: 3) {
                            RoundedRectangle(cornerRadius: 1.2).fill(Self.favColors[(i + 1) % 4]).frame(width: 4.5, height: 4.5)
                            Capsule().fill(ink(i == 1 ? 0.8 : 0.45)).frame(width: [34, 40, 28, 36][i], height: 2.2)
                        }
                        .padding(.horizontal, 4).frame(width: sidebar - 10, height: 9, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 3, style: .continuous).fill(i == 1 ? ink(inkIsDark ? 0.13 : 0.16) : .clear))
                    }
                }
                .offset(x: 5, y: top + 17)
                // The page card
                page
                    .frame(width: max(0, geo.size.width - sidebar - inset), height: max(0, geo.size.height - top + 1 - inset))
                    .offset(x: sidebar + inset, y: top - 1)
            }
        }
    }

    private var page: some View {
        let shape = RoundedRectangle(cornerRadius: 5, style: .continuous)
        return VStack(alignment: .leading, spacing: 3.5) {
            HStack(spacing: 4) {
                RoundedRectangle(cornerRadius: 1.5).fill(Color(nsColor: accent)).frame(width: 7, height: 7)
                Capsule().fill(Color.black.opacity(0.55)).frame(width: 30, height: 2.6)
                Spacer()
            }
            .padding(.bottom, 2)
            Capsule().fill(Color.black.opacity(0.16)).frame(height: 2.2)
            Capsule().fill(Color.black.opacity(0.16)).frame(height: 2.2).padding(.trailing, 24)
            Capsule().fill(Color.black.opacity(0.16)).frame(height: 2.2).padding(.trailing, 12)
            RoundedRectangle(cornerRadius: 2.5, style: .continuous).fill(Color(nsColor: accent).opacity(0.25)).frame(height: 14)
        }
        .padding(7)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(shape.fill(Color.white).shadow(color: .black.opacity(0.18), radius: 1.5, y: 0.5))
        .clipShape(shape)
    }

    private static let favColors: [Color] = [Color(hex: 0xE5484D), Color(hex: 0x2F7DE1), Color(hex: 0x2FA36B), Color(hex: 0xF5A524)]
}

/// A background's surface on its own — Flat's tone or gradient under grain, or Glass over the desktop — for previews.
struct BackgroundSurface: View {
    let background: SpaceBackground
    let hex: String
    var hex2: String? = nil

    var body: some View {
        let light = background.isLight
        switch background.style {
        case .flat:
            ZStack {
                if let img = Theme.surfaceImage(hex, hex2: hex2, light: light) {
                    Image(decorative: img, scale: 1).resizable()
                }
                Image(nsImage: Theme.grain).resizable(resizingMode: .tile)
                    .blendMode(.overlay).opacity(background.grainOpacity)
            }
        case .glass:
            ZStack {
                DesktopBackdrop()
                Color(nsColor: Theme.glassInk(Theme.nsAccent(hex), light: light)).opacity(Theme.glassTint(background.seeThrough))
            }
        }
    }
}

/// The desktop as Glass would show it: the screen's own wallpaper, small and blurred. Falls back to a soft gradient when the
/// wallpaper can't be read (a dynamic picture or a shared one).
struct DesktopBackdrop: View {
    var body: some View {
        if let img = Self.image {
            // Filled inside a clear box, so the wallpaper's aspect never sizes the preview.
            Color.clear.overlay(Image(decorative: img, scale: 1).resizable().scaledToFill()).clipped()
        } else {
            LinearGradient(colors: [Color(hex: 0x5B7DB8), Color(hex: 0xB07BAC), Color(hex: 0xE8A87C)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }

    @MainActor static let image: CGImage? = {
        guard let screen = NSScreen.main, let url = NSWorkspace.shared.desktopImageURL(for: screen),
              let ci = CIImage(contentsOf: url) else { return nil }
        let scale = 220 / max(ci.extent.width, 1)
        let small = ci.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let blurred = small.clampedToExtent().applyingGaussianBlur(sigma: 6).cropped(to: small.extent)
        return CIContext().createCGImage(blurred, from: small.extent)
    }()
}

/// One choice in a background style picker: the preview, its name, and a ring when selected.
struct BackgroundStyleCard: View {
    let title: String
    let background: SpaceBackground
    let hex: String
    var hex2: String? = nil
    let selected: Bool
    var labelColor: Color = .primary
    var ringColor: Color = .accentColor
    var height: CGFloat = 82
    @State private var hover = false

    var body: some View {
        VStack(spacing: 7) {
            BackgroundPreview(background: background, hex: hex, hex2: hex2)
                .frame(height: height)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.primary.opacity(hover && !selected ? 0.3 : 0.12), lineWidth: 1))
                .padding(3)
                .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(ringColor, lineWidth: 2).opacity(selected ? 1 : 0))
            Text(title).font(.system(size: 12.5, weight: selected ? .semibold : .regular)).foregroundStyle(labelColor)
        }
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
    }
}

/// The default background in Settings: the two styles as previews, the tone, and the style's own amount.
struct BackgroundControls: View {
    @Binding var background: SpaceBackground
    let hex: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                ForEach(BackgroundStyle.allCases) { style in
                    BackgroundStyleCard(title: style.title, background: with(style), hex: hex, selected: background.style == style)
                        .onTapGesture { Motion.with(.easeOut(duration: 0.15)) { background.style = style } }
                        .a11yButton(t("{style} style", ["style": style.title]), value: background.style == style ? t("Selected") : nil,
                                    hint: style == .glass && A11y.reduceTransparency
                                        ? t("Reduce Transparency is on, so this is shown as opaque") : nil,
                                    selected: background.style == style,
                                    activate: { background.style = style })
                        .a11yKeyboard(cornerRadius: 10, activate: { background.style = style })
                }
            }
            .padding(.vertical, 4)
            Picker(t("Tone"), selection: $background.tone) {
                ForEach(BackgroundTone.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            if background.style == .flat {
                amountRow(t("Grain"), "circle.grid.cross", $background.noise, default: SpaceBackground().noise)
            } else {
                amountRow(t("See-through"), "drop.halffull", $background.seeThrough, default: SpaceBackground().seeThrough)
            }
        }
    }

    private func with(_ style: BackgroundStyle) -> SpaceBackground {
        var b = background
        b.style = style
        return b
    }

    private func amountRow(_ title: String, _ icon: String, _ value: Binding<Double>, default def: Double) -> some View {
        HStack(spacing: 10) {
            Label(title, systemImage: icon).frame(width: 110, alignment: .leading)
                .resetsOnDoubleClick(value, to: def)
            Slider(value: value, in: 0...1).accessibilityLabel(title)
                .accessibilityValue(t("{rounded} percent", ["rounded": Int((value.wrappedValue * 100).rounded())]))
            Text("\(Int((value.wrappedValue * 100).rounded()))%")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(width: 38, alignment: .trailing)
        }
    }
}
