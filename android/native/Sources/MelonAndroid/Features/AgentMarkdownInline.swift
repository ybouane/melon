import Foundation
import MelonKit

/// A run of text with one set of inline styles, as Kotlin draws it.
struct MdRun: Encodable, Equatable {
    var t: String
    var b: Bool?
    var i: Bool?
    var c: Bool?
    var s: Bool?
    /// Where a tap goes: a web address, or `melon-file:…` for a file path.
    var l: String?
}

/// The inline styles of a Markdown block: what `AttributedString(markdown:, inlineOnlyPreservingWhitespace)` gives the
/// iPhone, which swift-corelibs Foundation doesn't have. CommonMark's inline rules: escapes, code spans, emphasis,
/// strong, strikethrough, links, images (their text), autolinks and the common entities. Line breaks are kept.
nonisolated enum InlineMarkdown {
    private struct Style: Equatable {
        var bold = false
        var italic = false
        var code = false
        var strike = false
        var link: String?
    }

    private struct Node {
        enum Kind { case text, delimiter, bracket }
        var kind: Kind
        var text: String
        var style = Style()
        // Delimiter runs.
        var char: Character = " "
        var count = 0
        var original = 0
        var canOpen = false
        var canClose = false
        // Brackets.
        var image = false
        var active = true
    }

    static func runs(_ source: String) -> [MdRun] {
        var nodes: [Node] = []
        let c = Array(source)
        var i = 0
        var buffer = ""
        func flush() {
            if !buffer.isEmpty { nodes.append(Node(kind: .text, text: buffer)); buffer = "" }
        }

        while i < c.count {
            let ch = c[i]
            switch ch {
            case "\\":
                if i + 1 < c.count, c[i + 1].isASCII, c[i + 1].isPunctuation || c[i + 1].isSymbol {
                    buffer.append(c[i + 1]); i += 2
                } else {
                    buffer.append(ch); i += 1
                }
            case "`":
                var n = 0
                while i + n < c.count, c[i + n] == "`" { n += 1 }
                if let end = closingTicks(c, from: i + n, count: n) {
                    var body = String(c[(i + n)..<end]).replacingOccurrences(of: "\n", with: " ")
                    if body.count >= 2, body.hasPrefix(" "), body.hasSuffix(" "), body.contains(where: { $0 != " " }) {
                        body = String(body.dropFirst().dropLast())
                    }
                    flush()
                    nodes.append(Node(kind: .text, text: body, style: Style(code: true)))
                    i = end + n
                } else {
                    buffer += String(repeating: "`", count: n); i += n
                }
            case "*", "_", "~":
                var n = 0
                while i + n < c.count, c[i + n] == ch { n += 1 }
                let before: Character = i > 0 ? c[i - 1] : " "
                let after: Character = i + n < c.count ? c[i + n] : " "
                let left = !after.isWhitespace && (!isPunctuation(after) || before.isWhitespace || isPunctuation(before))
                let right = !before.isWhitespace && (!isPunctuation(before) || after.isWhitespace || isPunctuation(after))
                flush()
                var node = Node(kind: .delimiter, text: "")
                node.char = ch
                node.count = n
                node.original = n
                node.canOpen = ch == "_" ? left && (!right || isPunctuation(before)) : left
                node.canClose = ch == "_" ? right && (!left || isPunctuation(after)) : right
                if ch == "~" && n > 2 { node.canOpen = false; node.canClose = false }
                nodes.append(node)
                i += n
            case "!" where i + 1 < c.count && c[i + 1] == "[":
                flush()
                var node = Node(kind: .bracket, text: "![")
                node.image = true
                nodes.append(node)
                i += 2
            case "[":
                flush()
                nodes.append(Node(kind: .bracket, text: "["))
                i += 1
            case "]":
                flush()
                if let open = nodes.lastIndex(where: { $0.kind == .bracket }) {
                    if nodes[open].active, let (url, end) = destination(c, from: i + 1) {
                        let image = nodes[open].image
                        var inner = Array(nodes[(open + 1)...])
                        emphasize(&inner)
                        if !image { for k in inner.indices { inner[k].style.link = url } }
                        nodes.removeSubrange(open...)
                        nodes += inner
                        // A link can't contain another.
                        if !image { for k in nodes.indices where nodes[k].kind == .bracket && !nodes[k].image { nodes[k].active = false } }
                        i = end
                    } else {
                        nodes[open] = Node(kind: .text, text: nodes[open].text)
                        buffer.append("]")
                        i += 1
                    }
                } else {
                    buffer.append("]"); i += 1
                }
            case "<":
                if let close = c[i...].firstIndex(of: ">"), close - i < 2000 {
                    let inner = String(c[(i + 1)..<close])
                    if inner.wholeMatch(of: /[A-Za-z][A-Za-z0-9+.\-]{1,31}:[^\s<>]*/) != nil {
                        flush()
                        nodes.append(Node(kind: .text, text: inner, style: Style(link: inner)))
                        i = close + 1
                        continue
                    }
                }
                buffer.append(ch); i += 1
            case "&":
                if let (decoded, end) = entity(c, from: i) {
                    buffer += decoded; i = end
                } else {
                    buffer.append(ch); i += 1
                }
            default:
                buffer.append(ch); i += 1
            }
        }
        flush()
        emphasize(&nodes)

        var out: [MdRun] = []
        for n in nodes {
            let text = n.kind == .delimiter ? String(repeating: n.char, count: n.count) : n.text
            guard !text.isEmpty else { continue }
            var style = n.style
            // A file path in code (`src/a.ts:12`, how agents usually name files) opens the file, as on the desktop.
            if style.code, style.link == nil, let url = AgentFileLink.codeLink(text) { style.link = url.absoluteString }
            append(&out, text, style)
        }
        return linkBareURLs(out)
    }

    /// Whether any run has somewhere to go.
    static func hasLink(_ runs: [MdRun]) -> Bool { runs.contains { $0.l != nil } }

    private static func append(_ out: inout [MdRun], _ text: String, _ s: Style) {
        let run = MdRun(t: text, b: s.bold ? true : nil, i: s.italic ? true : nil, c: s.code ? true : nil, s: s.strike ? true : nil, l: s.link)
        if var last = out.last, last.b == run.b, last.i == run.i, last.c == run.c, last.s == run.s, last.l == run.l, run.c == nil {
            last.t += run.t
            out[out.count - 1] = last
        } else {
            out.append(run)
        }
    }

    private static func isPunctuation(_ c: Character) -> Bool { c.isPunctuation || c.isSymbol }

    private static func closingTicks(_ c: [Character], from: Int, count: Int) -> Int? {
        var i = from
        while i < c.count {
            if c[i] != "`" { i += 1; continue }
            var n = 0
            while i + n < c.count, c[i + n] == "`" { n += 1 }
            if n == count { return i }
            i += n
        }
        return nil
    }

    /// `(url "title")` right after a `]`: the url and where it ends.
    private static func destination(_ c: [Character], from: Int) -> (String, Int)? {
        guard from < c.count, c[from] == "(" else { return nil }
        var i = from + 1
        func skipSpace() { while i < c.count, c[i] == " " || c[i] == "\n" { i += 1 } }
        skipSpace()
        var url = ""
        if i < c.count, c[i] == "<" {
            i += 1
            while i < c.count, c[i] != ">", c[i] != "\n" { url.append(c[i]); i += 1 }
            guard i < c.count, c[i] == ">" else { return nil }
            i += 1
        } else {
            var depth = 0
            while i < c.count {
                let ch = c[i]
                if ch == " " || ch == "\n" { break }
                if ch == "\\", i + 1 < c.count { url.append(c[i + 1]); i += 2; continue }
                if ch == "(" { depth += 1 }
                if ch == ")" { if depth == 0 { break }; depth -= 1 }
                url.append(ch)
                i += 1
            }
        }
        skipSpace()
        if i < c.count, c[i] == "\"" || c[i] == "'" {
            let quote = c[i]
            i += 1
            while i < c.count, c[i] != quote { i += 1 }
            guard i < c.count else { return nil }
            i += 1
            skipSpace()
        }
        guard i < c.count, c[i] == ")" else { return nil }
        return (url, i + 1)
    }

    private static func entity(_ c: [Character], from: Int) -> (String, Int)? {
        guard let semi = c[from..<min(c.count, from + 12)].firstIndex(of: ";") else { return nil }
        let name = String(c[(from + 1)..<semi])
        let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{A0}", "mdash": "—", "ndash": "–", "hellip": "…",
                     "rarr": "→", "larr": "←", "times": "×", "copy": "©"]
        if let v = named[name] { return (v, semi + 1) }
        if name.hasPrefix("#") {
            let digits = name.dropFirst()
            let value = digits.first == "x" || digits.first == "X" ? UInt32(digits.dropFirst(), radix: 16) : UInt32(digits)
            if let value, let scalar = Unicode.Scalar(value) { return (String(Character(scalar)), semi + 1) }
        }
        return nil
    }

    /// CommonMark's "process emphasis" over the delimiter runs.
    private static func emphasize(_ nodes: inout [Node]) {
        var closer = 0
        while closer < nodes.count {
            guard nodes[closer].kind == .delimiter, nodes[closer].canClose, nodes[closer].count > 0 else { closer += 1; continue }
            let ch = nodes[closer].char
            var opener = closer - 1
            var found = false
            while opener >= 0 {
                let o = nodes[opener]
                if o.kind == .delimiter, o.char == ch, o.canOpen, o.count > 0 {
                    let both = o.canClose || nodes[closer].canOpen
                    if ch == "~" {
                        if o.original == nodes[closer].original { found = true; break }
                    } else if !(both && (o.original + nodes[closer].original) % 3 == 0 && !(o.original % 3 == 0 && nodes[closer].original % 3 == 0)) {
                        found = true
                        break
                    }
                }
                opener -= 1
            }
            guard found else { closer += 1; continue }
            let use = ch == "~" ? nodes[closer].count : min(2, nodes[opener].count, nodes[closer].count)
            for k in (opener + 1)..<closer {
                if ch == "~" { nodes[k].style.strike = true }
                else if use == 2 { nodes[k].style.bold = true }
                else { nodes[k].style.italic = true }
                // Delimiters between them can't pair across this one.
                if nodes[k].kind == .delimiter { nodes[k].canOpen = false; nodes[k].canClose = false }
            }
            nodes[opener].count -= use
            nodes[closer].count -= use
            if nodes[closer].count == 0 { closer += 1 }
        }
    }

    /// Bare `https://…` and `www.…` in the text become links too (outside code and existing links).
    private static func linkBareURLs(_ runs: [MdRun]) -> [MdRun] {
        var out: [MdRun] = []
        for run in runs {
            guard run.l == nil, run.c == nil, run.t.contains("://") || run.t.contains("www.") else { out.append(run); continue }
            var rest = Substring(run.t)
            while let m = rest.firstMatch(of: /(?:https?:\/\/|www\.)[^\s<>"'`]+/) {
                var end = m.range.upperBound
                // Sentence punctuation and an unmatched ")" after the address aren't part of it.
                while end > m.range.lowerBound {
                    let prev = rest.index(before: end)
                    let ch = rest[prev]
                    let body = rest[m.range.lowerBound..<end]
                    if ".,;:!?]}*_~".contains(ch) || (ch == ")" && body.filter({ $0 == "(" }).count < body.filter({ $0 == ")" }).count) {
                        end = prev
                    } else {
                        break
                    }
                }
                if end <= m.range.lowerBound { break }
                let address = String(rest[m.range.lowerBound..<end])
                if m.range.lowerBound > rest.startIndex {
                    var before = run; before.t = String(rest[rest.startIndex..<m.range.lowerBound]); out.append(before)
                }
                var link = run
                link.t = address
                link.l = address.hasPrefix("www.") ? "http://" + address : address
                out.append(link)
                rest = rest[end...]
            }
            if !rest.isEmpty { var tail = run; tail.t = String(rest); out.append(tail) }
        }
        return out
    }
}
