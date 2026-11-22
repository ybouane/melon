import Foundation
import MelonKit

/// A terminal cell color: the default, one of the 256 palette entries, or 24-bit.
enum TermColor: Hashable {
    case `default`
    case palette(UInt8)
    case rgb(UInt8, UInt8, UInt8)
}

struct TermAttrs: Hashable {
    var fg: TermColor = .default
    var bg: TermColor = .default
    var bold = false
    var dim = false
    var italic = false
    var underline = false
    var inverse = false
    var strike = false
}

struct TermCell: Hashable {
    var ch: Character = " "
    var attrs = TermAttrs()
    /// The right half of a wide (CJK/emoji) character: drawn by its left neighbour.
    var continuation = false
}

/// What the terminal renderer draws: a scrollback + screen of cells and a cursor.
@MainActor
protocol TerminalGrid: AnyObject {
    var cols: Int { get }
    var rows: Int { get }
    /// Scrollback lines followed by the screen's rows.
    var lineCount: Int { get }
    func line(_ index: Int) -> [TermCell]
    /// Absolute line index (into `lineCount`) and column of the cursor.
    var cursor: (line: Int, col: Int) { get }
    var cursorVisible: Bool { get }
    /// Arrow keys send `ESC O x` instead of `ESC [ x` (DECCKM).
    var applicationCursorKeys: Bool { get }
    var bracketedPaste: Bool { get }
    func reset(cols: Int, rows: Int)
    func feed(_ text: String)
    /// Feed history (a PTY's scrollback): drawn, but its old queries aren't answered again.
    func replay(_ text: String)
}

/// MelonKit's `TerminalEmulator` (VT100/xterm subset with scrollback, alternate screen, DEC line drawing, true color)
/// seen through the renderer's `TerminalGrid`.
@MainActor
final class KitTerminalGrid: TerminalGrid {
    let emulator: TerminalEmulator

    init(cols: Int = 80, rows: Int = 24) {
        emulator = TerminalEmulator(cols: cols, rows: rows, scrollbackLimit: 5000)
    }

    var cols: Int { emulator.cols }
    var rows: Int { emulator.rows }
    var lineCount: Int { emulator.lineCount }
    var cursor: (line: Int, col: Int) { (emulator.scrollbackCount + emulator.cursorRow, emulator.cursorCol) }
    var cursorVisible: Bool { emulator.cursorVisible }
    var applicationCursorKeys: Bool { emulator.applicationCursorKeys }
    var bracketedPaste: Bool { emulator.bracketedPaste }
    var title: String { emulator.title }

    func line(_ index: Int) -> [TermCell] {
        guard index >= 0, index < emulator.lineCount else { return [] }
        return emulator.line(index).map { c in
            let a = c.attributes
            var attrs = TermAttrs(fg: Self.color(c.fg), bg: Self.color(c.bg))
            attrs.bold = a.contains(.bold); attrs.dim = a.contains(.dim); attrs.italic = a.contains(.italic)
            attrs.underline = a.contains(.underline); attrs.inverse = a.contains(.inverse); attrs.strike = a.contains(.strikethrough)
            return TermCell(ch: a.contains(.hidden) ? " " : c.character, attrs: attrs, continuation: c.isWideContinuation)
        }
    }

    func reset(cols: Int, rows: Int) {
        emulator.reset()
        emulator.resize(cols: cols, rows: rows)
    }

    func feed(_ text: String) { emulator.feed(text) }
    func replay(_ text: String) { emulator.replay(text) }

    private static func color(_ c: TerminalEmulator.Color) -> TermColor {
        switch c {
        case .default: .default
        case .indexed(let i): .palette(i)
        case .rgb(let r, let g, let b): .rgb(r, g, b)
        }
    }
}
