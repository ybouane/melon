import Foundation

/// Block-level Markdown as agents write it (CommonMark + the GitHub extensions they use): headings, paragraphs, nested
/// bullet / numbered / task lists, quotes, fenced code, tables and rules. Inline styles (bold, code, links…) stay in the
/// block's text for the view to parse.
///
/// Built for text that streams in token by token: a half-written construct falls back to what it already is (a table
/// header without its separator row is a plain line, an unclosed fence is code so far), and nothing here throws.
public enum MarkdownBlock: Hashable, Sendable {
    case heading(level: Int, text: String)
    /// Lines joined with "\n" (soft breaks kept: agents mean their line breaks).
    case paragraph(String)
    /// One list item; `depth` 0 is the outermost list. Continuation lines are in `text` after a "\n".
    case listItem(depth: Int, marker: MarkdownListMarker, text: String)
    indirect case quote([MarkdownBlock])
    /// `closed` is false while the closing fence hasn't arrived yet.
    case code(language: String?, text: String, closed: Bool)
    case table(MarkdownTable)
    case rule
}

public enum MarkdownListMarker: Hashable, Sendable {
    case bullet
    /// "1." / "2)" as written.
    case ordered(String)
    case task(done: Bool)
}

/// A GFM table: every row has exactly `header.count` cells (missing cells are empty, extra ones dropped).
public struct MarkdownTable: Hashable, Sendable {
    public enum Alignment: Hashable, Sendable { case leading, center, trailing }
    public var header: [String]
    public var alignments: [Alignment]
    public var rows: [[String]]
    public init(header: [String], alignments: [Alignment], rows: [[String]]) {
        self.header = header; self.alignments = alignments; self.rows = rows
    }
}

public enum Markdown {
    /// The blocks of `source`. Linear in its length; cache by source on the caller's side.
    public static func blocks(_ source: String) -> [MarkdownBlock] {
        // "\r\n" is one Character in Swift: normalize before splitting.
        let text = source.utf8.contains(13) ? source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n") : source
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if lines.last == "" { lines.removeLast() }
        return parse(lines[...], depth: 0)
    }

