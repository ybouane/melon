import Foundation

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

/// What the terminal renderer draws: a scrollback + screen of cells and a cursor. The app's emulator implements it
/// now; MelonKit's `TerminalEmulator` can be adapted to it when it lands.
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
}

/// A compact VT100/xterm emulator: cursor movement, erase, scroll regions, insert/delete, SGR (16/256/true color),
/// the alternate screen, DECCKM and bracketed paste. Enough for shells, git, top, vim and the agent CLIs.
@MainActor
final class MiniTerminalEmulator: TerminalGrid {
    static let scrollbackLimit = 5000

    private(set) var cols: Int
    private(set) var rows: Int
    private var scrollback: [[TermCell]] = []
    private var screen: [[TermCell]]
    private var savedMain: (screen: [[TermCell]], x: Int, y: Int)?
    private var x = 0, y = 0
    private var saved: (x: Int, y: Int, attrs: TermAttrs) = (0, 0, TermAttrs())
    private var attrs = TermAttrs()
    private var top = 0, bottom: Int
    private var wrapPending = false
    private var autoWrap = true
    private var originMode = false
    private(set) var cursorVisible = true
    private(set) var applicationCursorKeys = false
    private(set) var bracketedPaste = false
    private var lastPrinted: Character?

    /// Replies the terminal must send back (device status, attributes).
    var respond: ((String) -> Void)?
    var titleChanged: ((String) -> Void)?

    private enum State { case ground, escape, csi, osc, oscEscape, charset, dcs, dcsEscape }
    private var state: State = .ground
    private var params = ""
    private var oscText = ""

    init(cols: Int = 80, rows: Int = 24) {
        self.cols = max(2, cols); self.rows = max(2, rows)
        bottom = self.rows - 1
        screen = Array(repeating: Array(repeating: TermCell(), count: self.cols), count: self.rows)
    }

    var lineCount: Int { scrollback.count + rows }
    func line(_ index: Int) -> [TermCell] {
        index < scrollback.count ? scrollback[index] : screen[min(rows - 1, max(0, index - scrollback.count))]
    }
    var cursor: (line: Int, col: Int) { (scrollback.count + y, min(x, cols - 1)) }

    func reset(cols: Int, rows: Int) {
        self.cols = max(2, cols); self.rows = max(2, rows)
        scrollback = []
        screen = blankScreen()
        savedMain = nil
        x = 0; y = 0; attrs = TermAttrs(); saved = (0, 0, TermAttrs())
        top = 0; bottom = self.rows - 1
        wrapPending = false; autoWrap = true; originMode = false
        cursorVisible = true; applicationCursorKeys = false; bracketedPaste = false
        state = .ground; params = ""; oscText = ""
    }

    private func blankLine() -> [TermCell] { Array(repeating: TermCell(ch: " ", attrs: TermAttrs(bg: attrs.bg)), count: cols) }
    private func blankScreen() -> [[TermCell]] { Array(repeating: Array(repeating: TermCell(), count: cols), count: rows) }

    // MARK: Input

    func feed(_ text: String) {
        for scalar in text.unicodeScalars { process(scalar) }
    }

    private func process(_ s: Unicode.Scalar) {
        switch state {
        case .ground:
            ground(s)
        case .escape:
            escape(s)
        case .csi:
            if s.value >= 0x40 && s.value <= 0x7E { csi(Character(s)); state = .ground }
            else if s.value == 0x1B { state = .escape }
            else if s.value < 0x20 { control(s) }
            else { params.unicodeScalars.append(s) }
        case .osc:
            if s.value == 0x07 { osc(); state = .ground }
            else if s.value == 0x1B { state = .oscEscape }
            else if oscText.count < 4096 { oscText.unicodeScalars.append(s) }
        case .oscEscape:
            osc(); state = s == "\\" ? .ground : .escape
            if state == .escape { escape(s) }
        case .charset:
            state = .ground
        case .dcs:
            if s.value == 0x1B { state = .dcsEscape } else if s.value == 0x07 { state = .ground }
        case .dcsEscape:
            state = s == "\\" ? .ground : .dcs
        }
    }

