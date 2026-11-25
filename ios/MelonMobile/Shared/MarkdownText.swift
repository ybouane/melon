import SwiftUI
import MelonKit

/// Block-level Markdown: headings, lists, quotes and code fences as their own views, inline styles through
/// AttributedString(markdown:). Used by the agent's messages.
///
/// Built for text that grows while it streams: each block is its own equatable view (a new line only redraws the
/// block it lands in), and parsed inline Markdown is cached by its source, so only the growing tail is parsed again.
struct MarkdownText: View, Equatable {
    let source: String
    init(_ source: String) { self.source = source }

    var body: some View {
        let _ = PerfProbe.body("Markdown")
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Self.cachedBlocks(source).enumerated()), id: \.offset) { _, b in
                MarkdownBlockView(block: b).equatable()
            }
        }
        .textSelection(.enabled)
    }

    enum Block: Hashable { case heading(Int, String), paragraph(String), bullet(String, String), quote(String), code(String) }

    // Small caches of parsed text (main actor only): what's on screen is parsed once, not on every redraw.
    @MainActor private static var blockCache: [String: [Block]] = [:]
    @MainActor private static var inlineCache: [String: AttributedString] = [:]

    @MainActor static func cachedBlocks(_ src: String) -> [Block] {
        if let b = blockCache[src] { return b }
        let b = blocks(src)
        if blockCache.count > 200 { blockCache.removeAll(keepingCapacity: true) }
        blockCache[src] = b
        return b
    }

    @MainActor static func inline(_ s: String) -> AttributedString {
        if let a = inlineCache[s] { return a }
        PerfProbe.count("MarkdownParse")
        let a = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        if inlineCache.count > 600 { inlineCache.removeAll(keepingCapacity: true) }
        inlineCache[s] = a
        return a
    }

    static func blocks(_ src: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]? = nil
        func flush() { if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] } }
        for raw in src.components(separatedBy: "\n") {
            let line = raw
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") {
                if let c = code { out.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                continue
            }
            if code != nil { code!.append(line); continue }
            if t.isEmpty { flush(); continue }
            if t.hasPrefix("#") {
                let level = t.prefix(while: { $0 == "#" }).count
                if level <= 6, t.dropFirst(level).first == " " { flush(); out.append(.heading(level, String(t.dropFirst(level + 1)))); continue }
            }
            if t.hasPrefix("- ") || t.hasPrefix("* ") || t.hasPrefix("+ ") {
                flush(); out.append(.bullet(String(t.dropFirst(2)), "•")); continue
            }
            if let dot = t.firstIndex(of: "."), t[..<dot].allSatisfy(\.isNumber), !t[..<dot].isEmpty, t[t.index(after: dot)...].hasPrefix(" ") {
                flush(); out.append(.bullet(String(t[t.index(dot, offsetBy: 2)...]), String(t[...dot]))); continue
            }
            if t.hasPrefix(">") { flush(); out.append(.quote(String(t.dropFirst()).trimmingCharacters(in: .whitespaces))); continue }
            para.append(line)
        }
        if let c = code { out.append(.code(c.joined(separator: "\n"))) }
        flush()
        return out
    }
}

/// One Markdown block; equal blocks skip their redraw.
private struct MarkdownBlockView: View, Equatable {
    let block: MarkdownText.Block

    var body: some View {
        switch block {
        case .heading(let level, let s):
            Text(MarkdownText.inline(s)).font(level == 1 ? .title2.bold() : (level == 2 ? .title3.bold() : .headline))
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let s):
            Text(MarkdownText.inline(s))
        case .bullet(let s, let marker):
            HStack(alignment: .firstTextBaseline, spacing: 6) { Text(marker).foregroundStyle(.secondary); Text(MarkdownText.inline(s)) }
        case .quote(let s):
            Text(MarkdownText.inline(s)).foregroundStyle(.secondary).padding(.leading, 10)
                .overlay(alignment: .leading) { Capsule().fill(.secondary.opacity(0.5)).frame(width: 3) }
        case .code(let s):
            ScrollView(.horizontal) {
                Text(s).font(.system(.footnote, design: .monospaced)).padding(10).fixedSize()
            }
            .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 10))
        }
    }
}
