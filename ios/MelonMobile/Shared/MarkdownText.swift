import SwiftUI
import UIKit
import MelonKit

/// Block-level Markdown (MelonKit's `Markdown.blocks`: headings, nested and task lists, quotes, code fences, tables,
/// rules) with inline styles through AttributedString(markdown:). Used by the agent's messages and plans.
///
/// Built for text that grows while it streams: each block is its own equatable view (a new line only redraws the
/// block it lands in), and parsed blocks and inline Markdown are cached by their source, so only the growing tail is
/// parsed again. Nothing here measures itself into state, so it can't start a layout loop in the timeline.
struct MarkdownText: View, Equatable {
    let source: String
    init(_ source: String) { self.source = source }

    var body: some View {
        let _ = PerfProbe.body("Markdown")
        let blocks = Self.cachedBlocks(source)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, b in
                MarkdownBlockView(block: b).equatable()
                    .padding(.top, i == 0 ? 0 : Self.gap(blocks[i - 1], b))
            }
        }
        // Selectable text swallows taps on links (iOS), even in the blocks next to them: a message with a link keeps its
        // links tappable instead (its copy button still copies it all).
        .modifier(SelectableUnlessLinked(linked: blocks.contains { Self.hasLink($0) }))
        // Replies come in their own language: in Arabic, an English one still reads left to right.
        .modifier(ContentDirection(leftToRight: L10n.isRightToLeft && !Self.startsRightToLeft(source)))
    }

    /// By the first letter, as text direction is chosen everywhere.
    static func startsRightToLeft(_ text: String) -> Bool {
        for c in text.unicodeScalars {
            if (0x0590...0x08FF).contains(c.value) || (0xFB1D...0xFDFF).contains(c.value) || (0xFE70...0xFEFF).contains(c.value) { return true }
            if c.properties.isAlphabetic { return false }
        }
        return true
    }

    /// Whether a block has a link to tap (a Markdown link, or a bare web address made into one).
    @MainActor static func hasLink(_ b: MarkdownBlock) -> Bool {
        switch b {
        case .heading(_, let s), .paragraph(let s), .listItem(_, _, let s):
            return inline(s).runs.contains { $0.link != nil }
        case .quote(let inner): return inner.contains { hasLink($0) }
        case .table: return true
        case .code, .rule: return false
        }
    }

    /// Items of one list sit close together; other blocks get a paragraph's space.
    static func gap(_ a: MarkdownBlock, _ b: MarkdownBlock) -> CGFloat {
        if case .listItem = a, case .listItem = b { return 4 }
        if case .heading = a { return 6 }
        return 10
    }

    // Small caches of parsed text (main actor only): what's on screen is parsed once, not on every redraw.
    @MainActor private static var blockCache: [String: [MarkdownBlock]] = [:]
    @MainActor private static var inlineCache: [String: AttributedString] = [:]
    @MainActor private static var codeCache: [String: AttributedString] = [:]

    @MainActor static func cachedBlocks(_ src: String) -> [MarkdownBlock] {
        if let b = blockCache[src] { return b }
        let b = Markdown.blocks(src)
        if blockCache.count > 200 { blockCache.removeAll(keepingCapacity: true) }
        blockCache[src] = b
        return b
    }

    private static let linkDetector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    @MainActor static func inline(_ s: String) -> AttributedString {
        if let a = inlineCache[s] { return a }
        PerfProbe.count("MarkdownParse")
        var a = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        for run in a.runs {
            // Inline code: a faint chip behind the monospaced text.
            if run.inlinePresentationIntent?.contains(.code) == true {
                a[run.range].backgroundColor = Color.secondary.opacity(0.14)
                // A file path in code (`src/a.ts:12`, how agents usually name files) opens the file, as on the desktop.
                if run.link == nil, let url = AgentFileLink.codeLink(String(a[run.range].characters)) {
                    a[run.range].link = url
                }
            }
        }
        linkBareURLs(&a)
        if inlineCache.count > 600 { inlineCache.removeAll(keepingCapacity: true) }
        inlineCache[s] = a
        return a
    }

    /// Bare `https://…` in the text become links too (outside code and existing links).
    private static func linkBareURLs(_ a: inout AttributedString) {
        let plain = String(a.characters)
        guard plain.contains("://") || plain.contains("www."), let det = linkDetector else { return }
        let ns = plain as NSString
        for m in det.matches(in: plain, range: NSRange(location: 0, length: ns.length)) {
            guard let url = m.url, let r = Range(m.range, in: plain),
                  let lo = AttributedString.Index(r.lowerBound, within: a), let hi = AttributedString.Index(r.upperBound, within: a) else { continue }
            let range = lo..<hi
            let busy = a[range].runs.contains { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }
            if !busy { a[range].link = url }
        }
    }

    /// A fenced block, highlighted when it names a language the Files tool knows.
    @MainActor static func code(_ text: String, language: String?) -> AttributedString {
        let key = (language ?? "") + "\u{0}" + text
        if let a = codeCache[key] { return a }
        var a = AttributedString(text)
        if let lang = SyntaxLanguage.fence(language), text.utf16.count < 60_000 {
            let ns = text as NSString
            for tok in SyntaxHighlighter(language: lang).tokens(in: text) {
                guard tok.location + tok.length <= ns.length, let r = Range(tok.range, in: text),
                      let lo = AttributedString.Index(r.lowerBound, within: a), let hi = AttributedString.Index(r.upperBound, within: a) else { continue }
                a[lo..<hi].foregroundColor = Color(uiColor: SyntaxTheme.color(tok.kind))
            }
        }
        if codeCache.count > 100 { codeCache.removeAll(keepingCapacity: true) }
        codeCache[key] = a
        return a
    }
}

