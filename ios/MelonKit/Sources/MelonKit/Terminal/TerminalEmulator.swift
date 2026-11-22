import Foundation

/// A VT100/xterm-subset terminal: enough for shells, build/test output, git, htop-style full-screen tools and Claude
/// Code's TUI. Feed it the PTY's output; a renderer reads rows of cells, the cursor and the title, and redraws when
/// `changeCount` moves. Not thread-safe: use it from one actor (the main actor in the app).
///
/// Supported: UTF-8 (incl. wide East Asian/emoji cells), CR/LF/BS/TAB/BEL, ESC 7/8/c/D/E/M/H, DEC line drawing
/// (ESC ( 0), CSI A B C D E F G H f d e a ` @ P L M J K X S T b I Z g r s u n c h l m, DEC private modes 1, 6, 7, 25, 47,
/// 1047, 1048, 1049, 2004, OSC 0/2 titles (other OSC, DCS, APC, PM and SOS strings are ignored), SGR bold, dim,
/// italic, underline, blink, inverse, hidden, strikethrough, 16/256/truecolor (`;` and `:` forms), bounded scrollback,
/// scroll regions, insert mode and resize by truncation (no reflow).
public final class TerminalEmulator {
    public enum Color: Hashable, Sendable {
        case `default`
        /// 0–15 are the ANSI palette (8–15 bright), 16–255 the xterm cube and grays.
        case indexed(UInt8)
        case rgb(UInt8, UInt8, UInt8)
    }

    public struct Attributes: OptionSet, Hashable, Sendable {
        public let rawValue: UInt16
        public init(rawValue: UInt16) { self.rawValue = rawValue }
        public static let bold = Attributes(rawValue: 1 << 0)
        public static let dim = Attributes(rawValue: 1 << 1)
        public static let italic = Attributes(rawValue: 1 << 2)
        public static let underline = Attributes(rawValue: 1 << 3)
        public static let blink = Attributes(rawValue: 1 << 4)
        public static let inverse = Attributes(rawValue: 1 << 5)
        public static let hidden = Attributes(rawValue: 1 << 6)
        public static let strikethrough = Attributes(rawValue: 1 << 7)
    }

    public struct Cell: Hashable, Sendable {
        /// Unicode scalar value; 0 = never written (renders as a space).
        public var scalar: UInt32
        /// 1 for a normal cell, 2 for the first half of a wide character, 0 for its second half (draw nothing).
        public var width: UInt8
        public var fg: Color
        public var bg: Color
        public var attributes: Attributes

        public var character: Character { scalar == 0 ? " " : Character(Unicode.Scalar(scalar) ?? " ") }
        public var isWideContinuation: Bool { width == 0 }

        public init(scalar: UInt32 = 0, width: UInt8 = 1, fg: Color = .default, bg: Color = .default, attributes: Attributes = []) {
            self.scalar = scalar; self.width = width; self.fg = fg; self.bg = bg; self.attributes = attributes
        }

        public static let blank = Cell()
    }

    // MARK: Public state

    public private(set) var cols: Int
    public private(set) var rows: Int
    /// 0-based cursor position on the visible screen.
    public private(set) var cursorRow = 0
    public private(set) var cursorCol = 0
    public private(set) var cursorVisible = true
    /// From OSC 0 / OSC 2.
    public private(set) var title = ""
    /// Increments whenever anything visible may have changed.
    public private(set) var changeCount = 0
    public private(set) var isAlternateScreen = false
    /// DECCKM: arrow keys should send `ESC O A` instead of `ESC [ A`.
    public private(set) var applicationCursorKeys = false
    /// Pasted text should be wrapped in `ESC [200~` … `ESC [201~`.
    public private(set) var bracketedPaste = false
    public let scrollbackLimit: Int
    /// Replies the terminal sends to the program (cursor position reports, device attributes): write them to the PTY.
    public var onResponse: ((String) -> Void)?
    /// True while `replay` feeds history: queries in it were answered when they were live, so they get no reply now.
    private var replaying = false

    public var scrollbackCount: Int { scrollback.count }
    /// Scrollback lines followed by the visible screen.
    public var lineCount: Int { scrollback.count + rows }

    // MARK: Private state

    private struct Pen { var fg = Color.default; var bg = Color.default; var attrs = Attributes() }
    private struct Saved { var row = 0, col = 0; var pen = Pen(); var origin = false; var lineDrawing = false }

