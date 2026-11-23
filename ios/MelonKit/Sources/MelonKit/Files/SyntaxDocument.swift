import Foundation

/// The result of lexing a whole text once (off the main thread): where each line starts and the lexer state there.
public struct SyntaxSnapshot: Sendable {
    public let lineStarts: [Int]
    let states: [LexState]
    /// The widest line in display columns (for the no-wrap layout width).
    public let maxLineLength: Int
}

/// A text's lines and per-line lexer states, kept up to date across edits, so the editor can color any range on
/// demand (only what is on screen) and re-lex only what an edit changed.
///
/// Edits are recorded as they happen (`noteEdit`, cheap: it splices the line table) and re-lexed later in one batch
/// (`reparse`, debounced by the caller), from the first edited line until the lexer state at a line start matches the
/// one stored before the edit.
public final class SyntaxDocument {
    public let highlighter: SyntaxHighlighter
    public private(set) var lineStarts: [Int] = [0]
    private var states: [LexState] = [.initial]
    /// Lines whose start state is stale (an edit since the last `reparse`).
    public private(set) var dirty: Range<Int>?
    /// Bumped on every edit (lets a background full parse notice it went stale).
    public private(set) var version = 0
    private var scratch: [UInt16] = []
    private var tokenScratch: [SyntaxToken] = []

    public init(language: SyntaxLanguage) {
        highlighter = SyntaxHighlighter(language: language)
    }

    public var lineCount: Int { lineStarts.count }

    // MARK: Whole-text parse

    /// `[start, end)` of every line, the end excluding `\n` / `\r\n`.
    static func lineBounds(_ buf: UnsafeBufferPointer<UInt16>) -> [(Int, Int)] {
        var out: [(Int, Int)] = []
        var s = 0
        for j in 0..<buf.count where buf[j] == 10 {
            out.append((s, j > s && buf[j - 1] == 13 ? j - 1 : j))
            s = j + 1
        }
        out.append((s, buf.count))
        return out
    }

    /// Lex the whole text (safe on any thread).
    public static func parse(_ units: [UInt16], language: SyntaxLanguage) -> SyntaxSnapshot {
        let h = SyntaxHighlighter(language: language)
        return units.withUnsafeBufferPointer { buf in
            let bounds = lineBounds(buf)
            var starts: [Int] = []
            var states: [LexState] = []
            starts.reserveCapacity(bounds.count)
            states.reserveCapacity(bounds.count)
            var state = LexState.initial
            var sink: [SyntaxToken] = []
            var longest = 0
            for (s, e) in bounds {
                starts.append(s)
                states.append(state)
                if (e - s) * 4 > longest {
                    // Display columns: a tab is up to 4, East Asian wide characters 2.
                    var cols = 0
                    for j in s..<e { let c = buf[j]; cols += c == 9 ? 4 : (c >= 0x1100 && (c < 0xD800 || c > 0xDFFF) ? 2 : (c >= 0xDC00 && c <= 0xDFFF ? 0 : 1)) }
                    longest = max(longest, cols)
                }
                if !h.isPlain {
                    state = h.tokenizeLine(buf, start: s, end: e, base: 0, state: state, into: &sink)
                    sink.removeAll(keepingCapacity: true)
                }
            }
            return SyntaxSnapshot(lineStarts: starts, states: states, maxLineLength: longest)
        }
    }

    /// Take a background parse's result. Returns false (and changes nothing) when the text was edited since.
    @discardableResult
    public func adopt(_ snapshot: SyntaxSnapshot, ifVersion v: Int) -> Bool {
        guard v == version else { return false }
        lineStarts = snapshot.lineStarts
        states = snapshot.states
        dirty = nil
        return true
    }

    /// Parse synchronously (small texts, tests).
    public func load(_ text: String) {
        let snap = Self.parse(Array(text.utf16), language: highlighter.language)
        lineStarts = snap.lineStarts
        states = snap.states
        dirty = nil
        version += 1
    }

    // MARK: Lines

    /// The 0-based line holding UTF-16 offset `offset`.
    public func line(containing offset: Int) -> Int {
        var lo = 0, hi = lineStarts.count - 1
        while lo < hi {
            let mid = (lo + hi + 1) / 2
            if lineStarts[mid] <= offset { lo = mid } else { hi = mid - 1 }
        }
        return lo
    }

    /// The characters of `lines` (terminators included), clamped to `length`.
    public func characterRange(ofLines lines: Range<Int>, length: Int) -> NSRange {
        let lo = max(0, min(lines.lowerBound, lineStarts.count - 1))
        let hi = max(lo, min(lines.upperBound, lineStarts.count))
        let s = min(lineStarts[lo], length)
        let e = hi < lineStarts.count ? min(lineStarts[hi], length) : length
        return NSRange(location: s, length: max(0, e - s))
    }

