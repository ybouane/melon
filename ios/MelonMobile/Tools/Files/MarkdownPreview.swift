import SwiftUI
import UIKit
import MelonKit

/// A Markdown file rendered as a document (the Files tool's default for .md, as the desktop editor's preview): the agent
/// replies' blocks (lists, task lists, quotes, code, tables, rules) with a document's headings, paragraphs that reflow
/// (a file's line breaks inside a paragraph are wrapping, not breaks), and pictures on their own line shown: a path
/// relative to the file (`docs/shot.png`), read from the Space's computer, or a web address. Pictures the phone can't
/// decode (SVG) show their alt text.
struct MarkdownPreview: View {
    let source: String
    let ctx: ToolContext
    /// The Markdown file's path, for pictures given relative to it.
    let path: String

    var body: some View {
        let blocks = Self.document(Markdown.blocks(source))
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if blocks.isEmpty {
                    Text("This file is empty.").foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 40)
                }
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, b in
                    block(b)
                        .padding(.top, i == 0 ? 0 : Self.gap(blocks[i - 1], b))
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 40)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .textSelection(.enabled)
        .accessibilityIdentifier("markdown-preview")
    }

    @ViewBuilder private func block(_ b: MarkdownBlock) -> some View {
        switch b {
        case .heading(let level, let s):
            VStack(alignment: .leading, spacing: 6) {
                Text(MarkdownText.inline(s))
                    .font(Self.headingFont(level))
                    .accessibilityAddTraits(.isHeader)
                // GitHub's rule under the two top levels.
                if level <= 2 { Rectangle().fill(.separator).frame(height: 1) }
            }
        case .paragraph(let s):
            if let images = Self.images(s) {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(images.enumerated()), id: \.offset) { _, img in
                        MarkdownImageView(ref: img, ctx: ctx, baseDir: (path as NSString).deletingLastPathComponent)
                    }
                }
            } else {
                MarkdownBlockView(block: b)
            }
        default:
            MarkdownBlockView(block: b)
        }
    }

    static func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .largeTitle.bold()
        case 2: .title2.bold()
        case 3: .title3.weight(.semibold)
        case 4: .headline
        default: .subheadline.weight(.semibold)
        }
    }

    static func gap(_ a: MarkdownBlock, _ b: MarkdownBlock) -> CGFloat {
        if case .heading = b { return 22 }
        if case .heading = a { return 10 }
        if case .listItem = a, case .listItem = b { return 6 }
        return 14
    }

    // MARK: Document text

    /// A file's blocks as a document: line breaks inside paragraphs and list items join with a space, except a hard
    /// break (two trailing spaces or a backslash), as Markdown renders them.
    static func document(_ blocks: [MarkdownBlock]) -> [MarkdownBlock] {
        blocks.map { b in
            switch b {
            case .paragraph(let s): .paragraph(reflow(s))
            case let .listItem(depth, marker, s): .listItem(depth: depth, marker: marker, text: reflow(s))
            case .quote(let inner): .quote(document(inner))
            default: b
            }
        }
    }

    static func reflow(_ s: String) -> String {
        let lines = s.components(separatedBy: "\n")
        guard lines.count > 1 else { return s }
        var out = ""
        for (i, line) in lines.enumerated() {
            if i == lines.count - 1 { out += line; break }
            if line.hasSuffix("  ") {
                out += line.trimmingCharacters(in: .whitespaces) + "\n"
            } else if line.hasSuffix("\\") {
                out += String(line.dropLast()) + "\n"
            } else {
                out += line + " "
            }
        }
        return out
    }

    // MARK: Pictures

    struct ImageRef: Equatable {
        var alt: String
        var src: String
    }

    private static let imageRE = try! NSRegularExpression(pattern: #"!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)"#)

    /// The pictures of a paragraph made of nothing but pictures (and the links around them, as READMEs wrap badges and
    /// screenshots); nil for a paragraph with text, which stays text.
    static func images(_ s: String) -> [ImageRef]? {
        let ns = s as NSString
        let matches = imageRE.matches(in: s, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return nil }
        var rest = s
        for m in matches.reversed() { rest = (rest as NSString).replacingCharacters(in: m.range, with: "") }
        // What's left may only be the links around the pictures: `[](…)`, whitespace, line breaks.
        let leftover = rest.replacingOccurrences(of: #"\[\s*\]\([^)]*\)"#, with: "", options: .regularExpression)
        guard leftover.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return matches.map { ImageRef(alt: ns.substring(with: $0.range(at: 1)), src: ns.substring(with: $0.range(at: 2))) }
    }
}

/// One picture of a Markdown file, at most its own width; a broken or missing one says so in its alt text.
private struct MarkdownImageView: View {
    let ref: MarkdownPreview.ImageRef
    let ctx: ToolContext
    let baseDir: String

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: min(image.size.width, .infinity), alignment: .leading)
                    .clipShape(.rect(cornerRadius: 6))
                    .accessibilityLabel(ref.alt.isEmpty ? "Picture" : ref.alt)
            } else if failed {
                Label(ref.alt.isEmpty ? (ref.src as NSString).lastPathComponent : ref.alt, systemImage: "photo")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                RoundedRectangle(cornerRadius: 6).fill(.quaternary).frame(height: 120)
                    .overlay { ProgressView() }
            }
        }
        .task(id: ref.src) { await load() }
    }

    private func load() async {
        if let cached = MarkdownImageCache.shared.object(forKey: key as NSString) { image = cached; return }
        do {
            let data: Data
            if let url = URL(string: ref.src), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                data = try await URLSession.shared.data(from: url).0
            } else {
                data = try await remoteData()
            }
            guard let img = UIImage(data: data) else { failed = true; return }
            MarkdownImageCache.shared.setObject(img, forKey: key as NSString)
            image = img
        } catch {
            failed = true
        }
    }

    private var key: String { "\(ctx.spaceId)|\(resolvedPath ?? ref.src)" }

    /// A picture next to the file: its path on the Space's computer.
    private var resolvedPath: String? {
        var src = ref.src.removingPercentEncoding ?? ref.src
        if src.hasPrefix("file://") { src.removeFirst(7) }
        if let hash = src.firstIndex(of: "#") { src = String(src[..<hash]) }
        if let q = src.firstIndex(of: "?") { src = String(src[..<q]) }
        guard !src.isEmpty, !src.contains("://"), !src.hasPrefix("data:") else { return nil }
        let joined = src.hasPrefix("/") ? src : (baseDir as NSString).appendingPathComponent(src)
        return (joined as NSString).standardizingPath
    }

    private func remoteData() async throws -> Data {
        guard let p = resolvedPath else { throw CocoaError(.fileReadInvalidFileName) }
        let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: p)
        guard stat["exists"]?.bool != false, stat["kind"]?.string != "dir" else { throw CocoaError(.fileNoSuchFile) }
        let size = Int64(stat["size"]?.number ?? 0)
        // Pictures in a document are small; a huge one isn't downloaded to draw it inline.
        guard size <= 20 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
        let file = RemoteFile(spaceId: ctx.spaceId, path: p, size: size, mtime: stat["mtime"]?.number)
        let dest = FileManager.default.temporaryDirectory.appending(path: "md-\(UUID().uuidString)-\(file.name)")
        try await FileDownloader(session: ctx.session).download(file, to: dest)
        defer { try? FileManager.default.removeItem(at: dest) }
        return try Data(contentsOf: dest)
    }
}

private enum MarkdownImageCache {
    static let shared: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 60
        return c
    }()
}