    private var screen: [[Cell]]
    private var other: [[Cell]]              // the inactive buffer (main while in the alternate screen, and vice versa)
    private var scrollback: Ring
    private var pen = Pen()
    private var top = 0, bottom: Int
    private var wrapPending = false
    private var autowrap = true
    private var originMode = false
    private var insertMode = false
    private var lineDrawing = false
    private var tabStops: [Bool]
    private var savedMain = Saved()
    private var savedAlt = Saved()
    private var lastPrinted: UInt32 = 0

    private enum Mode { case ground, escape, charset(UInt8), hash, csi, osc, oscEscape, string, stringEscape }
    private var mode = Mode.ground
    private var utf8Need = 0
    private var utf8Value: UInt32 = 0
    private var params: [Int] = []
    private var colon: [Bool] = []
    private var current = -1
    private var currentIsColon = false
    private var privateMarker: UInt8 = 0
    private var intermediate: UInt8 = 0
    private var osc: [UInt8] = []

    public init(cols: Int = 80, rows: Int = 24, scrollbackLimit: Int = 5000) {
        self.cols = max(1, cols)
        self.rows = max(1, rows)
        self.scrollbackLimit = max(0, scrollbackLimit)
        screen = Array(repeating: Array(repeating: .blank, count: max(1, cols)), count: max(1, rows))
        other = screen
        scrollback = Ring(capacity: max(0, scrollbackLimit))
        bottom = max(1, rows) - 1
        tabStops = Self.defaultTabs(max(1, cols))
        params.reserveCapacity(16)
        colon.reserveCapacity(16)
    }

    // MARK: Reading

    /// A visible row (0 = top of the screen).
    public func row(_ y: Int) -> [Cell] { screen[y] }

    /// A scrollback row (0 = oldest). Scrollback rows keep the width they had when they scrolled off.
    public func scrollbackRow(_ i: Int) -> [Cell] { scrollback[i] }

    /// Scrollback then screen: 0 ..< lineCount.
    public func line(_ i: Int) -> [Cell] { i < scrollback.count ? scrollback[i] : screen[i - scrollback.count] }

    /// A row's text with trailing blanks trimmed (wide-character continuations skipped).
    public static func text(of cells: [Cell]) -> String {
        var s = String.UnicodeScalarView()
        var lastNonBlank = 0
        for (i, c) in cells.enumerated() where c.scalar != 0 && c.scalar != 32 { lastNonBlank = i + 1 }
        for c in cells.prefix(lastNonBlank) where c.width != 0 { s.append(Unicode.Scalar(c.scalar == 0 ? 32 : c.scalar) ?? " ") }
        return String(s)
    }

    public func rowText(_ y: Int) -> String { Self.text(of: screen[y]) }

    /// The visible screen as text, one line per row.
    public var screenText: String { (0..<rows).map(rowText).joined(separator: "\n") }

    // MARK: Feeding

    public func feed(_ text: String) {
        var t = text
        t.withUTF8 { process($0) }
        changeCount &+= 1
    }

    /// Feed output that was already shown once (a PTY's scrollback on attach, or after a refit or reconnect). It is
    /// drawn like any output, but the queries in it (device attributes, cursor position, status) are not answered: the
    /// program asked them long ago and got its reply, so answering again would type the reply into whatever reads the
    /// terminal now (the shell's prompt showed `62;22c`).
    public func replay(_ text: String) {
        replaying = true
        defer { replaying = false }
        feed(text)
    }

    private func respond(_ reply: String) {
        guard !replaying else { return }
        onResponse?(reply)
    }

    public func feed(_ data: Data) {
        data.withUnsafeBytes { raw in process(raw.bindMemory(to: UInt8.self)) }
        changeCount &+= 1
    }

    public func feed(bytes: [UInt8]) {
        bytes.withUnsafeBufferPointer { process($0) }
        changeCount &+= 1
    }

    private func process(_ buf: UnsafeBufferPointer<UInt8>) {
        for b in buf {
            switch mode {
            case .ground: ground(b)
            case .escape: escape(b)
            case .charset(let which):
                if which == UInt8(ascii: "(") { lineDrawing = b == UInt8(ascii: "0") }
                mode = .ground
            case .hash:
                if b == UInt8(ascii: "8") { alignmentTest() }
                mode = .ground
            case .csi: csi(b)
            case .osc:
                if b == 0x07 { finishOSC() } else if b == 0x1B { mode = .oscEscape } else if osc.count < 4096 { osc.append(b) }
            case .oscEscape:
                finishOSC()
                if b != UInt8(ascii: "\\") { escape(b) }
            case .string:
                if b == 0x1B { mode = .stringEscape } else if b == 0x07 { mode = .ground }
            case .stringEscape:
                mode = b == UInt8(ascii: "\\") ? .ground : .string
            }
        }
    }