    private func ground(_ s: Unicode.Scalar) {
        if s.value < 0x20 || s.value == 0x7F { control(s); return }
        // Combining marks join the previous cell.
        if s.properties.generalCategory == .nonspacingMark || s.properties.generalCategory == .enclosingMark || s.value == 0x200D || (0xFE00...0xFE0F).contains(s.value) {
            appendToPrevious(s); return
        }
        put(Character(s), wide: Self.isWide(s))
    }

    private func control(_ s: Unicode.Scalar) {
        switch s.value {
        case 0x07: break                                  // BEL
        case 0x08: if x > 0 { x -= 1 }; wrapPending = false // BS
        case 0x09:                                         // TAB
            x = min(cols - 1, (x / 8 + 1) * 8); wrapPending = false
        case 0x0A, 0x0B, 0x0C: lineFeed()
        case 0x0D: x = 0; wrapPending = false
        case 0x1B: state = .escape; params = ""
        default: break
        }
    }

    private func escape(_ s: Unicode.Scalar) {
        state = .ground
        switch s {
        case "[": state = .csi; params = ""
        case "]": state = .osc; oscText = ""
        case "P": state = .dcs
        case "(", ")", "*", "+", "-", ".", "/": state = .charset
        case "7": saved = (x, y, attrs)
        case "8": x = saved.x; y = saved.y; attrs = saved.attrs; wrapPending = false
        case "D": lineFeed()
        case "E": x = 0; lineFeed()
        case "M": reverseIndex()
        case "c": reset(cols: cols, rows: rows)
        case "=", ">": break
        default: break
        }
    }

    private func osc() {
        let parts = oscText.split(separator: ";", maxSplits: 1).map(String.init)
        if parts.count == 2, parts[0] == "0" || parts[0] == "2" { titleChanged?(parts[1]) }
        oscText = ""
    }

    // MARK: Printing

    private func put(_ ch: Character, wide: Bool) {
        if wrapPending && autoWrap {
            x = 0; lineFeed()
        }
        wrapPending = false
        if wide && x == cols - 1 {
            screen[y][x] = TermCell(ch: " ", attrs: attrs)
            x = 0; lineFeed()
        }
        screen[y][x] = TermCell(ch: ch, attrs: attrs)
        lastPrinted = ch
        if wide, x + 1 < cols {
            screen[y][x + 1] = TermCell(ch: " ", attrs: attrs, continuation: true)
            x += 1
        }
        if x == cols - 1 { wrapPending = true } else { x += 1 }
    }

    private func appendToPrevious(_ s: Unicode.Scalar) {
        var px = wrapPending ? x : x - 1
        if px < 0 { return }
        if screen[y][px].continuation, px > 0 { px -= 1 }
        var str = String(screen[y][px].ch)
        str.unicodeScalars.append(s)
        if let c = str.first, str.count == 1 { screen[y][px].ch = c }
    }

    static func isWide(_ s: Unicode.Scalar) -> Bool {
        let v = s.value
        if v < 0x1100 { return false }
        return (0x1100...0x115F).contains(v) || (0x2E80...0xA4CF).contains(v) || (0xAC00...0xD7A3).contains(v)
            || (0xF900...0xFAFF).contains(v) || (0xFE30...0xFE4F).contains(v) || (0xFF00...0xFF60).contains(v)
            || (0xFFE0...0xFFE6).contains(v) || (0x1F300...0x1F64F).contains(v) || (0x1F900...0x1F9FF).contains(v)
            || (0x1F680...0x1F6FF).contains(v) || (0x20000...0x3FFFD).contains(v)
    }

    // MARK: Scrolling

    private func lineFeed() {
        if y == bottom { scrollUp(1) } else if y < rows - 1 { y += 1 }
        wrapPending = false
    }

