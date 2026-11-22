import Foundation

/// A text selection in a terminal's lines (scrollback followed by the screen), made by a long press and extended by
/// dragging its ends. Positions are cells: `line` indexes scrollback + screen, `col` a column. Both ends are inclusive.
public struct TerminalSelection: Equatable, Sendable {
    public struct Position: Comparable, Hashable, Sendable {
        public var line: Int
        public var col: Int
        public init(line: Int, col: Int) { self.line = line; self.col = col }
        public static func < (a: Position, b: Position) -> Bool { (a.line, a.col) < (b.line, b.col) }
    }

    /// Where the selection was started (or the end that isn't being dragged).
    public var anchor: Position
    /// The end that moves.
    public var head: Position

    public init(anchor: Position, head: Position) { self.anchor = anchor; self.head = head }

    public var start: Position { min(anchor, head) }
    public var end: Position { max(anchor, head) }

    public func contains(line: Int, col: Int) -> Bool {
        let p = Position(line: line, col: col)
        return p >= start && p <= end
    }

    /// The selected columns of `line` (nil when the line isn't selected). `width` is the line's length.
    public func columns(onLine line: Int, width: Int) -> ClosedRange<Int>? {
        guard line >= start.line, line <= end.line, width > 0 else { return nil }
        let lo = line == start.line ? start.col : 0
        let hi = line == end.line ? end.col : width - 1
        guard lo <= hi else { return nil }
        return max(0, lo)...max(0, min(hi, width - 1))
    }

    /// The selection a long press starts at a cell: the word under it (letters, digits and the characters paths and
    /// URLs are made of), or that single cell when it isn't part of one.
    public static func word(at p: Position, in cells: [Character?]) -> TerminalSelection {
        guard !cells.isEmpty else { return TerminalSelection(anchor: p, head: p) }
        var col = min(max(0, p.col), cells.count - 1)
        // The right half of a wide character belongs to its left half.
        while col > 0, cells[col] == nil { col -= 1 }
        guard let ch = cells[col], isWord(ch) else {
            return TerminalSelection(anchor: Position(line: p.line, col: col), head: Position(line: p.line, col: wideEnd(col, cells)))
        }
        var lo = col, hi = col
        while lo > 0, cells[lo - 1].map(isWord) ?? true { lo -= 1 }
        while hi < cells.count - 1, cells[hi + 1].map(isWord) ?? true { hi += 1 }
        while lo < hi, cells[lo] == nil { lo += 1 }
        return TerminalSelection(anchor: Position(line: p.line, col: lo), head: Position(line: p.line, col: hi))
    }

    private static func wideEnd(_ col: Int, _ cells: [Character?]) -> Int {
        var c = col
        while c + 1 < cells.count, cells[c + 1] == nil { c += 1 }
        return c
    }

    static func isWord(_ ch: Character) -> Bool {
        if ch.isLetter || ch.isNumber { return true }
        return "_-./~:@%+=#?&*$".contains(ch)
    }

    /// The selected text: each line's selected cells (wide-character halves once), trailing blanks dropped, lines
    /// joined with newlines. `line(i)` gives a line's cells, nil for the right half of a wide character.
    public func text(lines lineCount: Int, line: (Int) -> [Character?]) -> String {
        let first = max(0, start.line), last = min(end.line, lineCount - 1)
        guard first <= last else { return "" }
        var out: [String] = []
        for i in first...last {
            let cells = line(i)
            guard let cols = columns(onLine: i, width: cells.count) else { out.append(""); continue }
            var s = String(cells[cols].compactMap { $0 })
            while s.last == " " { s.removeLast() }
            out.append(s)
        }
        return out.joined(separator: "\n")
    }
}