    @inline(__always) private func ground(_ b: UInt8) {
        if utf8Need > 0 {
            if b & 0xC0 == 0x80 {
                utf8Value = (utf8Value << 6) | UInt32(b & 0x3F)
                utf8Need -= 1
                if utf8Need == 0 { put(utf8Value) }
                return
            }
            utf8Need = 0
            put(0xFFFD)
        }
        if b < 0x20 { control(b); return }
        if b < 0x7F { put(UInt32(b)); return }
        if b == 0x7F { return }
        switch b {
        case 0xC2...0xDF: utf8Need = 1; utf8Value = UInt32(b & 0x1F)
        case 0xE0...0xEF: utf8Need = 2; utf8Value = UInt32(b & 0x0F)
        case 0xF0...0xF4: utf8Need = 3; utf8Value = UInt32(b & 0x07)
        default: put(0xFFFD)
        }
    }

    private func control(_ b: UInt8) {
        switch b {
        case 0x1B: mode = .escape
        case 0x0D: cursorCol = 0; wrapPending = false
        case 0x0A, 0x0B, 0x0C: lineFeed()
        case 0x08:
            if wrapPending { wrapPending = false } else if cursorCol > 0 { cursorCol -= 1 }
        case 0x09: tab(1)
        case 0x0E, 0x0F: break   // SO/SI: G1 not supported
        default: break           // BEL and others
        }
    }

    private func escape(_ b: UInt8) {
        mode = .ground
        switch b {
        case UInt8(ascii: "["):
            mode = .csi
            params.removeAll(keepingCapacity: true)
            colon.removeAll(keepingCapacity: true)
            current = -1; currentIsColon = false; privateMarker = 0; intermediate = 0
        case UInt8(ascii: "]"): mode = .osc; osc.removeAll(keepingCapacity: true)
        case UInt8(ascii: "P"), UInt8(ascii: "_"), UInt8(ascii: "^"), UInt8(ascii: "X"): mode = .string
        case UInt8(ascii: "("), UInt8(ascii: ")"), UInt8(ascii: "*"), UInt8(ascii: "+"): mode = .charset(b)
        case UInt8(ascii: "#"): mode = .hash
        case UInt8(ascii: "7"): saveCursor()
        case UInt8(ascii: "8"): restoreCursor()
        case UInt8(ascii: "c"): reset()
        case UInt8(ascii: "D"): index()
        case UInt8(ascii: "E"): cursorCol = 0; index()
        case UInt8(ascii: "M"): reverseIndex()
        case UInt8(ascii: "H"): if cursorCol < cols { tabStops[cursorCol] = true }
        default: break            // ESC = / ESC > keypad modes, ESC \ (stray ST), unknown
        }
    }

    // MARK: CSI

    private func csi(_ b: UInt8) {
        switch b {
        case 0x30...0x39:
            current = (current < 0 ? 0 : current) &* 10 &+ Int(b - 0x30)
            if current > 65535 { current = 65535 }
        case UInt8(ascii: ";"), UInt8(ascii: ":"):
            params.append(current); colon.append(currentIsColon)
            current = -1
            currentIsColon = b == UInt8(ascii: ":")
        case 0x3C...0x3F:
            if params.isEmpty && current < 0 { privateMarker = b }
        case 0x20...0x2F:
            intermediate = b
        case 0x40...0x7E:
            params.append(current); colon.append(currentIsColon)
            mode = .ground
            dispatchCSI(b)
        case 0x1B:
            mode = .escape
        case 0x00...0x1F:
            control(b)
        default:
            mode = .ground
        }
    }

    @inline(__always) private func p(_ i: Int, _ def: Int = 1) -> Int {
        guard i < params.count, params[i] >= 0 else { return def }
        return params[i] == 0 && def == 1 ? 1 : params[i]
    }

    @inline(__always) private func raw(_ i: Int) -> Int { i < params.count ? params[i] : -1 }