    private func reverseIndex() {
        if y == top { scrollDown(1) } else if y > 0 { y -= 1 }
    }

    private func scrollUp(_ n: Int) {
        for _ in 0..<max(1, min(n, bottom - top + 1)) {
            let removed = screen.remove(at: top)
            // Only lines leaving the top of the main screen's full region become scrollback.
            if top == 0, savedMain == nil {
                scrollback.append(removed)
                if scrollback.count > Self.scrollbackLimit { scrollback.removeFirst(scrollback.count - Self.scrollbackLimit) }
            }
            screen.insert(blankLine(), at: bottom)
        }
    }

    private func scrollDown(_ n: Int) {
        for _ in 0..<max(1, min(n, bottom - top + 1)) {
            screen.remove(at: bottom)
            screen.insert(blankLine(), at: top)
        }
    }

    // MARK: CSI

    private func csi(_ final: Character) {
        let isPrivate = params.hasPrefix("?")
        let body = params.trimmingCharacters(in: CharacterSet(charactersIn: "?>=! "))
        let ps = body.split(separator: ";", omittingEmptySubsequences: false).map { Int($0.split(separator: ":").first ?? "") }
        func p(_ i: Int, _ d: Int = 1) -> Int { (i < ps.count ? ps[i] : nil).map { $0 == 0 ? d : $0 } ?? d }
        func p0(_ i: Int) -> Int { (i < ps.count ? ps[i] : nil) ?? 0 }
        wrapPending = false
        switch final {
        case "A": y = max(y >= top ? top : 0, y - p(0))
        case "B", "e": y = min(y <= bottom ? bottom : rows - 1, y + p(0))
        case "C", "a": x = min(cols - 1, x + p(0))
        case "D": x = max(0, x - p(0))
        case "E": y = min(bottom, y + p(0)); x = 0
        case "F": y = max(top, y - p(0)); x = 0
        case "G", "`": x = min(cols - 1, max(0, p(0) - 1))
        case "d": y = min(rows - 1, max(0, p(0) - 1 + (originMode ? top : 0)))
        case "H", "f":
            y = min(rows - 1, max(0, p(0) - 1 + (originMode ? top : 0)))
            x = min(cols - 1, max(0, p(1) - 1))
        case "J": eraseDisplay(p0(0))
        case "K": eraseLine(p0(0))
        case "L":
            guard y >= top && y <= bottom else { break }
            for _ in 0..<min(p(0), bottom - y + 1) { screen.remove(at: bottom); screen.insert(blankLine(), at: y) }
        case "M":
            guard y >= top && y <= bottom else { break }
            for _ in 0..<min(p(0), bottom - y + 1) { screen.remove(at: y); screen.insert(blankLine(), at: bottom) }
        case "P":
            let n = min(p(0), cols - x)
            screen[y].removeSubrange(x..<(x + n))
            screen[y].append(contentsOf: Array(repeating: TermCell(attrs: TermAttrs(bg: attrs.bg)), count: n))
        case "@":
            let n = min(p(0), cols - x)
            screen[y].insert(contentsOf: Array(repeating: TermCell(attrs: TermAttrs(bg: attrs.bg)), count: n), at: x)
            screen[y].removeLast(n)
        case "X":
            for i in x..<min(cols, x + p(0)) { screen[y][i] = TermCell(attrs: TermAttrs(bg: attrs.bg)) }
        case "S": scrollUp(p(0))
        case "T": if !isPrivate { scrollDown(p(0)) }
        case "b":
            if let c = lastPrinted { for _ in 0..<min(p(0), 1000) { put(c, wide: false) } }
        case "m": sgr(ps)
        case "r":
            let t = p(0) - 1, b = (ps.count > 1 ? ps[1] : nil).map { $0 == 0 ? rows : $0 } ?? rows
            if t < b - 1 && b <= rows { top = max(0, t); bottom = b - 1 } else { top = 0; bottom = rows - 1 }
            x = 0; y = originMode ? top : 0
        case "s": saved = (x, y, attrs)
        case "u": x = saved.x; y = saved.y
        case "h", "l": setMode(ps, isPrivate: isPrivate, on: final == "h")
        case "n":
            if p0(0) == 6 { respond?("\u{1B}[\(y + 1);\(x + 1)R") } else if p0(0) == 5 { respond?("\u{1B}[0n") }
        case "c":
            if !params.hasPrefix(">") { respond?("\u{1B}[?62;22c") }
        default:
            break
        }
    }

