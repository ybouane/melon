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
        let blocks = MarkdownDocument.document(Markdown.blocks(source))
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if blocks.isEmpty {
                    Text(L("This file is empty.")).foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 40)
                }
                ForEach(Array(blocks.enumerated()), id: \.offset) { i, b in
                    block(b)
                        .padding(.top, i == 0 ? 0 : Self.gap(blocks[i - 1], b))
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 40)
            // A readable line length on an iPad, centered.
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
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
            if let images = MarkdownDocument.images(s) {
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
}

/// One picture of a Markdown file, at most its own width; a broken or missing one says so in its alt text.
private struct MarkdownImageView: View {
    let ref: MarkdownDocument.ImageRef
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
                    .accessibilityLabel(ref.alt.isEmpty ? L("Picture") : ref.alt)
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
            if let url = MarkdownDocument.webURL(ref.src) {
                data = try await URLSession.shared.data(from: url).0
            } else {
                data = try await MarkdownDocument.picture(ref.src, baseDir: baseDir, ctx: ctx)
            }
            guard let img = UIImage(data: data) else { failed = true; return }
            MarkdownImageCache.shared.setObject(img, forKey: key as NSString)
            image = img
        } catch {
            failed = true
        }
    }

    private var key: String { "\(ctx.spaceId)|\(MarkdownDocument.localPath(ref.src, baseDir: baseDir) ?? ref.src)" }
}

private enum MarkdownImageCache {
    static let shared: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 60
        return c
    }()
}
