import SwiftUI
import WebKit
import MelonKit

/// An HTML file (an agent's artifact, a saved page) shown in a sandbox, as the desktop editor's Preview does. The file is
/// not trusted: it gets a Content-Security-Policy that lets it draw itself (inline scripts and styles, remote images, web
/// fonts and media) but not call out (no fetch, XHR, WebSockets, frames or form posts), runs in a private web view that
/// keeps nothing, and can't navigate anywhere (a link or a refresh does nothing). Files it names on the computer
/// (`./logo.png`, `style.css`, `app.js`) are read from the Space and put in the page: only its own project's styles, scripts
/// and media, as its scripts could send out whatever is read (the Core decides, core/src/modules/page-assets.ts).
struct HTMLPreview: UIViewRepresentable {
    let source: String
    let ctx: ToolContext
    /// The file's path, for the files it names relative to it.
    let path: String

    static let policy = [
        "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval'", "style-src 'unsafe-inline' https: data:",
        "img-src https: http: data: blob:", "font-src https: http: data:", "media-src https: http: data: blob:",
        "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'", "form-action 'none'",
    ].joined(separator: "; ")

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsInlineMediaPlayback = true
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.isOpaque = true
        web.backgroundColor = .systemBackground
        web.accessibilityLabel = "HTML preview"
        web.accessibilityIdentifier = "html-preview"
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        let key = source + "\n" + path
        guard context.coordinator.loadedKey != key else { return }
        context.coordinator.loadedKey = key
        context.coordinator.task?.cancel()
        let (source, ctx, path) = (source, ctx, path)
        context.coordinator.task = Task { @MainActor in
            let page = await Self.page(source, ctx: ctx, path: path)
            guard !Task.isCancelled else { return }
            context.coordinator.allowing = true
            web.loadHTMLString(page, baseURL: nil)
        }
    }

    // MARK: The page

    /// The source with the policy first, refreshes and <base> removed, and local files put in.
    static func page(_ source: String, ctx: ToolContext, path: String) async -> String {
        var html = source
        html = html.replacingOccurrences(of: "<meta[^>]*http-equiv\\s*=\\s*[\"']?(refresh|content-security-policy)[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        html = html.replacingOccurrences(of: "<base\\b[^>]*>", with: "", options: [.regularExpression, .caseInsensitive])
        html = await inline(html, pattern: "(<(?:img|source|video|audio|input)\\b[^>]*?\\b(?:src|poster)\\s*=\\s*)([\"'])(.*?)\\2", ctx: ctx, page: path) { ref, data in
            "data:\(mime(ref));base64,\(data.base64EncodedString())"
        }
        html = await inlineText(html, pattern: "<link\\b[^>]*?rel\\s*=\\s*[\"']?stylesheet[\"']?[^>]*?href\\s*=\\s*([\"'])(.*?)\\1[^>]*>", ctx: ctx, page: path) { "<style>\($0)</style>" }
        html = await inlineText(html, pattern: "<script\\b[^>]*?src\\s*=\\s*([\"'])(.*?)\\1[^>]*>\\s*</script>", ctx: ctx, page: path) {
            "<script>\($0.replacingOccurrences(of: "</script", with: "<\\/script", options: .caseInsensitive))</script>"
        }
        let meta = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">"
        if let head = html.range(of: "<head[^>]*>", options: [.regularExpression, .caseInsensitive]) {
            html.insert(contentsOf: meta, at: head.upperBound)
        } else {
            html = "<!doctype html><head>\(meta)</head>" + html
        }
        return html
    }

    private static func isLocal(_ ref: String) -> Bool {
        let r = ref.trimmingCharacters(in: .whitespaces)
        if r.isEmpty || r.hasPrefix("#") || r.hasPrefix("//") { return false }
        return r.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression) == nil
    }

    private static func fullPath(_ ref: String, dir: String) -> String? {
        let clean = String(ref.split(whereSeparator: { $0 == "?" || $0 == "#" }).first ?? "")
        return FsPaths.resolve(clean.removingPercentEncoding ?? clean, from: dir)
    }

    private static let assets: Set<String> = ["css", "js", "mjs", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "apng", "svg", "woff", "woff2", "ttf", "otf", "mp4", "m4v", "webm", "mov", "mp3", "m4a", "wav", "ogg"]

    /// Whether the page may ask for `file` (both relative to the Space's folder inside it, absolute outside). A server
    /// running an older Melon has only this check.
    static func mayUse(_ file: String, page: String) -> Bool {
        guard assets.contains((file as NSString).pathExtension.lowercased()) else { return false }
        let absolute = { (p: String) in p.hasPrefix("/") || p.hasPrefix("~") }
        let dir = absolute(page) ? (page as NSString).deletingLastPathComponent + "/" : ""
        guard dir.isEmpty ? !absolute(file) : file.hasPrefix(dir) else { return false }
        return !file.dropFirst(dir.count).split(separator: "/").contains { $0.hasPrefix(".") }
    }

    private static func read(_ ref: String, ctx: ToolContext, page: String) async -> Data? {
        guard isLocal(ref), let full = fullPath(ref, dir: (page as NSString).deletingLastPathComponent), mayUse(full, page: page) else { return nil }
        guard let r = try? await ctx.session.call("fs.readBase64", ["spaceId": .string(ctx.spaceId), "path": .string(full), "forPage": .string(page)]),
              let b64 = r["dataBase64"]?.string, b64.count < 8_000_000 else { return nil }
        return Data(base64Encoded: b64)
    }

    private static func inline(_ html: String, pattern: String, ctx: ToolContext, page: String, make: (String, Data) -> String) async -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]) else { return html }
        var out = html
        let ns = html as NSString
        for m in re.matches(in: html, range: NSRange(location: 0, length: ns.length)).reversed() {
            let ref = ns.substring(with: m.range(at: 3))
            guard let data = await read(ref, ctx: ctx, page: page), let r = Range(m.range(at: 3), in: out) else { continue }
            out.replaceSubrange(r, with: make(ref, data))
        }
        return out
    }

    private static func inlineText(_ html: String, pattern: String, ctx: ToolContext, page: String, make: (String) -> String) async -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]) else { return html }
        var out = html
        let ns = html as NSString
        for m in re.matches(in: html, range: NSRange(location: 0, length: ns.length)).reversed() {
            let ref = ns.substring(with: m.range(at: 2))
            guard let data = await read(ref, ctx: ctx, page: page), let text = String(data: data, encoding: .utf8),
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

    // MARK: Navigation: the page is loaded once, and goes nowhere after.

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var loadedKey: String?
        var task: Task<Void, Never>?
        var allowing = false

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if allowing, action.targetFrame?.isMainFrame == true {
                allowing = false
                return .allow
            }
            return .cancel
        }

        // A script's window.open: nothing opens.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    }
}