    private func eraseDisplay(_ mode: Int) {
        switch mode {
        case 0:
            eraseLine(0)
            if y + 1 < rows { for r in (y + 1)..<rows { screen[r] = blankLine() } }
        case 1:
            eraseLine(1)
            for r in 0..<y { screen[r] = blankLine() }
        case 2:
            for r in 0..<rows { screen[r] = blankLine() }
        case 3:
            scrollback.removeAll()
        default: break
        }
    }

    private func eraseLine(_ mode: Int) {
        let blank = TermCell(attrs: TermAttrs(bg: attrs.bg))
        switch mode {
        case 0: for i in min(x, cols - 1)..<cols { screen[y][i] = blank }
        case 1: for i in 0...min(x, cols - 1) { screen[y][i] = blank }
        case 2: screen[y] = blankLine()
        default: break
        }
    }

    private func setMode(_ ps: [Int?], isPrivate: Bool, on: Bool) {
        guard isPrivate else { return }
        for m in ps.compactMap({ $0 }) {
            switch m {
            case 1: applicationCursorKeys = on
            case 6: originMode = on; x = 0; y = on ? top : 0
            case 7: autoWrap = on
            case 25: cursorVisible = on
            case 47, 1047, 1049:
                if on, savedMain == nil {
                    if m == 1049 { saved = (x, y, attrs) }
                    savedMain = (screen, x, y)
                    screen = blankScreen()
                } else if !on, let main = savedMain {
                    screen = main.screen
                    savedMain = nil
                    if m == 1049 { x = saved.x; y = saved.y; attrs = saved.attrs } else { x = main.x; y = main.y }
                }
                top = 0; bottom = rows - 1
            case 2004: bracketedPaste = on
            default: break
            }
        }
    }

    private func sgr(_ ps: [Int?]) {
        let codes = ps.isEmpty ? [0] : ps.map { $0 ?? 0 }
        var i = 0
        while i < codes.count {
            let c = codes[i]
            switch c {
            case 0: attrs = TermAttrs()
            case 1: attrs.bold = true
            case 2: attrs.dim = true
            case 3: attrs.italic = true
            case 4: attrs.underline = true
            case 7: attrs.inverse = true
            case 9: attrs.strike = true
            case 21, 22: attrs.bold = false; attrs.dim = false
            case 23: attrs.italic = false
            case 24: attrs.underline = false
            case 27: attrs.inverse = false
            case 29: attrs.strike = false
            case 30...37: attrs.fg = .palette(UInt8(c - 30))
            case 39: attrs.fg = .default
            case 40...47: attrs.bg = .palette(UInt8(c - 40))
            case 49: attrs.bg = .default
            case 90...97: attrs.fg = .palette(UInt8(c - 90 + 8))
            case 100...107: attrs.bg = .palette(UInt8(c - 100 + 8))
            case 38, 48:
                var color: TermColor?
                if i + 2 < codes.count, codes[i + 1] == 5 {
                    color = .palette(UInt8(clamping: codes[i + 2])); i += 2
                } else if i + 4 < codes.count, codes[i + 1] == 2 {
                    color = .rgb(UInt8(clamping: codes[i + 2]), UInt8(clamping: codes[i + 3]), UInt8(clamping: codes[i + 4])); i += 4
                }
                if let color { if c == 38 { attrs.fg = color } else { attrs.bg = color } }
            default: break
            }
            i += 1
        }
    }
}
