import Foundation
import Testing
@testable import MelonKit

// Block Markdown for agent messages: tables (alignment, escaped pipes, code spans, streaming), lists, fences, the rest.

@Test func aTableHasItsHeaderAlignmentsAndRows() {
    let md = """
    Here is the comparison:

    | Name | Size | Notes |
    |:-----|-----:|:-----:|
    | **parser** | 12 KB | fast |
    | `renderer` | 3 KB |
    | extra | 1 | 2 | 3 |

    After.
    """
    let b = Markdown.blocks(md)
    #expect(b.count == 3)
    #expect(b.first == .paragraph("Here is the comparison:"))
    #expect(b.last == .paragraph("After."))
    guard case .table(let t) = b[1] else { Issue.record("no table"); return }
    #expect(t.header == ["Name", "Size", "Notes"])
    #expect(t.alignments == [.leading, .trailing, .center])
    #expect(t.rows == [["**parser**", "12 KB", "fast"], ["`renderer`", "3 KB", ""], ["extra", "1", "2"]])
}

@Test func tableCellsKeepEscapedPipesAndPipesInCode() {
    #expect(Markdown.cells(#"| a \| b | `x | y` | c |"#) == ["a | b", "`x | y`", "c"])
    #expect(Markdown.cells("a | b") == ["a", "b"])
    #expect(Markdown.cells("| one<br>two | ` lone backtick |") == ["one\ntwo", "` lone backtick"])
    #expect(Markdown.cells("| ``a ` | b`` | c |") == ["``a ` | b``", "c"])
    let b = Markdown.blocks("| op | meaning |\n| --- | --- |\n| `a || b` | either \\| both |")
    guard case .table(let t) = b.first else { Issue.record("no table"); return }
    #expect(t.rows == [["`a || b`", "either | both"]])
}

@Test func aStreamingTableStaysPlainUntilItsSeparatorArrives() {
    // Header only, then a separator that's still coming: plain lines, never a broken table.
    #expect(Markdown.blocks("| a | b |") == [.paragraph("| a | b |")])
    #expect(Markdown.blocks("| a | b |\n|") == [.paragraph("| a | b |\n|")])
    #expect(Markdown.blocks("| a | b |\n|---|-") .first.map { if case .table = $0 { true } else { false } } == true)
    #expect(Markdown.blocks("| a | b | c |\n|---|---") == [.paragraph("| a | b | c |\n|---|---")])
    // Separator complete, the first row half written.
    guard case .table(let t) = Markdown.blocks("| a | b |\n|---|---|\n| 1 ").first else { Issue.record("no table"); return }
    #expect(t.rows == [["1", ""]])
    // Every prefix of a table parses without trouble.
    let full = "| a | b |\n|:-:|--:|\n| 1 | 2 |\n| 3 | 4 |\n"
    for n in 0...full.count { _ = Markdown.blocks(String(full.prefix(n))) }
}

@Test func separatorRowsNeedPipesAndDashes() {
    #expect(Markdown.separator("|---|:--:|") == [.leading, .center])
    #expect(Markdown.separator("--- | ---:") == [.leading, .trailing])
    #expect(Markdown.separator("---") == nil)
    #expect(Markdown.separator("| a | b |") == nil)
    #expect(Markdown.separator("|:-:-|") == nil)
}

@Test func listsNestAndKnowTheirMarkers() {
    let md = """
    - one
      - nested
        - deeper
    - two
    continued lazily
    1. first
    2) second
       more of second
    - [ ] todo
    - [x] done
    * star
    """
    #expect(Markdown.blocks(md) == [
        .listItem(depth: 0, marker: .bullet, text: "one"),
        .listItem(depth: 1, marker: .bullet, text: "nested"),
        .listItem(depth: 2, marker: .bullet, text: "deeper"),
        .listItem(depth: 0, marker: .bullet, text: "two\ncontinued lazily"),
        .listItem(depth: 0, marker: .ordered("1."), text: "first"),
        .listItem(depth: 0, marker: .ordered("2)"), text: "second\nmore of second"),
        .listItem(depth: 0, marker: .task(done: false), text: "todo"),
        .listItem(depth: 0, marker: .task(done: true), text: "done"),
        .listItem(depth: 0, marker: .bullet, text: "star"),
    ])
    // A blank line, then an unindented line, ends the list.
    #expect(Markdown.blocks("- a\n\nafter") == [.listItem(depth: 0, marker: .bullet, text: "a"), .paragraph("after")])
    // Ordered lists nest under bullets by indent too; "**bold**" isn't a bullet; "[link]" isn't a task.
    #expect(Markdown.blocks("- a\n   1. b") == [.listItem(depth: 0, marker: .bullet, text: "a"), .listItem(depth: 1, marker: .ordered("1."), text: "b")])
    #expect(Markdown.blocks("**bold** text") == [.paragraph("**bold** text")])
    #expect(Markdown.blocks("- [link](x)") == [.listItem(depth: 0, marker: .bullet, text: "[link](x)")])
}

@Test func codeFencesKeepTheirLanguageAndContent() {
    let md = """
    Run:

    ```ts title="x.ts"
    const a = "| not a table |";
    # not a heading
    ```
    ~~~
    plain
    ~~~
    """
    #expect(Markdown.blocks(md) == [
        .paragraph("Run:"),
        .code(language: "ts", text: "const a = \"| not a table |\";\n# not a heading", closed: true),
        .code(language: nil, text: "plain", closed: true),
    ])
    // Still streaming: the code so far. A shorter fence doesn't close a longer one.
    #expect(Markdown.blocks("````swift\nlet x = 1\n```") == [.code(language: "swift", text: "let x = 1\n```", closed: false)])
    // Indented under a list item: the indent is dropped.
    #expect(Markdown.blocks("- step\n  ```sh\n  npm test\n  ```") == [.listItem(depth: 0, marker: .bullet, text: "step"),
                                                                     .code(language: "sh", text: "npm test", closed: true)])
    // Inline triple backticks aren't a fence.
    #expect(Markdown.blocks("```inline``` code") == [.paragraph("```inline``` code")])
    #expect(SyntaxLanguage.fence("ts") == .typescript && SyntaxLanguage.fence("bash") == .shell && SyntaxLanguage.fence("TypeScript") == .typescript)
    #expect(SyntaxLanguage.fence("mermaid") == nil && SyntaxLanguage.fence(nil) == nil)
}

@Test func headingsQuotesRulesAndParagraphs() {
    let md = """
    # Title
    ### Sub ###
    #nope
    Line one
    line two

    > quoted **text**
    > - with a list
    >
    > > nested

    ---
    * * *
    after
    """
    #expect(Markdown.blocks(md) == [
        .heading(level: 1, text: "Title"),
        .heading(level: 3, text: "Sub"),
        .paragraph("#nope\nLine one\nline two"),
        .quote([.paragraph("quoted **text**"), .listItem(depth: 0, marker: .bullet, text: "with a list"), .quote([.paragraph("nested")])]),
        .rule,
        .rule,
        .paragraph("after"),
    ])
    #expect(Markdown.blocks("") == [])
    #expect(Markdown.blocks("a\r\nb\r\n") == [.paragraph("a\nb")])
}

@Test func parsingAVeryLongMessageIsCheap() {
    let chunk = "## Part\n\nSome **text** with `code`.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n  - y\n\n```js\nlet z = 1\n```\n\n"
    let big = String(repeating: chunk, count: 400)
    let start = Date()
    let b = Markdown.blocks(big)
    #expect(b.count == 400 * 6)
    #expect(Date().timeIntervalSince(start) < 1.0)
}
