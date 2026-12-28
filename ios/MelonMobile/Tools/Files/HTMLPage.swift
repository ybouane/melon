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

    private static func read(_ at: HTMLAssets.At, ctx: ToolContext) async -> Data? {
        guard let r = try? await ctx.session.call("fs.readBase64", ["spaceId": .string(ctx.spaceId), "path": .string(at.path), "within": .string(at.within)]),
              let b64 = r["dataBase64"]?.string, b64.count < 8_000_000 else { return nil }
        return Data(base64Encoded: b64)
    }
}