/// One Markdown block; equal blocks skip their redraw.
struct MarkdownBlockView: View, Equatable {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .heading(let level, let s):
            Text(MarkdownText.inline(s))
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : level == 3 ? .headline : .subheadline.weight(.semibold))
                .padding(.top, level <= 2 ? 4 : 0)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let s):
            Text(MarkdownText.inline(s))
        case let .listItem(depth, marker, s):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                MarkdownListMarkerView(marker: marker, depth: depth)
                Text(MarkdownText.inline(s)).frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, CGFloat(depth) * 18)
        case .quote(let blocks):
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, b in
                    MarkdownBlockView(block: b).padding(.top, i == 0 ? 0 : MarkdownText.gap(blocks[i - 1], b))
                }
            }
            .foregroundStyle(.secondary)
            .padding(.leading, 12)
            .overlay(alignment: .leading) { Capsule().fill(.secondary.opacity(0.45)).frame(width: 3) }
        case let .code(language, text, _):
            MarkdownCodeBlock(language: language, text: text)
        case .table(let t):
            MarkdownTableView(table: t)
        case .rule:
            Rectangle().fill(.separator).frame(height: 1).frame(maxWidth: .infinity).padding(.vertical, 4)
        }
    }
}

/// "•", "◦", "1." or a checkbox, in a fixed-width column so items line up.
private struct MarkdownListMarkerView: View {
    let marker: MarkdownListMarker
    let depth: Int

    var body: some View {
        switch marker {
        case .bullet:
            Text(depth == 0 ? "•" : depth == 1 ? "◦" : "▪").foregroundStyle(.secondary)
                .frame(minWidth: 12, alignment: .center)
                .accessibilityHidden(true)
        case .ordered(let n):
            Text(n).monospacedDigit().foregroundStyle(.secondary)
                .frame(minWidth: 18, alignment: .trailing)
        case .task(let done):
            Image(systemName: done ? "checkmark.square.fill" : "square")
                .foregroundStyle(done ? Color.accentColor : Color.secondary)
                .imageScale(.medium)
                .accessibilityLabel(done ? L("Done") : L("To do"))
        }
    }
}