    private static func parse(_ lines: ArraySlice<String>, depth: Int) -> [MarkdownBlock] {
        var out: [MarkdownBlock] = []
        var para: [String] = []
        /// Indents of the open lists, outermost first.
        var listIndents: [Int] = []
        /// A blank line since the last list item (an unindented line after it ends the list).
        var blankSinceItem = false
        var i = lines.startIndex

        func flush() {
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] }
        }
        func endList() { listIndents = []; blankSinceItem = false }

        while i < lines.endIndex {
            let line = lines[i]
            let t = line.trimmingCharacters(in: .whitespaces)

            // Fenced code (inside a list item too: the fence may be indented).
            if let fence = openingFence(line) {
                flush()
                var body: [String] = []
                var closed = false
                i += 1
                while i < lines.endIndex {
                    let l = lines[i]
                    if isClosingFence(l, char: fence.char, count: fence.count) { closed = true; i += 1; break }
                    body.append(dropIndent(l, upTo: fence.indent))
                    i += 1
                }
                out.append(.code(language: fence.language, text: body.joined(separator: "\n"), closed: closed))
                if listIndents.isEmpty == false && fence.indent == 0 { endList() }
                continue
            }

            if t.isEmpty {
                flush()
                if !listIndents.isEmpty { blankSinceItem = true }
                i += 1
                continue
            }

            // A table: a header row with pipes and, right under it, a separator row with as many columns.
            if t.contains("|"), i + 1 < lines.endIndex, let aligns = separator(lines[i + 1]) {
                let header = cells(t)
                if header.count == aligns.count {
                    flush(); endList()
                    var rows: [[String]] = []
                    i += 2
                    while i < lines.endIndex {
                        let r = lines[i].trimmingCharacters(in: .whitespaces)
                        guard !r.isEmpty, r.contains("|"), openingFence(lines[i]) == nil else { break }
                        var c = cells(r)
                        if c.count < header.count { c += Array(repeating: "", count: header.count - c.count) }
                        rows.append(Array(c.prefix(header.count)))
                        i += 1
                    }
                    out.append(.table(MarkdownTable(header: header, alignments: aligns, rows: rows)))
                    continue
                }
            }

            if let (level, text) = heading(t) {
                flush(); endList()
                out.append(.heading(level: level, text: text))
                i += 1
                continue
            }

            if isRule(t) {
                flush(); endList()
                out.append(.rule)
                i += 1
                continue
            }

            if t.hasPrefix(">") {
                flush(); endList()
                var inner: [String] = []
                while i < lines.endIndex {
                    let q = lines[i].trimmingCharacters(in: .whitespaces)
                    guard q.hasPrefix(">") else { break }
                    var rest = q.dropFirst()
                    if rest.first == " " { rest = rest.dropFirst() }
                    inner.append(String(rest))
                    i += 1
                }
                out.append(.quote(depth < 8 ? parse(inner[...], depth: depth + 1) : [.paragraph(inner.joined(separator: "\n"))]))
                continue
            }

            if let item = listItem(line) {
                flush()
                while let top = listIndents.last, item.indent < top { listIndents.removeLast() }
                if let top = listIndents.last {
                    if item.indent >= top + 2 { listIndents.append(item.indent) }
                } else {
                    listIndents.append(item.indent)
                }
                out.append(.listItem(depth: min(listIndents.count - 1, 5), marker: item.marker, text: item.text))
                blankSinceItem = false
                i += 1
                continue
            }

            // A line under a list item: indented, or straight after it (a lazy continuation), belongs to the item.
            if !listIndents.isEmpty, para.isEmpty, case let .listItem(d, m, text)? = out.last,
               indentWidth(line) > 0 || !blankSinceItem {
                out[out.count - 1] = .listItem(depth: d, marker: m, text: text.isEmpty ? t : text + "\n" + t)
                i += 1
                continue
            }

            endList()
            para.append(line)
            i += 1
        }
        flush()
        return out
    }

    // MARK: Lines

    private static func indentWidth(_ line: String) -> Int {
        var n = 0
        for c in line {
            if c == " " { n += 1 } else if c == "\t" { n += 4 } else { break }
        }
        return n
    }

    private static func dropIndent(_ line: String, upTo n: Int) -> String {
        guard n > 0 else { return line }
        var dropped = 0
        var idx = line.startIndex
        while idx < line.endIndex, dropped < n, line[idx] == " " { dropped += 1; idx = line.index(after: idx) }
        return String(line[idx...])
    }

    private static func openingFence(_ line: String) -> (char: Character, count: Int, indent: Int, language: String?)? {
        let indent = indentWidth(line)
        let t = line.trimmingCharacters(in: .whitespaces)
        guard let c = t.first, c == "`" || c == "~" else { return nil }
        let count = t.prefix(while: { $0 == c }).count
        guard count >= 3 else { return nil }
        let info = t.dropFirst(count).trimmingCharacters(in: .whitespaces)
        if c == "`", info.contains("`") { return nil }   // inline code, not a fence
        let lang = info.split(whereSeparator: { $0 == " " || $0 == "{" || $0 == "," }).first.map(String.init)
        return (c, count, indent, lang?.isEmpty == false ? lang : nil)
    }

    private static func isClosingFence(_ line: String, char: Character, count: Int) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.count >= count && t.allSatisfy { $0 == char }
    }

    private static func heading(_ t: String) -> (Int, String)? {
        guard t.first == "#" else { return nil }
        let level = t.prefix(while: { $0 == "#" }).count
        guard level <= 6 else { return nil }
        let rest = t.dropFirst(level)
        guard rest.first == " " else { return nil }
        var text = rest.trimmingCharacters(in: .whitespaces)
        // Closing hashes ("## Title ##").
        if let r = text.range(of: #"\s+#+$"#, options: .regularExpression) { text.removeSubrange(r) }
        return (level, text)
    }

    private static func isRule(_ t: String) -> Bool {
        guard let c = t.first, c == "-" || c == "*" || c == "_" else { return false }
        var n = 0
        for x in t {
            if x == c { n += 1 } else if x != " " { return false }
        }
        return n >= 3
    }

    private static func listItem(_ line: String) -> (indent: Int, marker: MarkdownListMarker, text: String)? {
        let indent = indentWidth(line)
        let t = Substring(line.trimmingCharacters(in: .whitespaces))
        var marker: MarkdownListMarker
        var rest: Substring
        if let c = t.first, c == "-" || c == "*" || c == "+" {
            let after = t.dropFirst()
            guard after.first == " " else { return nil }
            marker = .bullet
            rest = after.dropFirst()
            // Task list: "- [ ] …" / "- [x] …".
            if rest.count >= 3, rest.first == "[", rest.dropFirst(2).first == "]",
               let box = rest.dropFirst().first, box == " " || box == "x" || box == "X",
               rest.count == 3 || rest.dropFirst(3).first == " " {
                marker = .task(done: box != " ")
                rest = rest.dropFirst(3)
                if rest.first == " " { rest = rest.dropFirst() }
            }
        } else {
            let digits = t.prefix(while: \.isNumber)
            guard !digits.isEmpty, digits.count <= 9 else { return nil }
            let after = t.dropFirst(digits.count)
            guard let d = after.first, d == "." || d == ")", after.dropFirst().first == " " else { return nil }
            marker = .ordered(String(t.prefix(digits.count + 1)))
            rest = after.dropFirst(2)
        }
        return (indent, marker, rest.trimmingCharacters(in: .whitespaces))
    }

    // MARK: Tables

    /// The column alignments of a separator row (`| :--- | ---: |`), nil when the line isn't one.
    static func separator(_ line: String) -> [MarkdownTable.Alignment]? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("|") || t.contains("-"), t.contains("-") else { return nil }
        guard t.allSatisfy({ $0 == "|" || $0 == "-" || $0 == ":" || $0 == " " || $0 == "\t" }) else { return nil }
        // Without a pipe it's a rule or a setext underline, not a table.
        guard t.contains("|") else { return nil }
        let parts = cells(t)
        guard !parts.isEmpty else { return nil }
        var out: [MarkdownTable.Alignment] = []
        for p in parts {
            guard p.contains("-"), !p.dropFirst().dropLast().contains(":") else { return nil }
            let l = p.hasPrefix(":"), r = p.hasSuffix(":")
            out.append(l && r ? .center : r ? .trailing : .leading)
        }
        return out
    }

    /// A row's cells: split on pipes that aren't escaped (`\|`) or inside a code span; the outer pipes are optional.
    static func cells(_ line: String) -> [String] {
        var t = Substring(line.trimmingCharacters(in: .whitespaces))
        if t.first == "|" { t = t.dropFirst() }
        if t.last == "|", !t.dropLast().hasSuffix("\\") { t = t.dropLast() }
        var out: [String] = []
        var cur = ""
        var codeRun = 0   // the backtick run that opened the current code span (0: not in one)
        var idx = t.startIndex
        while idx < t.endIndex {
            let c = t[idx]
            if c == "\\", t.index(after: idx) < t.endIndex, t[t.index(after: idx)] == "|" {
                cur.append("|")
                idx = t.index(idx, offsetBy: 2)
                continue
            }
            if c == "`" {
                var run = 0
                var j = idx
                while j < t.endIndex, t[j] == "`" { run += 1; j = t.index(after: j) }
                if codeRun == 0 {
                    // Only a span that closes on this line counts (a lone backtick is literal).
                    if t[j...].range(of: String(repeating: "`", count: run)) != nil { codeRun = run }
                } else if run == codeRun {
                    codeRun = 0
                }
                cur += String(repeating: "`", count: run)
                idx = j
                continue
            }
            if c == "|", codeRun == 0 {
                out.append(cleanCell(cur))
                cur = ""
            } else {
                cur.append(c)
            }
            idx = t.index(after: idx)
        }
        out.append(cleanCell(cur))
        return out
    }

    private static func cleanCell(_ s: String) -> String {
        var c = s.trimmingCharacters(in: .whitespaces)
        // Agents break lines inside a cell with <br>.
        if c.contains("<br") { c = c.replacingOccurrences(of: #"<br\s*/?>"#, with: "\n", options: [.regularExpression, .caseInsensitive]) }
        return c
    }
}

extension SyntaxLanguage {
    /// The language a code fence names ("ts", "typescript", "bash", "objective-c"), nil when unknown.
    public static func fence(_ name: String?) -> SyntaxLanguage? {
        guard let raw = name?.lowercased(), !raw.isEmpty else { return nil }
        if let l = SyntaxLanguage(rawValue: raw), l != .plain { return l }
        let aliases: [String: SyntaxLanguage] = [
            "console": .shell, "shell-session": .shell, "sh-session": .shell, "terminal": .shell, "bash": .shell, "zsh": .shell,
            "objective-c": .objc, "objectivec": .objc, "c++": .cpp, "golang": .go, "js": .javascript, "node": .javascript,
            "ts": .typescript, "tsx": .typescript, "jsx": .javascript, "py": .python, "python3": .python, "rb": .ruby,
            "yml": .yaml, "dockerfile": .dockerfile, "docker": .dockerfile, "postgres": .sql, "postgresql": .sql, "mysql": .sql,
            "jsonc": .json, "json5": .json, "md": .markdown, "kt": .kotlin, "rs": .rust, "html5": .html, "svg": .xml, "plist": .xml,
        ]
        if let l = aliases[raw] { return l }
        if let l = byExtension[raw], l != .plain { return l }
        return nil
    }
}
