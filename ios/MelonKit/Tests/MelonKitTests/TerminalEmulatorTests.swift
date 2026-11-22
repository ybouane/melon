import Foundation
import Testing
@testable import MelonKit

private typealias T = TerminalEmulator

private func term(_ cols: Int = 10, _ rows: Int = 4, _ input: String = "") -> T {
    let t = T(cols: cols, rows: rows, scrollbackLimit: 100)
    t.feed(input)
    return t
}

@Test func printsAndWraps() {
    let t = term(5, 3, "hello world")
    #expect(t.rowText(0) == "hello")
    #expect(t.rowText(1) == " worl")
    #expect(t.rowText(2) == "d")
    #expect(t.cursorRow == 2 && t.cursorCol == 1)
    // Exactly filling a row leaves the wrap pending: CR LF doesn't add a blank line.
    let u = term(5, 3, "abcde\r\nf")
    #expect(u.rowText(0) == "abcde" && u.rowText(1) == "f")
}

@Test func controlCharacters() {
    let t = term(20, 3, "ab\tc\r\nxy\u{8}z\u{7}")
    #expect(t.rowText(0) == "ab      c")
    #expect(t.rowText(1) == "xz")
}

@Test func cursorMovement() {
    let t = term(10, 5)
    t.feed("\u{1b}[3;4HX")            // CUP row 3 col 4
    #expect(t.row(2)[3].character == "X")
    t.feed("\u{1b}[2AY")              // up 2 → row 0, col 4
    #expect(t.row(0)[4].character == "Y")
    t.feed("\u{1b}[BZ")               // down 1, col 5
    #expect(t.row(1)[5].character == "Z")
    t.feed("\u{1b}[3DW")              // back 3 → col 3
    #expect(t.row(1)[3].character == "W")
    t.feed("\u{1b}[GV")               // col 1
    #expect(t.row(1)[0].character == "V")
    t.feed("\u{1b}[5d\u{1b}[9GU")     // VPA row 5, CHA col 9
    #expect(t.row(4)[8].character == "U")
    t.feed("\u{1b}[2FQ")              // two lines up, col 0
    #expect(t.row(2)[0].character == "Q")
    t.feed("\u{1b}[E\u{1b}[2CR")      // next line, forward 2
    #expect(t.row(3)[2].character == "R")
    t.feed("\u{1b}[99;99H")
    #expect(t.cursorRow == 4 && t.cursorCol == 9)
    t.feed("\u{1b}7\u{1b}[1;1H\u{1b}8")
    #expect(t.cursorRow == 4 && t.cursorCol == 9)
    t.feed("\u{1b}[2;2H\u{1b}[s\u{1b}[H\u{1b}[u")
    #expect(t.cursorRow == 1 && t.cursorCol == 1)
}

@Test func eraseInDisplayAndLine() {
    let t = term(5, 3, "aaaaabbbbbccccc")
    t.feed("\u{1b}[2;3H\u{1b}[K")
    #expect(t.rowText(1) == "bb")
    t.feed("\u{1b}[1K")
    #expect(t.rowText(1) == "")
    t.feed("\u{1b}[1;3H\u{1b}[J")
    #expect(t.rowText(0) == "aa" && t.rowText(2) == "")
    t.feed("x\u{1b}[2J")
    #expect(t.screenText == "\n\n")
    let u = term(5, 2, "abcde")
    u.feed("\u{1b}[1;2H\u{1b}[2X")
    #expect(u.rowText(0) == "a  de")
}

@Test func sgrAttributesAndColors() {
    let t = term(20, 2)
    t.feed("\u{1b}[1;3;4;31;42mA\u{1b}[0mB\u{1b}[38;5;208;48;2;1;2;3mC\u{1b}[38:2::10:20:30mD\u{1b}[7;2;9mE\u{1b}[22;27mF\u{1b}[93;104mG\u{1b}[39;49;4:0mH")
    let r = t.row(0)
    #expect(r[0].attributes == [.bold, .italic, .underline] && r[0].fg == .indexed(1) && r[0].bg == .indexed(2))
    #expect(r[1].attributes == [] && r[1].fg == .default && r[1].bg == .default)
    #expect(r[2].fg == .indexed(208) && r[2].bg == .rgb(1, 2, 3))
    #expect(r[3].fg == .rgb(10, 20, 30) && r[3].bg == .rgb(1, 2, 3))
    #expect(r[4].attributes == [.inverse, .dim, .strikethrough])
    #expect(r[5].attributes == [.strikethrough])
    #expect(r[6].fg == .indexed(11) && r[6].bg == .indexed(12))
    #expect(r[7].fg == .default && r[7].bg == .default && !r[7].attributes.contains(.underline))
    t.feed("\u{1b}[38;2;300;0;0mI")
    #expect(t.row(0)[8].fg == .rgb(255, 0, 0))
}