    private func dispatchCSI(_ f: UInt8) {
        if privateMarker == UInt8(ascii: "?") {
            switch f {
            case UInt8(ascii: "h"): for i in params.indices { decMode(params[i], true) }
            case UInt8(ascii: "l"): for i in params.indices { decMode(params[i], false) }
            default: break
            }
            return
        }
        if privateMarker != 0 {
            if privateMarker == UInt8(ascii: ">"), f == UInt8(ascii: "c") { respond("\u{1b}[>0;10;1c") }
            return
        }
        if intermediate != 0 { return }    // DECSCUSR (CSI n SP q) and friends
        wrapPending = wrapPending && f == UInt8(ascii: "m")
        switch f {
        case UInt8(ascii: "@"): insertChars(p(0))
        case UInt8(ascii: "A"): cursorRow = max(cursorRow >= top ? top : 0, cursorRow - p(0))
        case UInt8(ascii: "B"), UInt8(ascii: "e"): cursorRow = min(cursorRow <= bottom ? bottom : rows - 1, cursorRow + p(0))
        case UInt8(ascii: "C"), UInt8(ascii: "a"): cursorCol = min(cols - 1, cursorCol + p(0))
        case UInt8(ascii: "D"): cursorCol = max(0, min(cursorCol, cols - 1) - p(0))
        case UInt8(ascii: "E"): cursorRow = min(cursorRow <= bottom ? bottom : rows - 1, cursorRow + p(0)); cursorCol = 0
        case UInt8(ascii: "F"): cursorRow = max(cursorRow >= top ? top : 0, cursorRow - p(0)); cursorCol = 0
        case UInt8(ascii: "G"), UInt8(ascii: "`"): cursorCol = min(cols - 1, p(0) - 1)
        case UInt8(ascii: "H"), UInt8(ascii: "f"): moveTo(row: p(0) - 1, col: p(1) - 1)
        case UInt8(ascii: "d"): moveTo(row: p(0) - 1, col: cursorCol)
        case UInt8(ascii: "I"): tab(p(0))
        case UInt8(ascii: "Z"): backTab(p(0))
        case UInt8(ascii: "J"): eraseDisplay(raw(0) < 0 ? 0 : raw(0))
        case UInt8(ascii: "K"): eraseLine(raw(0) < 0 ? 0 : raw(0))
        case UInt8(ascii: "L"): insertLines(p(0))
        case UInt8(ascii: "M"): deleteLines(p(0))
        case UInt8(ascii: "P"): deleteChars(p(0))
        case UInt8(ascii: "X"): eraseChars(p(0))
        case UInt8(ascii: "S"): scrollUp(p(0))
        case UInt8(ascii: "T"): if params.count <= 1 { scrollDown(p(0)) }
        case UInt8(ascii: "b"): if lastPrinted != 0 { for _ in 0..<min(p(0), cols * rows) { put(lastPrinted) } }
        case UInt8(ascii: "g"): let m = raw(0) < 0 ? 0 : raw(0); if m == 0, cursorCol < cols { tabStops[cursorCol] = false } else if m == 3 { tabStops = Array(repeating: false, count: cols) }
        case UInt8(ascii: "h"): for v in params where v == 4 { insertMode = true }
        case UInt8(ascii: "l"): for v in params where v == 4 { insertMode = false }
        case UInt8(ascii: "m"): sgr()
        case UInt8(ascii: "n"):
            if raw(0) == 6 {
                let r = originMode ? cursorRow - top : cursorRow
                respond("\u{1b}[\(r + 1);\(min(cursorCol, cols - 1) + 1)R")
            } else if raw(0) == 5 { respond("\u{1b}[0n") }
        case UInt8(ascii: "c"): if raw(0) <= 0 { respond("\u{1b}[?62;22c") }
        case UInt8(ascii: "r"):
            let t = p(0) - 1, b = (raw(1) <= 0 ? rows : raw(1)) - 1
            if t < b, b < rows { top = t; bottom = b } else { top = 0; bottom = rows - 1 }
            moveTo(row: 0, col: 0)
        case UInt8(ascii: "s"): saveCursor()
        case UInt8(ascii: "u"): restoreCursor()
        default: break           // t (window ops), q, and unknown
        }
    }

    private func decMode(_ m: Int, _ on: Bool) {
        switch m {
        case 1: applicationCursorKeys = on
        case 6: originMode = on; moveTo(row: 0, col: 0)
        case 7: autowrap = on; if !on { wrapPending = false }
        case 25: cursorVisible = on
        case 47, 1047: setAlternate(on, clear: m == 1047 && !on)
        case 1048: if on { saveCursor() } else { restoreCursor() }
        case 1049:
            if on { saveCursor(); setAlternate(true, clear: true) } else { setAlternate(false, clear: false); restoreCursor() }
        case 2004: bracketedPaste = on
        default: break           // mouse modes, focus events, synchronized output, …
        }
    }

    // MARK: SGR

