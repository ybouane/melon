import Foundation

/// The rules for previewing an HTML file that isn't trusted (the desktop's htmlSandbox.ts): which files it may name,
/// and where its Content-Security-Policy goes.
public enum HTMLAssets {
    public enum Kind: Sendable {
        case media, style, script
        /// A link to another file: any file, opened when tapped rather than put in the page.
        case link
    }

    private static func extensions(_ kind: Kind) -> Set<String> {
        switch kind {
        case .media: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "apng",
                      "mp4", "m4v", "webm", "mov", "mp3", "wav", "ogg", "m4a", "aac", "flac", "vtt",
                      "woff", "woff2", "ttf", "otf", "eot"]
        case .style: ["css"]
        case .script: ["js", "mjs"]
        case .link: []
        }
    }

    /// The type a data: URL of `path` carries: WebKit won't play a video or some pictures sent as plain bytes.
    public static func mime(_ path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
        case "png": "image/png"
        case "apng": "image/apng"
        case "jpg", "jpeg": "image/jpeg"
        case "gif": "image/gif"
        case "webp": "image/webp"
        case "avif": "image/avif"
        case "bmp": "image/bmp"
        case "ico": "image/x-icon"
        case "svg": "image/svg+xml"
        case "mp4", "m4v": "video/mp4"
        case "webm": "video/webm"
        case "mov": "video/quicktime"
        case "mp3": "audio/mpeg"
        case "wav": "audio/wav"
        case "ogg": "audio/ogg"
        case "m4a": "audio/mp4"
        case "aac": "audio/aac"
        case "flac": "audio/flac"
        case "vtt": "text/vtt"
        case "woff": "font/woff"
        case "woff2": "font/woff2"
        case "ttf": "font/ttf"
        case "otf": "font/otf"
        default: "application/octet-stream"
        }
    }

    /// `absolute`: a full path on the computer, read only from a computer that says it held the read to `within`.
    public typealias At = (path: String, within: String, absolute: Bool)

    /// The files `ref` may stand for, best first, read for the HTML file at `from`; none when it may not be read. They
    /// stay inside the Space (for a page outside it, inside the page's own folder) and never name anything hidden.
    /// `within` is the folder the computer holds the read to, links followed.
    ///
    /// A path starting with `/` means "the site's root", which a file doesn't say: the page's folder, then each folder
    /// above it up to the Space's, and the `public` folder of each. When none of those has it, it may be a full path on
    /// the computer (as `file://` and `C:\` ones are): the computer reads that only inside `within`.
    ///
    /// Scripts come from the page's folder or below only: a page that runs script could send what it loads elsewhere.
    ///
    /// `base` is the folder a relative reference starts from when it isn't the page's (a stylesheet's own).
    public static func assetPaths(_ ref: String, from: String, kind: Kind, base: String? = nil) -> [At] {
        let bare = ref.trimmingCharacters(in: .whitespacesAndNewlines).prefix { $0 != "?" && $0 != "#" }
        let clean = String(bare).removingPercentEncoding ?? String(bare)
        let rooted = clean.hasPrefix("/") && !clean.hasPrefix("//")
        let named = fullPath(clean)
        if kind == .link {
            if clean.hasSuffix("/") || clean.hasSuffix("\\") { return [] }
        } else if !extensions(kind).contains((clean as NSString).pathExtension.lowercased()) {
            return []
        }
        if clean.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains(where: { $0.hasPrefix(".") && $0 != "." && $0 != ".." }) { return [] }
        let rest = rooted ? String(clean.dropFirst()) : clean
        if named == nil {
            if rest.isEmpty || rest.hasPrefix("/") || rest.hasPrefix("\\") || rest.hasPrefix("~") { return [] }
            if rest.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression) != nil { return [] }
        }

        let outside = from.hasPrefix("/") || from.hasPrefix("~") || from.range(of: "^[A-Za-z]:/", options: .regularExpression) != nil
        let folder = directory(of: from)
        let page = folder.isEmpty ? [] : folder.components(separatedBy: "/")
        let floor = outside ? page.count : 0
        let within = outside ? (folder.isEmpty ? "/" : folder) : "."
        // A script's full path is held to the page's own folder, as a relative one is.
        func disk(_ path: String) -> At { (path, kind == .script ? (folder.isEmpty ? "." : folder) : within, true) }
        if let named { return [disk(named)] }
        let parts = rest.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
        var found: [[String]] = []
        if rooted {
            for n in stride(from: page.count, through: floor, by: -1) {
                let above = Array(page.prefix(n))
                for root in [above, above + ["public"]] {
                    if let at = walk(root, parts, floor: root.count) { found.append(at) }
                }
            }
        } else {
            let start = base.map { $0.isEmpty ? [] : $0.components(separatedBy: "/") } ?? page
            if let at = walk(start, parts, floor: floor) { found.append(at) }
        }
        var out: [At] = found.filter { kind != .script || $0.starts(with: page) }.map { ($0.joined(separator: "/"), within, false) }
        if rooted, clean.range(of: "^/[^/]+/", options: .regularExpression) != nil, !parts.contains("..") { out.append(disk(clean)) }
        return out
    }

    /// The path a `file://` address or a drive letter names; nil for anything else.
    private static func fullPath(_ ref: String) -> String? {
        var path: String
        if let file = ref.range(of: "^file://(localhost)?(?=/)", options: [.regularExpression, .caseInsensitive]) {
            path = String(ref[file.upperBound...])
            if path.range(of: "^/[A-Za-z]:", options: .regularExpression) != nil { path.removeFirst() }
        } else if ref.range(of: "^[A-Za-z]:[\\\\/]", options: .regularExpression) != nil {
            path = ref
        } else {
            return nil
        }
        return path.replacingOccurrences(of: "\\", with: "/")
    }

    /// `start` followed by `parts`, never climbing above its first `floor` folders; nil when it would, or names nothing.
    private static func walk(_ start: [String], _ parts: [String], floor: Int) -> [String]? {
        var out = start
        for part in parts where part != "." {
            if part != ".." { out.append(part) }
            else if out.count > floor { out.removeLast() }
            else { return nil }
        }
        return out.count > floor ? out : nil
    }

    private static func directory(of path: String) -> String {
        path.lastIndex(of: "/").map { String(path[..<$0]) } ?? ""
    }

    /// `html` with the files it names on the computer put in it, as far as `assetPaths` allows. `read` returns a file's
    /// bytes, nil when it isn't there.
    public static func inline(_ html: String, from: String, isolation: isolated (any Actor)? = #isolation,
                              read: (At) async -> Data?) async -> String {
        // The first of `at` that is there.
        func first(_ at: [At]) async -> (path: String, data: Data)? {
            for one in at {
                if let data = await read(one) { return (one.path, data) }
            }
            return nil
        }
        // What a picture, font or media reference becomes; nil leaves it as written. `//host/…` has no scheme to take
        // from a page that has no address: it means https.
        func media(_ ref: String, base: String? = nil) async -> String? {
            let trimmed = ref.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("//") { return "https:" + trimmed }
            guard let file = await first(assetPaths(ref, from: from, kind: .media, base: base)) else { return nil }
            return "data:\(mime(file.path));base64,\(file.data.base64EncodedString())"
        }
        // `url(…)` in a stylesheet or a style attribute. Unquoted in the result, so it fits inside either quote.
        func css(_ text: String, base: String? = nil) async -> String {
            await replacing(text, #"url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)"#) { m in
                guard let made = await media(m[1] ?? m[2] ?? m[3] ?? "", base: base) else { return nil }
                var safe = ""
                for c in made {
                    if c.isWhitespace || "()'\"".contains(c) { safe += String(format: "%%%02x", Int(c.asciiValue ?? 32)) } else { safe.append(c) }
                }
                return "url(\(safe))"
            }
        }

        var out = await replacing(html, #"<(?:img|source|video|audio|input)\b[^>]*>"#) { tag in
            await replacing(tag[0] ?? "", #"(?<=\s)(src|poster|srcset)(\s*=\s*)(["'])(.*?)\3"#) { m in
                guard let name = m[1], let equals = m[2], let quote = m[3], let value = m[4] else { return nil }
                let made: String?
                if name.lowercased() == "srcset" {
                    // Each address is a run without spaces (a data: URL's commas included).
                    made = await replacing(value, #"([^\s,][^\s]*)(\s+[^,]*)?"#) { entry in
                        guard let run = entry[1] else { return nil }
                        var ref = run
                        while ref.hasSuffix(",") { ref.removeLast() }
                        guard let new = await media(ref) else { return nil }
                        return new + run.dropFirst(ref.count) + (entry[2] ?? "")
                    }
                } else {
                    made = await media(value)
                }
                return made.map { name + equals + quote + $0 + quote }
            }
        }
        // The page's own styles first, so a stylesheet put in below isn't gone through twice.
        out = await replacing(out, #"(<style\b[^>]*>)(.*?)(</style>)"#) { m in
            guard let open = m[1], let body = m[2], let close = m[3] else { return nil }
            return open + (await css(body)) + close
        }
        out = await replacing(out, #"(?<=\s)(style\s*=\s*)(["'])(.*?)\2"#) { m in
            guard let name = m[1], let quote = m[2], let value = m[3] else { return nil }
            return name + quote + (await css(value)) + quote
        }
        out = await replacing(out, #"<link\b[^>]*?rel\s*=\s*["']?stylesheet[^>]*>"#) { tag in
            guard let link = tag[0], let re = try? NSRegularExpression(pattern: #"(?<=\s)href\s*=\s*(["'])(.*?)\1"#, options: .caseInsensitive),
                  let m = re.firstMatch(in: link, range: NSRange(link.startIndex..., in: link)), let r = Range(m.range(at: 2), in: link)
            else { return nil }
            let href = String(link[r])
            if href.hasPrefix("//") { return link.replacingCharacters(in: r, with: "https:" + href) }
            guard let file = await first(assetPaths(href, from: from, kind: .style)),
                  let text = String(data: file.data, encoding: .utf8) else { return nil }
            return "<style>\(await css(text, base: directory(of: file.path)))</style>"
        }
        return await replacing(out, #"<script\b[^>]*?(?<=\s)src\s*=\s*(["'])(.*?)\1[^>]*>\s*</script>"#) { m in
            // `//host/…` means https here too.
            if let tag = m[0], let src = m[2], src.hasPrefix("//") { return tag.replacingOccurrences(of: src, with: "https:" + src) }
            guard let file = await first(assetPaths(m[2] ?? "", from: from, kind: .script)),
                  let text = String(data: file.data, encoding: .utf8) else { return nil }
            return "<script>\(text.replacingOccurrences(of: "</script", with: "<\\/script", options: .caseInsensitive))</script>"
        }
    }

    /// `text` with each match of `pattern` swapped for what `swap` answers for its groups (nil keeps it).
    private static func replacing(_ text: String, _ pattern: String, isolation: isolated (any Actor)? = #isolation,
                                  swap: ([String?]) async -> String?) async -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators]) else { return text }
        let ns = text as NSString
        var out = ""
        var end = 0
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let groups = (0..<m.numberOfRanges).map { i in m.range(at: i).location == NSNotFound ? nil : ns.substring(with: m.range(at: i)) }
            out += ns.substring(with: NSRange(location: end, length: m.range.location - end))
            out += await swap(groups) ?? ns.substring(with: m.range)
            end = NSMaxRange(m.range)
        }
        return out + ns.substring(from: end)
    }

    /// `html` with the policy ahead of everything in it. Never put inside the page's own markup: a `<header>`, a
    /// commented-out `<head>` or a script before it would take the policy's place.
    /// `helper` is our script (`previewHelper`), ahead of the page's own.
    public static func withPolicy(_ html: String, policy: String, helper: String? = nil) -> String {
        let script = helper.map { "<script>\($0)</script>" } ?? ""
        return "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">" + script + html
    }

    /// What `previewHelper` tells the app.
    public enum Message: Equatable, Sendable {
        /// Something from the web was refused.
        case blocked
        /// A link was tapped: its `href` as written.
        case link(String)
    }

    /// The message, only when it is signed with `token`: the page can post to the app too.
    public static func message(_ body: [String: Any], token: String) -> Message? {
        guard !token.isEmpty, body["melonPreview"] as? String == token else { return nil }
        if let href = body["link"] as? String { return .link(href) }
        return body["blocked"] as? Bool == true ? .blocked : nil
    }

    /// The script put first in a previewed page (htmlSandbox.ts's `previewHelper`, the same text). It takes its own
    /// element out of the page, so the page's scripts never learn `token`; a link is only reported for a real tap.
    public static func previewHelper(_ token: String) -> String {
        helperSource + "\"\(token.filter { $0.isLetter || $0.isNumber || $0 == "-" })\");"
    }

    private static let helperSource = #"""
    (function (T) {
      var me = document.currentScript;
      if (me) me.remove();
      var w = window, ios = w.webkit && w.webkit.messageHandlers && w.webkit.messageHandlers.melonPreview, droid = w.melonPreview, send;
      if (ios) send = ios.postMessage.bind(ios);
      else if (droid && droid.post) { var post = droid.post.bind(droid), json = JSON.stringify; send = function (m) { post(json(m)); }; }
      else { var up = parent.postMessage.bind(parent); send = function (m) { up(m, "*"); }; }

      ["localStorage", "sessionStorage"].forEach(function (name) {
        try { w[name].length; } catch (e) {
          var kept = Object.create(null);
          var store = {
            getItem: function (k) { return k in kept ? kept[k] : null; },
            setItem: function (k, v) { kept[k] = String(v); },
            removeItem: function (k) { delete kept[k]; },
            clear: function () { kept = Object.create(null); },
            key: function (i) { var k = Object.keys(kept)[i]; return k === undefined ? null : k; },
            get length() { return Object.keys(kept).length; }
          };
          try { Object.defineProperty(w, name, { configurable: true, value: store }); } catch (_) {}
        }
      });
      try { document.cookie; } catch (e) {
        var jar = {};
        try {
          Object.defineProperty(document, "cookie", {
            configurable: true,
            get: function () { return Object.keys(jar).map(function (k) { return k + "=" + jar[k]; }).join("; "); },
            set: function (v) { var pair = String(v).split(";")[0], i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
          });
        } catch (_) {}
      }

      function jump(to) {
        try { to = decodeURIComponent(to); } catch (_) {}
        var el = document.getElementById(to) || document.getElementsByName(to)[0];
        if (el) el.scrollIntoView();
        else if (!to || to === "top") w.scrollTo(0, 0);
      }
      function click(e) {
        if (!e.isTrusted || e.defaultPrevented || e.button > 1) return;
        var path = e.composedPath(), a = null;
        for (var i = 0; i < path.length && !a; i++) {
          var n = path[i];
          if ((n.localName === "a" || n.localName === "area") && n.getAttribute("href") !== null) a = n;
        }
        if (!a) return;
        var href = a.getAttribute("href").trim();
        if (!href || /^javascript:/i.test(href)) return;
        if (href.charAt(0) === "#") {
          // The desktop's frame goes to a heading by itself; the phones' page has no address to do it with.
          if (ios || droid) { e.preventDefault(); jump(href.slice(1)); }
          return;
        }
        e.preventDefault();
        send({ melonPreview: T, link: href });
      }
      w.addEventListener("click", click);
      w.addEventListener("auxclick", click);
      // Windows and Linux print this frame by asking it to.
      if (!ios && !droid) w.addEventListener("message", function (e) { if (e.source === parent && e.data && e.data.melonPrint) w.print(); });

      var told = false;
      document.addEventListener("securitypolicyviolation", function (e) {
        var rule = e.effectiveDirective || e.violatedDirective, at = e.blockedURI;
        var web = /^(script-src|connect-src)/.test(rule) && /^(https|wss)(:|$)/.test(at);
        var worker = /^(script-src|worker-src)/.test(rule) && at === "blob";
        if (!told && (web || worker)) { told = true; send({ melonPreview: T, blocked: true }); }
      });
    })(
    """#
}
