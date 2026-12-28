import Foundation
import MelonKit

/// The page an HTML file is previewed as (the views are each platform's own): the file is not trusted, so it gets a
/// Content-Security-Policy that lets it draw itself (inline scripts and styles, remote images, web fonts and media) but
/// not call out (no fetch, XHR, WebSockets, frames or form posts). Files it names on the computer are read from the
/// Space and put in the page.
enum HTMLPage {
    static let policy = [
        "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline' https: data:",
        "img-src https: http: data: blob:", "font-src https: http: data:", "media-src https: http: data: blob:",
        "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "form-action 'none'",
    ].joined(separator: "; ")

    /// The source with the policy first, refreshes and <base> removed, and local files put in.
    static func build(_ source: String, ctx: ToolContext, path: String) async -> String {
        var html = source
        html = html.replacingOccurrences(of: "<meta[^>]*http-equiv\\s*=\\s*[\"']?(refresh|content-security-policy)[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        html = html.replacingOccurrences(of: "<base\\b[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        // Kept by path: a file named twice, or looked for in the same folders, is asked for once.
        var seen: [String: Data?] = [:]
        html = await HTMLAssets.inline(html, from: path) { at in
            if let kept = seen[at.path] { return kept }
            let data = await read(at, ctx: ctx)
            seen[at.path] = data
            return data
        }
        return HTMLAssets.withPolicy(html, policy: policy)
    }

    /// The largest file put in a page.
    private static let limit = 25 * 1024 * 1024

    private static func read(_ at: HTMLAssets.At, ctx: ToolContext) async -> Data? {
        let file: [String: JSON] = ["spaceId": .string(ctx.spaceId), "path": .string(at.path), "within": .string(at.within)]
        do {
            let r = try await ctx.session.call("fs.readBase64", .object(file))
            guard let data = r["dataBase64"]?.string.flatMap({ Data(base64Encoded: $0) }), data.count <= limit else { return nil }
            return data
        } catch MelonKitError.server(let code, _) where code == "too_large" {
            return await readInPieces(file, ctx: ctx)
        } catch {
            return nil
        }
    }

    /// A file too big to be answered in one message. A computer whose Melon is too old to hold the read to its folder
    /// doesn't say it did, and gets nothing.
    private static func readInPieces(_ file: [String: JSON], ctx: ToolContext) async -> Data? {
        var data = Data()
        while true {
            var params = file
            params["offset"] = .number(Double(data.count))
            params["length"] = .number(2 * 1024 * 1024)
            guard let r = try? await ctx.session.call("fs.readRange", .object(params)), r["held"] == .bool(true),
                  let size = r["size"]?.number, size <= Double(limit),
                  let piece = r["dataBase64"]?.string.flatMap({ Data(base64Encoded: $0) }) else { return nil }
            data.append(piece)
            if Double(data.count) >= size { return data }
            if piece.isEmpty { return nil }
        }
    }
}