@Test func scrollRegionAndScrollback() {
    let t = term(4, 4, "1\r\n2\r\n3\r\n4")
    t.feed("\u{1b}[2;3r")             // region rows 2–3; cursor homes
    #expect(t.cursorRow == 0)
    t.feed("\u{1b}[3;1H\nX")          // LF at region bottom scrolls only the region
    #expect([t.rowText(0), t.rowText(1), t.rowText(2), t.rowText(3)] == ["1", "3", "X", "4"])
    #expect(t.scrollbackCount == 0)   // region scrolls never feed the scrollback
    t.feed("\u{1b}[2;1H\u{1b}M")      // reverse index at region top scrolls down
    #expect([t.rowText(1), t.rowText(2)] == ["", "3"])
    t.feed("\u{1b}[r\u{1b}[4;1H\nY\nZ")
    #expect(t.scrollbackCount == 2)
    #expect(T.text(of: t.scrollbackRow(0)) == "1" && T.text(of: t.line(1)) == "")
    #expect(t.lineCount == 6)
}

@Test func insertDeleteLinesAndChars() {
    let t = term(5, 4, "aaaa\r\nbbbb\r\ncccc\r\ndddd")
    t.feed("\u{1b}[2;1H\u{1b}[L")
    #expect([t.rowText(1), t.rowText(2), t.rowText(3)] == ["", "bbbb", "cccc"])
    t.feed("\u{1b}[2M")
    #expect([t.rowText(1), t.rowText(2), t.rowText(3)] == ["cccc", "", ""])
    let u = term(6, 1, "abcdef")
    u.feed("\u{1b}[1;2H\u{1b}[2@")
    #expect(u.rowText(0) == "a  bcd")
    u.feed("\u{1b}[3P")
    #expect(u.rowText(0) == "acd")
    let v = term(6, 1, "abc\u{1b}[1;1H\u{1b}[4hXY\u{1b}[4lZ")
    #expect(v.rowText(0) == "XYZbc")
}

@Test func alternateScreen() {
    let t = term(6, 3, "main\r\nline")
    t.feed("\u{1b}[?1049h")
    #expect(t.isAlternateScreen && t.screenText == "\n\n")
    t.feed("\u{1b}[HTOP\r\n\n\n\n")        // scrolling in the alt screen never reaches the scrollback
    #expect(t.scrollbackCount == 0)
    t.feed("\u{1b}[?1049l")
    #expect(!t.isAlternateScreen && t.rowText(0) == "main" && t.rowText(1) == "line")
    #expect(t.cursorRow == 1 && t.cursorCol == 4)
    t.feed("\u{1b}[?47hX\u{1b}[?47l")
    #expect(t.rowText(0) == "main")
    t.feed("\u{1b}[?25l")
    #expect(!t.cursorVisible)
    t.feed("\u{1b}[?25h\u{1b}[?2004h\u{1b}[?1h")
    #expect(t.cursorVisible && t.bracketedPaste && t.applicationCursorKeys)
}

@Test func unicodeAndWideCharacters() {
    let t = term(6, 2)
    t.feed("é日x")
    let r = t.row(0)
    #expect(r[0].character == "é" && r[1].character == "日" && r[1].width == 2 && r[2].isWideContinuation && r[3].character == "x")
    #expect(t.rowText(0) == "é日x")
    // a wide character that doesn't fit wraps whole
    t.feed("ab日")
    #expect(t.rowText(0) == "é日xab" && t.rowText(1) == "日")
    // UTF-8 split across feeds
    let u = term(4, 1)
    let bytes = Array("✓".utf8)
    u.feed(bytes: [bytes[0]]); u.feed(bytes: Array(bytes[1...]))
    #expect(u.rowText(0) == "✓")
    // combining marks and variation selectors take no cell
    u.feed("\u{301}\u{FE0F}z")
    #expect(u.rowText(0) == "✓z")
}