    private func sgr() {
        var i = 0
        while i < params.count {
            let v = params[i] < 0 ? 0 : params[i]
            switch v {
            case 0: pen = Pen()
            case 1: pen.attrs.insert(.bold)
            case 2: pen.attrs.insert(.dim)
            case 3: pen.attrs.insert(.italic)
            case 4:
                if i + 1 < params.count, colon[i + 1] {
                    if params[i + 1] == 0 { pen.attrs.remove(.underline) } else { pen.attrs.insert(.underline) }
                    i += 1
                } else { pen.attrs.insert(.underline) }
            case 5, 6: pen.attrs.insert(.blink)
            case 7: pen.attrs.insert(.inverse)
            case 8: pen.attrs.insert(.hidden)
            case 9: pen.attrs.insert(.strikethrough)
            case 21: pen.attrs.insert(.underline)
            case 22: pen.attrs.remove([.bold, .dim])
            case 23: pen.attrs.remove(.italic)
            case 24: pen.attrs.remove(.underline)
            case 25: pen.attrs.remove(.blink)
            case 27: pen.attrs.remove(.inverse)
            case 28: pen.attrs.remove(.hidden)
            case 29: pen.attrs.remove(.strikethrough)
            case 30...37: pen.fg = .indexed(UInt8(v - 30))
            case 38: if let (c, n) = extendedColor(at: i) { pen.fg = c; i += n }
            case 39: pen.fg = .default
            case 40...47: pen.bg = .indexed(UInt8(v - 40))
            case 48: if let (c, n) = extendedColor(at: i) { pen.bg = c; i += n }
            case 49: pen.bg = .default
            case 58: if let (_, n) = extendedColor(at: i) { i += n }     // underline color: parsed, not kept
            case 90...97: pen.fg = .indexed(UInt8(v - 90 + 8))
            case 100...107: pen.bg = .indexed(UInt8(v - 100 + 8))
            default: break
            }
            i += 1
        }
    }

    /// `38;5;n`, `38;2;r;g;b`, `38:5:n`, `38:2:r:g:b`, `38:2::r:g:b`. Returns the color and how many params it used.
    private func extendedColor(at i: Int) -> (Color, Int)? {
        guard i + 1 < params.count else { return nil }
        let kind = params[i + 1]
        if colon[i + 1] {
            var j = i + 1
            var sub: [Int] = []
            while j + 1 < params.count, colon[j + 1] { j += 1; sub.append(params[j]) }
            let used = j - i
            if kind == 5, let n = sub.first, n >= 0 { return (.indexed(UInt8(clamping: n)), used) }
            if kind == 2 {
                let c = sub.count >= 4 ? Array(sub.suffix(3)) : sub
                if c.count == 3 { return (.rgb(UInt8(clamping: max(0, c[0])), UInt8(clamping: max(0, c[1])), UInt8(clamping: max(0, c[2]))), used) }
            }
            return (.default, used)
        }
        if kind == 5, i + 2 < params.count { return (.indexed(UInt8(clamping: max(0, params[i + 2]))), 2) }
        if kind == 2, i + 4 < params.count {
            return (.rgb(UInt8(clamping: max(0, params[i + 2])), UInt8(clamping: max(0, params[i + 3])), UInt8(clamping: max(0, params[i + 4]))), 4)
        }
        return nil
    }

    // MARK: OSC

    private func finishOSC() {
        mode = .ground
        guard let semi = osc.firstIndex(of: UInt8(ascii: ";")) else { return }
        let code = String(decoding: osc[..<semi], as: UTF8.self)
        if code == "0" || code == "2" { title = String(decoding: osc[(semi + 1)...], as: UTF8.self) }
    }

    // MARK: Printing

    private static let decGraphics: [UInt32] = [
        0x25C6, 0x2592, 0x2409, 0x240C, 0x240D, 0x240A, 0x00B0, 0x00B1, 0x2424, 0x240B, 0x2518, 0x2510, 0x250C, 0x2514,
        0x253C, 0x23BA, 0x23BB, 0x2500, 0x23BC, 0x23BD, 0x251C, 0x2524, 0x2534, 0x252C, 0x2502, 0x2264, 0x2265, 0x03C0,
        0x2260, 0x00A3, 0x00B7,
    ]