    // MARK: Edits

    /// Record an edit already applied to `text` (NSTextStorage's `editedRange` and `changeInLength`).
    public func noteEdit(in text: NSString, editedRange: NSRange, changeInLength delta: Int) {
        version += 1
        let oldLoc = editedRange.location
        let oldEnd = editedRange.location + editedRange.length - delta
        let first = line(containing: oldLoc)
        // Old line starts whose newline was inside the replaced span go away…
        var removeEnd = first + 1
        while removeEnd < lineStarts.count, lineStarts[removeEnd] <= oldEnd { removeEnd += 1 }
        let removed = removeEnd - (first + 1)
        // …the new span's newlines add line starts…
        var inserted: [Int] = []
        if editedRange.length > 0 {
            ensureScratch(editedRange.length)
            scratch.withUnsafeMutableBufferPointer { b in
                text.getCharacters(b.baseAddress!, range: editedRange)
                for k in 0..<editedRange.length where b[k] == 10 { inserted.append(editedRange.location + k + 1) }
            }
        }
        // …and everything after moves by delta.
        for k in removeEnd..<lineStarts.count { lineStarts[k] += delta }
        lineStarts.replaceSubrange((first + 1)..<removeEnd, with: inserted)
        states.replaceSubrange((first + 1)..<removeEnd, with: Array(repeating: LexState.initial, count: inserted.count))
        let shift = inserted.count - removed
        let editedLines = first..<(first + inserted.count + 1)
        if let d = dirty {
            let upper = d.upperBound > first ? max(d.upperBound + shift, editedLines.upperBound) : d.upperBound
            dirty = min(d.lowerBound, first)..<max(upper, editedLines.upperBound)
        } else {
            dirty = editedLines
        }
        dirty = dirty!.clamped(to: 0..<lineStarts.count)
    }

    /// Re-lex the edited lines (and as far past them as states changed). Returns the lines whose colors may differ.
    @discardableResult
    public func reparse(_ text: NSString) -> Range<Int>? {
        guard let d = dirty else { return nil }
        dirty = nil
        guard !highlighter.isPlain else { return d }
        let length = text.length
        var line = d.lowerBound
        var state = states[line]
        while line < lineStarts.count {
            let r = characterRange(ofLines: line..<(line + 1), length: length)
            state = lexState(after: r, in: text, state: state)
            line += 1
            if line >= lineStarts.count { break }
            if line >= d.upperBound, states[line] == state { break }
            states[line] = state
        }
        return d.lowerBound..<max(line, d.upperBound)
    }

    private func lexState(after r: NSRange, in text: NSString, state: LexState) -> LexState {
        ensureScratch(r.length)
        return scratch.withUnsafeMutableBufferPointer { b in
            if r.length > 0 { text.getCharacters(b.baseAddress!, range: r) }
            var e = r.length
            if e > 0, b[e - 1] == 10 { e -= 1 }
            if e > 0, b[e - 1] == 13 { e -= 1 }
            tokenScratch.removeAll(keepingCapacity: true)
            return highlighter.tokenizeLine(UnsafeBufferPointer(b), start: 0, end: e, base: r.location, state: state, into: &tokenScratch)
        }
    }

    /// Tokens of `lines`, lexed now from their stored start states.
    public func tokens(lines: Range<Int>, in text: NSString) -> [SyntaxToken] {
        guard !highlighter.isPlain, !lines.isEmpty else { return [] }
        let length = text.length
        let all = characterRange(ofLines: lines, length: length)
        guard all.length > 0 else { return [] }
        ensureScratch(all.length)
        var out: [SyntaxToken] = []
        scratch.withUnsafeMutableBufferPointer { b in
            text.getCharacters(b.baseAddress!, range: all)
            let buf = UnsafeBufferPointer(b)
            for line in lines where line < lineStarts.count {
                let s = lineStarts[line] - all.location
                var e = (line + 1 < lineStarts.count ? lineStarts[line + 1] : length) - all.location
                e = min(e, all.length)
                if e > s, buf[e - 1] == 10 { e -= 1 }
                if e > s, buf[e - 1] == 13 { e -= 1 }
                _ = highlighter.tokenizeLine(buf, start: s, end: max(s, e), base: all.location, state: states[line], into: &out)
            }
        }
        return out
    }

    private func ensureScratch(_ n: Int) {
        if scratch.count < n { scratch = Array(repeating: 0, count: max(n, scratch.count * 2)) }
    }
}