@Test func lineDrawingAndTitle() {
    let t = term(6, 1, "\u{1b}(0lqk\u{1b}(Bq\u{1b}]0;my title\u{7}\u{1b}]8;;http://x\u{1b}\\")
    #expect(t.rowText(0) == "┌─┐q")
    #expect(t.title == "my title")
    t.feed("\u{1b}]2;other\u{1b}\\")
    #expect(t.title == "other")
    t.feed("\u{1b}P1$r0m\u{1b}\\Z")      // DCS ignored
    #expect(t.rowText(0) == "┌─┐qZ")
}

@Test func responsesAndReset() {
    let t = term(10, 5)
    var replies: [String] = []
    t.onResponse = { replies.append($0) }
    t.feed("\u{1b}[3;7H\u{1b}[6n\u{1b}[c")
    #expect(replies == ["\u{1b}[3;7R", "\u{1b}[?62;22c"])
    t.feed("hi\r\n\n\n\n\n\n")
    #expect(t.scrollbackCount > 0)
    let before = t.changeCount
    t.feed(terminalResetSequence + "fresh")
    #expect(t.scrollbackCount == 0 && t.rowText(0) == "fresh" && t.changeCount > before)
}

/// The phone repaints from the PTY's scrollback on every attach, refit (keyboard, rotation, a bar resizing as the view
/// scrolls) and reconnect. Queries in that history were answered when they were live: answering them again sent
/// `ESC[?62;22c` to a shell sitting at its prompt, which showed it as typed text ("62;22c").
@Test func replayedScrollbackAnswersNoQueries() {
    let t = term(20, 5)
    var replies: [String] = []
    t.onResponse = { replies.append($0) }
    // What a shell that probes the terminal at startup leaves in the PTY's scrollback.
    let history = "\u{1b}[c\u{1b}[>c\u{1b}[6n\u{1b}[5n$ ls\r\nREADME\r\n$ "
    t.replay(history)
    #expect(replies.isEmpty)
    #expect(t.rowText(0) == "$ ls" && t.rowText(1) == "README" && t.rowText(2) == "$")
    // A replay of a refit: reset, the same history again — still silent.
    t.replay(terminalResetSequence + history)
    #expect(replies.isEmpty)
    // A query split across the end of the history and live output is live (the program is waiting for it).
    t.replay("\u{1b}[")
    t.feed("c")
    #expect(replies == ["\u{1b}[?62;22c"])
    // Live output keeps answering.
    t.feed("\u{1b}[6n")
    #expect(replies.count == 2 && replies[1].hasSuffix("R"))
}

@Test func resizeTruncatesAndKeepsCursorLine() {
    let t = term(6, 4, "a\r\nb\r\nc\r\nprompt")
    t.resize(cols: 3, rows: 2)
    #expect(t.cols == 3 && t.rows == 2)
    #expect(t.rowText(0) == "c" && t.rowText(1) == "pro")
    #expect(t.scrollbackCount == 2)
    #expect(t.cursorRow == 1 && t.cursorCol == 2)
    t.resize(cols: 8, rows: 4)
    #expect(t.rowText(1) == "pro" && t.row(0).count == 8)
    let u = term(4, 4, "x")
    u.resize(cols: 4, rows: 2)
    #expect(u.rowText(0) == "x" && u.scrollbackCount == 0)     // blank rows below the cursor go first
}

/// Feeding 256 KB of colored build output (what a re-attach replays) must be fast.
@Test func feedPerformance() {
    var chunk = ""
    var i = 0
    while chunk.utf8.count < 256 * 1024 {
        chunk += "\u{1b}[32m✓\u{1b}[0m test \(i) passes \u{1b}[2m(\(i % 97) ms)\u{1b}[0m — src/module_\(i % 13)/file.ts:\(i)\r\n"
        i += 1
    }
    let t = T(cols: 120, rows: 40, scrollbackLimit: 5000)
    let start = ContinuousClock.now
    t.feed(chunk)
    let elapsed = ContinuousClock.now - start
    print("TerminalEmulator: fed \(chunk.utf8.count) bytes (\(i) lines) in \(elapsed)")
    #expect(t.scrollbackCount > 1000)
    #if DEBUG
    #expect(elapsed < .seconds(2))
    #else
    #expect(elapsed < .milliseconds(100))
    #endif
}