    @inline(__always) private func put(_ scalar: UInt32) {
        var cp = scalar
        if lineDrawing, cp >= 0x60, cp <= 0x7E { cp = Self.decGraphics[Int(cp - 0x60)] }
        let w = Self.width(cp)
        if w == 0 { return }       // combining marks, joiners, variation selectors: not drawn separately
        if wrapPending {
            wrapPending = false
            if autowrap { cursorCol = 0; lineFeed() }
        }
        if w == 2, cursorCol == cols - 1 {
            if !autowrap || cols < 2 { return }
            screen[cursorRow][cursorCol] = blankCell()
            cursorCol = 0
            lineFeed()
        }
        if insertMode { insertChars(w) }
        let y = cursorRow, x = cursorCol
        // Overwriting half of a wide character clears its other half.
        if screen[y][x].width == 0, x > 0 { screen[y][x - 1] = blankCell() }
        if screen[y][x].width == 2, x + 1 < cols, w == 1 { screen[y][x + 1] = blankCell() }
        screen[y][x] = Cell(scalar: cp, width: UInt8(w), fg: pen.fg, bg: pen.bg, attributes: pen.attrs)
        if w == 2 {
            if x + 2 < cols, screen[y][x + 1].width == 2 { screen[y][x + 2] = blankCell() }
            screen[y][x + 1] = Cell(scalar: 0, width: 0, fg: pen.fg, bg: pen.bg, attributes: pen.attrs)
        }
        lastPrinted = cp
        cursorCol += w
        if cursorCol >= cols { cursorCol = cols - 1; wrapPending = true }
    }

    /// Terminal cell width of a scalar: 0 (combining), 1 or 2 (East Asian wide, emoji).
    static func width(_ cp: UInt32) -> Int {
        if cp < 0x300 { return 1 }
        switch cp {
        case 0x0300...0x036F, 0x0483...0x0489, 0x0591...0x05BD, 0x0610...0x061A, 0x064B...0x065F, 0x1AB0...0x1AFF,
             0x1DC0...0x1DFF, 0x200B...0x200F, 0x2028...0x202E, 0x2060...0x2064, 0x20D0...0x20FF, 0xFE00...0xFE0F,
             0xFE20...0xFE2F, 0xFEFF, 0x1F3FB...0x1F3FF, 0xE0000...0xE0FFF:
            return 0
        case 0x1100...0x115F, 0x231A...0x231B, 0x2329...0x232A, 0x23E9...0x23EC, 0x23F0, 0x23F3, 0x25FD...0x25FE,
             0x2614...0x2615, 0x2648...0x2653, 0x267F, 0x2693, 0x26A1, 0x26AA...0x26AB, 0x26BD...0x26BE, 0x26C4...0x26C5,
             0x26CE, 0x26D4, 0x26EA, 0x26F2...0x26F3, 0x26F5, 0x26FA, 0x26FD, 0x2705, 0x270A...0x270B, 0x2728, 0x274C,
             0x274E, 0x2753...0x2755, 0x2757, 0x2795...0x2797, 0x27B0, 0x27BF, 0x2B1B...0x2B1C, 0x2B50, 0x2B55,
             0x2E80...0x303E, 0x3041...0x33FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xA000...0xA4CF, 0xA960...0xA97F,
             0xAC00...0xD7A3, 0xF900...0xFAFF, 0xFE10...0xFE19, 0xFE30...0xFE6F, 0xFF00...0xFF60, 0xFFE0...0xFFE6,
             0x16FE0...0x18AFF, 0x1B000...0x1B2FF, 0x1F004, 0x1F0CF, 0x1F18E, 0x1F191...0x1F19A, 0x1F200...0x1F2FF,
             0x1F300...0x1F64F, 0x1F680...0x1F6FF, 0x1F7E0...0x1F7EB, 0x1F90C...0x1F9FF, 0x1FA70...0x1FAFF,
             0x20000...0x3FFFD:
            return 2
        default:
            return 1
        }
    }

    // MARK: Cursor + lines

    @inline(__always) private func blankCell() -> Cell { Cell(scalar: 0, width: 1, fg: .default, bg: pen.bg, attributes: []) }
    private func blankRow() -> [Cell] { Array(repeating: blankCell(), count: cols) }

    private func moveTo(row: Int, col: Int) {
        if originMode {
            cursorRow = min(max(top + row, top), bottom)
        } else {
            cursorRow = min(max(row, 0), rows - 1)
        }
        cursorCol = min(max(col, 0), cols - 1)
        wrapPending = false
    }

    private func lineFeed() { index() }

    private func index() {
        wrapPending = false
        if cursorRow == bottom { scrollUp(1) } else if cursorRow < rows - 1 { cursorRow += 1 }
    }

    private func reverseIndex() {
        wrapPending = false
        if cursorRow == top { scrollDown(1) } else if cursorRow > 0 { cursorRow -= 1 }
    }

    private func tab(_ n: Int) {
        var left = n
        while left > 0, cursorCol < cols - 1 {
            cursorCol += 1
            if tabStops[cursorCol] { left -= 1 }
        }
        wrapPending = false
    }

