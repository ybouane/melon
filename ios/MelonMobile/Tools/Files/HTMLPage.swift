import Foundation
import MelonKit

/// The page an HTML file is previewed as (the views are each platform's own): the file is not trusted, so it gets a
/// Content-Security-Policy that lets it draw itself (inline scripts and styles, remote images, web fonts and media) but
/// not call out (no fetch, XHR, WebSockets, frames or form posts) until the person allows web content, and then over
/// https only. Files it names on the computer are read from the
/// Space and put in the page.
enum HTMLPage {
    static let policy = [
        "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline' https: data:",
        "img-src https: http: data: blob:", "font-src https: http: data:", "media-src https: http: data: blob:",
        "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "form-action 'none'",
    ].joined(separator: "; ")

    /// The policy once web content is allowed.
    static let webPolicy = policy
        .replacingOccurrences(of: "script-src 'unsafe-inline' 'unsafe-eval'", with: "script-src 'unsafe-inline' 'unsafe-eval' https: blob:")
        .replacingOccurrences(of: "connect-src 'none'", with: "connect-src https: wss: data: blob:")
        .replacingOccurrences(of: "worker-src 'none'", with: "worker-src blob:")

    /// The page printed for `source`: a Markdown file is laid out as HTML first.
    static func printable(_ source: String, markdown: Bool, ctx: ToolContext, path: String, web: Bool) async -> String {
        await build(markdown ? MarkdownHTML.page(source) : source, ctx: ctx, path: path, web: web, token: "")
    }

    /// The source with the policy first, refreshes and <base> removed, and local files put in. `token` signs what the
    /// page's helper tells the app.
    static func build(_ source: String, ctx: ToolContext, path: String, web: Bool, token: String) async -> String {
        var html = source
        html = html.replacingOccurrences(of: "<meta[^>]*http-equiv\\s*=\\s*[\"']?(refresh|content-security-policy)[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        html = html.replacingOccurrences(of: "<base\\b[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        // Kept by path: a file named twice, or looked for in the same folders, is asked for once.
        var seen: [String: Data?] = [:]
        html = await HTMLAssets.inline(html, from: path) { at in
            let key = at.within + "\n" + at.path
            if let kept = seen[key] { return kept }
            let data = await read(at, ctx: ctx)
            seen[key] = data
            return data
        }
        return HTMLAssets.withPolicy(html, policy: web ? webPolicy : policy, helper: HTMLAssets.previewHelper(token))
    }

    // MARK: Web content, allowed for good: kept on this device, per Space.

    private static func webKey(_ spaceId: String) -> String { "files.htmlWeb." + spaceId }

    static func allowsWeb(_ spaceId: String) -> Bool { UserDefaults.standard.bool(forKey: webKey(spaceId)) }

    static func setAllowsWeb(_ on: Bool, spaceId: String) {
        if on { UserDefaults.standard.set(true, forKey: webKey(spaceId)) }
        else { UserDefaults.standard.removeObject(forKey: webKey(spaceId)) }
    }

    // MARK: Links

    enum Target { case web(URL), file(String) }

    /// What a tapped link leads to: a web page (or mail), a file of the Space, or nothing.
    static func target(_ href: String, ctx: ToolContext, path: String) async -> Target? {
        let href = href.hasPrefix("//") ? "https:" + href : href
        if href.range(of: "^(https?|mailto):", options: [.regularExpression, .caseInsensitive]) != nil {
            return URL(string: href).map { .web($0) }
        }
        for at in HTMLAssets.assetPaths(href, from: path, kind: .link) {
            let there: [String: JSON] = ["spaceId": .string(ctx.spaceId), "path": .string(at.path), "within": .string(at.within),
                                         "offset": .number(0), "length": .number(1)]
            if let r = try? await ctx.session.call("fs.readRange", .object(there)), r["held"] == .bool(true) { return .file(at.path) }
        }
        return nil
    }

    /// The largest file put in a page.
    private static let limit = 25 * 1024 * 1024

    private static func read(_ at: HTMLAssets.At, ctx: ToolContext) async -> Data? {
        let file: [String: JSON] = ["spaceId": .string(ctx.spaceId), "path": .string(at.path), "within": .string(at.within)]
        // A full path is only read by a computer that says it held it to the folder, which the piecewise read does.
        if at.absolute { return await readInPieces(file, ctx: ctx) }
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

    /// A file read piece by piece, as one too big to be answered in one message is. A computer whose Melon is too old to hold the read to its folder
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
