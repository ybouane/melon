import Foundation
import MelonKit

/// A Markdown file read as a document: paragraphs that reflow, and its pictures (the views are each platform's own).
enum MarkdownDocument {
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

    /// A picture on the web.
    static func webURL(_ src: String) -> URL? {
        guard let url = URL(string: src), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        return url
    }

    /// A picture next to the file: its path on the Space's computer.
    static func localPath(_ ref: String, baseDir: String) -> String? {
        var src = ref.removingPercentEncoding ?? ref
        if src.hasPrefix("file://") { src.removeFirst(7) }
        if let hash = src.firstIndex(of: "#") { src = String(src[..<hash]) }
        if let q = src.firstIndex(of: "?") { src = String(src[..<q]) }
        guard !src.isEmpty, !src.contains("://"), !src.hasPrefix("data:") else { return nil }
        let joined = src.hasPrefix("/") ? src : (baseDir as NSString).appendingPathComponent(src)
        return (joined as NSString).standardizingPath
    }

    /// The bytes of a picture that is on the Space's computer.
    static func picture(_ ref: String, baseDir: String, ctx: ToolContext) async throws -> Data {
        guard let p = localPath(ref, baseDir: baseDir) else { throw CocoaError(.fileReadInvalidFileName) }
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