    private func backTab(_ n: Int) {
        var left = n
        while left > 0, cursorCol > 0 {
            cursorCol -= 1
            if tabStops[cursorCol] { left -= 1 }
        }
    }

    private func scrollUp(_ n: Int) {
        let n = min(n, bottom - top + 1)
        for _ in 0..<n {
            let line = screen.remove(at: top)
            if top == 0, !isAlternateScreen, scrollbackLimit > 0 { scrollback.append(line) }
            screen.insert(blankRow(), at: bottom)
        }
    }

    private func scrollDown(_ n: Int) {
        let n = min(n, bottom - top + 1)
        for _ in 0..<n {
            screen.remove(at: bottom)
            screen.insert(blankRow(), at: top)
        }
    }

    private func insertLines(_ n: Int) {
        guard cursorRow >= top, cursorRow <= bottom else { return }
        for _ in 0..<min(n, bottom - cursorRow + 1) {
            screen.remove(at: bottom)
            screen.insert(blankRow(), at: cursorRow)
        }
        cursorCol = 0
    }

    private func deleteLines(_ n: Int) {
        guard cursorRow >= top, cursorRow <= bottom else { return }
        for _ in 0..<min(n, bottom - cursorRow + 1) {
            screen.remove(at: cursorRow)
            screen.insert(blankRow(), at: bottom)
        }
        cursorCol = 0
    }

    private func insertChars(_ n: Int) {
        let x = min(cursorCol, cols - 1), n = min(n, cols - x)
        screen[cursorRow].removeLast(n)
        screen[cursorRow].insert(contentsOf: Array(repeating: blankCell(), count: n), at: x)
    }

    private func deleteChars(_ n: Int) {
        let x = min(cursorCol, cols - 1), n = min(n, cols - x)
        screen[cursorRow].removeSubrange(x..<(x + n))
        screen[cursorRow].append(contentsOf: Array(repeating: blankCell(), count: n))
    }

    private func eraseChars(_ n: Int) {
        let x = min(cursorCol, cols - 1)
        for i in x..<min(cols, x + n) { screen[cursorRow][i] = blankCell() }
    }

    private func eraseLine(_ m: Int) {
        let x = min(cursorCol, cols - 1)
        let range: Range<Int> = switch m { case 0: x..<cols; case 1: 0..<(x + 1); default: 0..<cols }
        let b = blankCell()
        for i in range { screen[cursorRow][i] = b }
    }

    private func eraseDisplay(_ m: Int) {
        switch m {
        case 0:
            eraseLine(0)
            for y in (cursorRow + 1)..<max(rows, cursorRow + 1) { screen[y] = blankRow() }
        case 1:
            for y in 0..<cursorRow { screen[y] = blankRow() }
            eraseLine(1)
        case 2:
            for y in 0..<rows { screen[y] = blankRow() }
        case 3:
            scrollback.removeAll()
        default: break
        }
    }

    private func alignmentTest() {
        for y in 0..<rows { screen[y] = Array(repeating: Cell(scalar: 0x45), count: cols) }
        moveTo(row: 0, col: 0)
    }

    private func saveCursor() {
        let s = Saved(row: cursorRow, col: cursorCol, pen: pen, origin: originMode, lineDrawing: lineDrawing)
        if isAlternateScreen { savedAlt = s } else { savedMain = s }
    }

    private func restoreCursor() {
        let s = isAlternateScreen ? savedAlt : savedMain
        cursorRow = min(s.row, rows - 1)
        cursorCol = min(s.col, cols - 1)
        pen = s.pen
        originMode = s.origin
        lineDrawing = s.lineDrawing
        wrapPending = false
    }

    private func setAlternate(_ on: Bool, clear: Bool) {
        guard on != isAlternateScreen else {
            if on && clear { for y in 0..<rows { screen[y] = blankRow() } }
            return
        }
        swap(&screen, &other)
        isAlternateScreen = on
        if on && clear { for y in 0..<rows { screen[y] = blankRow() } }
        if !on && clear { for y in 0..<rows { other[y] = blankRow() } }
        top = 0
        bottom = rows - 1
        wrapPending = false
    }

    // MARK: Reset + resize

