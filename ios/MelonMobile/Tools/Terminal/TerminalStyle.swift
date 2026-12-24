import Foundation

/// How a terminal looks and measures, without any UI framework: the palette, a cell's colors and the grid that fits a
/// screen. The iPhone's surface and Android's draw from these.
enum TermPalette {
    static let base16: [UInt32] = [
        0x1D1F21, 0xCC6666, 0x8ABE5A, 0xE0B050, 0x5F9AD8, 0xB48EAD, 0x5FB3B3, 0xC5C8C6,
        0x666A70, 0xFF7B7B, 0xA6E07A, 0xF5D070, 0x82B8F0, 0xD7A6CF, 0x7FD6D6, 0xFFFFFF,
    ]

    /// A color of a cell, resolved for an appearance. Nil is "no background of its own".
    static func ink(_ c: TermColor, foreground: Bool, dark: Bool) -> TermInk? {
        switch c {
        case .default:
            return foreground ? .foreground : nil
        case .rgb(let r, let g, let b):
            return .rgb(UInt32(r) << 16 | UInt32(g) << 8 | UInt32(b))
        case .palette(let i):
            let v: UInt32
            if i < 16 {
                // On a light background, 7/15 (white) read as dark grey so text stays visible.
                if !dark && (i == 7 || i == 15) && foreground { v = 0x4A4A4A } else { v = base16[Int(i)] }
            } else if i < 232 {
                let n = Int(i) - 16
                let steps: [UInt32] = [0, 95, 135, 175, 215, 255]
                v = steps[n / 36] << 16 | steps[(n / 6) % 6] << 8 | steps[n % 6]
            } else {
                let g = UInt32(8 + (Int(i) - 232) * 10)
                v = g << 16 | g << 8 | g
            }
            return .rgb(v)
        }
    }
}

/// A resolved color: the appearance's text color, the color behind the terminal, or `0xRRGGBB`.
enum TermInk: Equatable {
    case foreground, background
    case rgb(UInt32)
}

/// How a run of cells is painted.
struct TermStyle: Equatable {
    var fg: TermInk
    var bg: TermInk?
    /// Drawn at 60 %.
    var dim: Bool

    init(_ attrs: TermAttrs, dark: Bool) {
        var fg = TermPalette.ink(attrs.fg, foreground: true, dark: dark) ?? .foreground
        var bg = TermPalette.ink(attrs.bg, foreground: false, dark: dark)
        if attrs.inverse { (fg, bg) = (bg ?? .background, fg) }
        if attrs.bold, case .palette(let i) = attrs.fg, i < 8 {
            fg = TermPalette.ink(.palette(i + 8), foreground: true, dark: dark) ?? fg
        }
        self.fg = fg
        self.bg = bg
        dim = attrs.dim
    }
}

/// Sizes, in points. `cellWidth` and `lineHeight` are the monospaced font's at the size in question.
enum TerminalMetrics {
    static let defaultFontSize = 12.0
    static let fontSizeKey = "terminal.fontSize"
    static let keyboardModeKey = "terminal.keyboardMode"

    static func lineHeight(fontLineHeight: Double) -> Double { (fontLineHeight * 1.08).rounded(.up) }

    /// Columns × rows that fit a size.
    static func fit(width: Double, height: Double, cellWidth: Double, lineHeight: Double) -> (cols: Int, rows: Int) {
        (max(20, Int((width - 12) / cellWidth)), max(6, Int((height - 8) / lineHeight)))
    }

    /// Font size at which `cols` columns fit `width` (small for a very wide PTY: the width never scrolls).
    /// `ratio` is a cell's width over the font size.
    static func fontSize(fitting cols: Int, width: Double, ratio: Double) -> Double {
        max(3, ((width - 12) / (Double(max(cols, 1)) * ratio) * 4).rounded(.down) / 4)
    }

    /// The size a pinch that started at `start` asks for.
    static func pinched(from start: Double, scale: Double) -> Double { min(24, max(7, (start * scale * 2).rounded() / 2)) }
}
