import AppKit
import SwiftUI

/// A small window drawn in a given background — the frame texture from the same code as the real window, a few sidebar
/// rows and a page card — so a style choice reads at a glance. Used by the Space editor and Settings.
struct BackgroundPreview: View {
    let background: SpaceBackground
    let hex: String
    var hex2: String? = nil

    private var light: Bool { background.isLight }
    private var rowInk: Color { light ? .black.opacity(0.42) : .white.opacity(0.55) }

    var body: some View {
        ZStack {
            texture
            miniWindow
        }
    }

    @ViewBuilder private var texture: some View {
        let accent = Theme.nsAccent(hex)
        switch background.style {
        case .flat:
            ZStack {
                if let hex2, !hex2.isEmpty, let img = Theme.meshImage(hex, hex2: hex2, light: light) {
                    Image(decorative: img, scale: 1).resizable()
                } else {
                    Color(nsColor: Theme.nsFrame(accent, light: light))
                }
                Image(nsImage: Theme.grain).resizable(resizingMode: .tile)
                    .opacity(background.noise * (light ? 0.05 : 0.11))
            }
        case .glass:
            ZStack {
                // Something colorful behind, standing in for the desktop the glass blurs.
                LinearGradient(colors: [Color(hex: 0xF08A5D), Color(hex: 0xC85C9E), Color(hex: 0x6A5ACD), Color(hex: 0x3BA3C4)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                Rectangle().fill(.ultraThinMaterial).environment(\.colorScheme, light ? .light : .dark)
                Color(nsColor: Theme.nsFrame(accent, light: light)).opacity(0.82 - 0.66 * background.seeThrough)
            }
        }
    }

    private var miniWindow: some View {
        HStack(spacing: 5) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(0..<3, id: \.self) { _ in Capsule().fill(rowInk).frame(width: 24, height: 4) }
                Spacer()
            }
            .padding(.vertical, 9)
            .frame(width: 36)
            RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color(white: light ? 1 : 0.97))
                .shadow(color: .black.opacity(0.12), radius: 1.5, y: 0.5)
                .padding(.vertical, 8).padding(.trailing, 8)
        }
        .padding(.leading, 8)
    }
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

    var body: some View {
        VStack(spacing: 7) {
            BackgroundPreview(background: background, hex: hex, hex2: hex2)
                .frame(height: height)
                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(selected ? ringColor : Color.primary.opacity(0.14), lineWidth: selected ? 2.5 : 1))
                .shadow(color: .black.opacity(selected ? 0.18 : 0), radius: 6, y: 2)
            Text(title).font(.system(size: 12.5, weight: selected ? .semibold : .regular)).foregroundStyle(labelColor)
        }
        .contentShape(Rectangle())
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
                        .a11yButton("\(style.title) background", value: background.style == style ? "Selected" : nil,
                                    hint: style == .glass && A11y.reduceTransparency
                                        ? "Reduce Transparency is on, so this is shown as opaque" : nil,
                                    selected: background.style == style,
                                    activate: { background.style = style })
                        .a11yKeyboard(cornerRadius: 10, activate: { background.style = style })
                }
            }
            .padding(.vertical, 4)
            Picker("Tone", selection: $background.tone) {
                ForEach(BackgroundTone.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            if background.style == .flat {
                amountRow("Grain", "circle.grid.cross", $background.noise)
            } else {
                amountRow("See-through", "drop.halffull", $background.seeThrough)
            }
        }
    }

    private func with(_ style: BackgroundStyle) -> SpaceBackground {
        var b = background
        b.style = style
        return b
    }

    private func amountRow(_ title: String, _ icon: String, _ value: Binding<Double>) -> some View {
        HStack(spacing: 10) {
            Label(title, systemImage: icon).frame(width: 110, alignment: .leading)
            Slider(value: value, in: 0...1).accessibilityLabel(title)
                .accessibilityValue("\(Int((value.wrappedValue * 100).rounded())) percent")
            Text("\(Int((value.wrappedValue * 100).rounded()))%")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(width: 38, alignment: .trailing)
        }
    }
}