    /// Full reset (RIS, `ESC c`): clears the screen and the scrollback, and every mode.
    public func reset() {
        screen = Array(repeating: Array(repeating: .blank, count: cols), count: rows)
        other = screen
        scrollback.removeAll()
        pen = Pen()
        top = 0; bottom = rows - 1
        cursorRow = 0; cursorCol = 0
        wrapPending = false; autowrap = true; originMode = false; insertMode = false; lineDrawing = false
        cursorVisible = true; isAlternateScreen = false; applicationCursorKeys = false; bracketedPaste = false
        savedMain = Saved(); savedAlt = Saved()
        tabStops = Self.defaultTabs(cols)
        title = ""
        lastPrinted = 0
        mode = .ground
        utf8Need = 0
        changeCount &+= 1
    }

    /// Resize without reflow: rows are truncated or padded; when the screen gets shorter, blank rows below the cursor go
    /// first, then rows from the top scroll into the scrollback.
    public func resize(cols newCols: Int, rows newRows: Int) {
        let newCols = max(1, newCols), newRows = max(1, newRows)
        guard newCols != cols || newRows != rows else { return }
        func fit(_ buf: inout [[Cell]], keepCursor: Bool, scrollOff: Bool) {
            for y in buf.indices {
                if buf[y].count > newCols { buf[y].removeLast(buf[y].count - newCols) }
                else if buf[y].count < newCols { buf[y].append(contentsOf: Array(repeating: .blank, count: newCols - buf[y].count)) }
                if let last = buf[y].last, last.width == 2 { buf[y][newCols - 1] = .blank }
            }
            if buf.count > newRows {
                var excess = buf.count - newRows
                while excess > 0, buf.count - 1 > (keepCursor ? cursorRow : -1), buf.last.map({ $0.allSatisfy { $0.scalar == 0 } }) == true {
                    buf.removeLast(); excess -= 1
                }
                if excess > 0 {
                    let gone = buf.prefix(excess)
                    if scrollOff, scrollbackLimit > 0 { for l in gone { scrollback.append(l) } }
                    buf.removeFirst(excess)
                    if keepCursor { cursorRow = max(0, cursorRow - excess) }
                }
            } else {
                while buf.count < newRows { buf.append(Array(repeating: .blank, count: newCols)) }
            }
        }
        fit(&screen, keepCursor: true, scrollOff: !isAlternateScreen)
        fit(&other, keepCursor: false, scrollOff: isAlternateScreen)
        cols = newCols
        rows = newRows
        top = 0
        bottom = rows - 1
        cursorRow = min(cursorRow, rows - 1)
        cursorCol = min(cursorCol, cols - 1)
        savedMain.row = min(savedMain.row, rows - 1); savedMain.col = min(savedMain.col, cols - 1)
        savedAlt.row = min(savedAlt.row, rows - 1); savedAlt.col = min(savedAlt.col, cols - 1)
        wrapPending = false
        tabStops = Self.defaultTabs(cols)
        changeCount &+= 1
    }

    private static func defaultTabs(_ cols: Int) -> [Bool] { (0..<cols).map { $0 % 8 == 0 && $0 > 0 } }

    /// The 256-color palette as RGB (for renderers): 0–15 xterm defaults, the 6×6×6 cube, 24 grays.
    public static func rgb(forIndex i: UInt8) -> (UInt8, UInt8, UInt8) {
        let base: [(UInt8, UInt8, UInt8)] = [
            (0, 0, 0), (205, 49, 49), (13, 188, 121), (229, 229, 16), (36, 114, 200), (188, 63, 188), (17, 168, 205), (229, 229, 229),
            (102, 102, 102), (241, 76, 76), (35, 209, 139), (245, 245, 67), (59, 142, 234), (214, 112, 214), (41, 184, 219), (255, 255, 255),
        ]
        if i < 16 { return base[Int(i)] }
        if i < 232 {
            let n = Int(i) - 16
            let v: (Int) -> UInt8 = { $0 == 0 ? 0 : UInt8(55 + $0 * 40) }
            return (v(n / 36), v((n / 6) % 6), v(n % 6))
        }
        let g = UInt8(8 + (Int(i) - 232) * 10)
        return (g, g, g)
    }
}

/// Fixed-capacity ring of scrollback lines.
private struct Ring {
    private var storage: [[TerminalEmulator.Cell]] = []
    private var start = 0
    let capacity: Int

    init(capacity: Int) { self.capacity = capacity }

    var count: Int { storage.count }

    subscript(i: Int) -> [TerminalEmulator.Cell] { storage[(start + i) % storage.count] }

    mutating func append(_ line: [TerminalEmulator.Cell]) {
        guard capacity > 0 else { return }
        if storage.count < capacity { storage.append(line) } else {
            storage[start] = line
            start = (start + 1) % capacity
        }
    }

    mutating func removeAll() { storage.removeAll(); start = 0 }
}
