import Foundation

/// A Markdown file as a plain HTML page, for printing it on a phone or tablet. Raw HTML in the file is shown as text.
public enum MarkdownHTML {
    public static func page(_ source: String) -> String {
        """
        <style>body{font:12pt -apple-system,Roboto,sans-serif;line-height:1.5;color:#000;margin:0}h1,h2,h3,h4{line-height:1.25}\
        pre{background:#f4f4f4;padding:8px;border-radius:6px;white-space:pre-wrap;word-break:break-word}\
        code{font-family:ui-monospace,monospace;font-size:.92em}blockquote{margin:0 0 0 2px;padding-left:12px;border-left:3px solid #ccc}\
        table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:4px 8px;text-align:left}img{max-width:100%}\
        .item{margin:2px 0}hr{border:0;border-top:1px solid #ccc}</style>
        """ + render(Markdown.blocks(source))
    }

    private static func render(_ blocks: [MarkdownBlock]) -> String {
        blocks.map { block in
            switch block {
            case .heading(let level, let text): "<h\(level)>\(inline(text))</h\(level)>"
            case .paragraph(let text): "<p>\(inline(text).replacingOccurrences(of: "\n", with: "<br>"))</p>"
            case .listItem(let depth, let marker, let text):
                "<div class=\"item\" style=\"margin-left:\(depth * 20)px\">\(mark(marker)) \(inline(text).replacingOccurrences(of: "\n", with: "<br>"))</div>"
            case .quote(let inner): "<blockquote>\(render(inner))</blockquote>"
            case .code(_, let text, _): "<pre><code>\(escape(text))</code></pre>"
            case .table(let t):
                "<table><tr>" + t.header.map { "<th>\(inline($0))</th>" }.joined() + "</tr>"
                    + t.rows.map { "<tr>" + $0.map { "<td>\(inline($0))</td>" }.joined() + "</tr>" }.joined() + "</table>"
            case .rule: "<hr>"
            }
        }.joined(separator: "\n")
    }

    private static func mark(_ marker: MarkdownListMarker) -> String {
        switch marker {
        case .bullet: "&#8226;"
        case .ordered(let n): escape(n)
        case .task(let done): done ? "&#9745;" : "&#9744;"
        }
    }

    static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }

    /// Code spans, pictures, links, bold, italic and strikethrough.
    static func inline(_ text: String) -> String {
        // Code spans are taken out first: nothing inside them is formatting.
        let parts = text.components(separatedBy: "`")
        let closed = parts.count % 2 == 1
        return parts.enumerated().map { i, part in
            if i % 2 == 1, closed || i < parts.count - 1 { return "<code>\(escape(part))</code>" }
            var out = escape(i % 2 == 1 ? "`" + part : part)
            for (pattern, with) in [
                (#"!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)"#, "<img alt=\"$1\" src=\"$2\">"),
                (#"\[([^\]]+)\]\(\s*((?:https?:|mailto:|#|[^):\s]+(?=[)\s]))[^)\s]*)[^)]*\)"#, "<a href=\"$2\">$1</a>"),
                (#"\*\*(\S(?:.*?\S)?)\*\*"#, "<strong>$1</strong>"),
                (#"(?<![\w_])__(\S(?:.*?\S)?)__(?![\w_])"#, "<strong>$1</strong>"),
                (#"(?<![\w*])\*(\S(?:[^*]*?\S)?)\*(?![\w*])"#, "<em>$1</em>"),
                (#"(?<![\w_])_(\S(?:[^_]*?\S)?)_(?![\w_])"#, "<em>$1</em>"),
                (#"~~(\S(?:.*?\S)?)~~"#, "<del>$1</del>"),
            ] {
                out = out.replacingOccurrences(of: pattern, with: with, options: .regularExpression)
            }
            return out
        }.joined()
    }
}
