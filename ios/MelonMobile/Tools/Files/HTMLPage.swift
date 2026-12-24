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
        html = await inline(html, pattern: "(<(?:img|source|video|audio|input)\\b[^>]*?\\b(?:src|poster)\\s*=\\s*)([\"'])(.*?)\\2", ctx: ctx, from: path) { ref, data in
            "data:\(mime(ref));base64,\(data.base64EncodedString())"
        }
        html = await inlineText(html, pattern: "<link\\b[^>]*?rel\\s*=\\s*[\"']?stylesheet[\"']?[^>]*?href\\s*=\\s*([\"'])(.*?)\\1[^>]*>", ctx: ctx, from: path, kind: .style) { "<style>\($0)</style>" }
        html = await inlineText(html, pattern: "<script\\b[^>]*?src\\s*=\\s*([\"'])(.*?)\\1[^>]*>\\s*</script>", ctx: ctx, from: path, kind: .script) {
            "<script>\($0.replacingOccurrences(of: "</script", with: "<\\/script", options: .caseInsensitive))</script>"
        }
        return HTMLAssets.withPolicy(html, policy: policy)
    }

    private static func read(_ ref: String, ctx: ToolContext, from: String, kind: HTMLAssets.Kind) async -> Data? {
        guard let at = HTMLAssets.assetPath(ref, from: from, kind: kind) else { return nil }
        guard let r = try? await ctx.session.call("fs.readBase64", ["spaceId": .string(ctx.spaceId), "path": .string(at.path), "within": .string(at.within)]),
              let b64 = r["dataBase64"]?.string, b64.count < 8_000_000 else { return nil }
        return Data(base64Encoded: b64)
    }

    private static func inline(_ html: String, pattern: String, ctx: ToolContext, from: String, make: (String, Data) -> String) async -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]) else { return html }
        var out = html
        let ns = html as NSString
        for m in re.matches(in: html, range: NSRange(location: 0, length: ns.length)).reversed() {
            let ref = ns.substring(with: m.range(at: 3))
            guard let data = await read(ref, ctx: ctx, from: from, kind: .media), let r = Range(m.range(at: 3), in: out) else { continue }
            out.replaceSubrange(r, with: make(ref, data))
        }
        return out
    }

    private static func inlineText(_ html: String, pattern: String, ctx: ToolContext, from: String, kind: HTMLAssets.Kind, make: (String) -> String) async -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]) else { return html }
        var out = html
        let ns = html as NSString
        for m in re.matches(in: html, range: NSRange(location: 0, length: ns.length)).reversed() {
            let ref = ns.substring(with: m.range(at: 2))
            guard let data = await read(ref, ctx: ctx, from: from, kind: kind), let text = String(data: data, encoding: .utf8),
                  let r = Range(m.range, in: out) else { continue }
            out.replaceSubrange(r, with: make(text))
        }
        return out
    }

    private static func mime(_ ref: String) -> String {
        switch (ref as NSString).pathExtension.lowercased() {
        case "png": "image/png"
        case "jpg", "jpeg": "image/jpeg"
        case "gif": "image/gif"
        case "webp": "image/webp"
        case "svg": "image/svg+xml"
        case "mp4", "m4v": "video/mp4"
        case "mp3": "audio/mpeg"
        default: "application/octet-stream"
        }
    }
}
