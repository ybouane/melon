import Testing
@testable import MelonKit

private typealias P = TerminalSelection.Position

private func cells(_ s: String, width: Int? = nil) -> [Character?] {
    var c: [Character?] = s.map { $0 }
    if let width, c.count < width { c += Array(repeating: " ", count: width - c.count) }
    return c
}

@Test func longPressSelectsTheWordUnderTheFinger() {
    let line = cells("$ cat ~/src/app.swift | less", width: 40)
    let w = TerminalSelection.word(at: P(line: 3, col: 9), in: line)
    #expect(w.start == P(line: 3, col: 6) && w.end == P(line: 3, col: 20))   // "~/src/app.swift"
    #expect(w.text(lines: 10) { _ in line } == "~/src/app.swift")
    // On a blank or a symbol that isn't part of a word: just that cell.
    let b = TerminalSelection.word(at: P(line: 0, col: 22), in: line)
    #expect(b.start == b.end && b.start.col == 22)
    // Past the end of a short line: the last cell.
    let e = TerminalSelection.word(at: P(line: 0, col: 99), in: cells("ab"))
    #expect(e.start == P(line: 0, col: 0) && e.end == P(line: 0, col: 1))
}

@Test func wideCharactersSelectWhole() {
    // "日" takes two cells: the right half is nil.
    let line: [Character?] = ["a", "日", nil, "b", " ", "x"]
    let w = TerminalSelection.word(at: P(line: 0, col: 2), in: line)
    #expect(w.start.col == 0 && w.end.col == 3)
    #expect(w.text(lines: 1) { _ in line } == "a日b")
}

@Test func draggingTheHeadExtendsAcrossLinesEitherWay() {
    let lines = [cells("first line", width: 12), cells("second", width: 12), cells("third one", width: 12)]
    var s = TerminalSelection(anchor: P(line: 0, col: 6), head: P(line: 0, col: 9))
    s.head = P(line: 2, col: 4)
    #expect(s.text(lines: 3) { lines[$0] } == "line\nsecond\nthird")
    #expect(s.columns(onLine: 1, width: 12) == 0...11)
    #expect(s.contains(line: 1, col: 11) && !s.contains(line: 0, col: 5))
    // Dragged above the anchor: the anchor becomes the end.
    s.head = P(line: 0, col: 0)
    #expect(s.start == P(line: 0, col: 0) && s.end == P(line: 0, col: 6))
    #expect(s.text(lines: 3) { lines[$0] } == "first l")
    // Lines that scrolled out of the buffer are skipped.
    let gone = TerminalSelection(anchor: P(line: 1, col: 0), head: P(line: 9, col: 3))
    #expect(gone.text(lines: 3) { lines[$0] } == "second\nthird one")
}