/// A fenced code block: the language and a Copy button on top, the code monospaced and scrolling sideways.
private struct MarkdownCodeBlock: View {
    let language: String?
    let text: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(SyntaxLanguage.fence(language)?.title ?? language ?? L("Code"))
                    .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button {
                    UIPasteboard.general.string = text
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Label(copied ? L("Copied") : L("Copy"), systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .labelStyle(.iconOnly)
                        .frame(width: 30, height: 26)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel(copied ? L("Copied") : L("Copy code"))
            }
            .padding(.leading, 12).padding(.trailing, 4)
            .frame(height: 30)
            Rectangle().fill(.separator).frame(height: 0.5)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(MarkdownText.code(text, language: language))
                    .font(.system(.footnote, design: .monospaced))
                    .fixedSize()
                    .padding(.horizontal, 12).padding(.vertical, 10)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
        .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 12, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.separator, lineWidth: 0.5) }
        .environment(\.layoutDirection, .leftToRight)
    }
}

/// A GFM table: a bold header row, hairlines between rows, cells that wrap past a readable width, and the whole grid
/// scrolling sideways when it's wider than the message (it never widens the timeline).
private struct MarkdownTableView: View {
    let table: MarkdownTable

    var body: some View {
        let cols = table.header.count
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(0..<cols, id: \.self) { c in
                        cell(table.header[c], column: c, header: true)
                            .gridColumnAlignment(Self.horizontal(table.alignments[c]))
                    }
                }
                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    Rectangle().fill(.separator).frame(height: 0.5).gridCellUnsizedAxes(.horizontal)
                    GridRow {
                        ForEach(0..<cols, id: \.self) { c in cell(row[c], column: c, header: false) }
                    }
                }
            }
            // At its ideal size: the cells fill their row (for the header's tint), which would otherwise soak up any
            // extra height the scroll view offers.
            .fixedSize()
            .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(.separator, lineWidth: 0.5) }
            .clipShape(.rect(cornerRadius: 10, style: .continuous))
            .padding(.vertical, 1)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }

    private func cell(_ s: String, column c: Int, header: Bool) -> some View {
        let align = table.alignments[c]
        return WrapAtWidth(limit: header ? 200 : 240) {
            Text(MarkdownText.inline(s))
                .font(.subheadline.weight(header ? .semibold : .regular))
                .multilineTextAlignment(align == .center ? .center : align == .trailing ? .trailing : .leading)
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: Alignment(horizontal: Self.horizontal(align), vertical: .top))
        .background(header ? AnyShapeStyle(.quaternary.opacity(0.6)) : AnyShapeStyle(.clear))
        .overlay(alignment: .trailing) {
            if c < table.header.count - 1 { Rectangle().fill(.separator).frame(width: 0.5) }
        }
    }

    static func horizontal(_ a: MarkdownTable.Alignment) -> HorizontalAlignment {
        switch a {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }
}

/// Its content at its natural width up to `limit`, wrapping past that. (A horizontal scroll view proposes no width, so
/// a plain `frame(maxWidth:)` would leave long text on one line.) Pure layout: no state, no feedback.
private struct WrapAtWidth: Layout {
    var limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let s = subviews.first else { return .zero }
        let ideal = s.sizeThatFits(.unspecified)
        if ideal.width <= limit { return ideal }
        let h = s.sizeThatFits(ProposedViewSize(width: limit, height: nil)).height
        return CGSize(width: limit, height: h)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}


private struct SelectableUnlessLinked: ViewModifier {
    let linked: Bool
    func body(content: Content) -> some View {
        if linked { content } else { content.textSelection(.enabled) }
    }
}

struct ContentDirection: ViewModifier {
    let leftToRight: Bool

    init(leftToRight: Bool) { self.leftToRight = leftToRight }
    /// For text written by someone, such as a message: the direction of its own language.
    @MainActor init(of text: String) { leftToRight = L10n.isRightToLeft && !MarkdownText.startsRightToLeft(text) }

    func body(content: Content) -> some View {
        if leftToRight { content.environment(\.layoutDirection, .leftToRight) } else { content }
    }
}
