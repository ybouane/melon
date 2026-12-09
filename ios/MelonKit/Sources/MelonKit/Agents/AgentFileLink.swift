import Foundation

/// A link in agent prose that names a file (`src/a.ts`, `./a.ts:12`, `/abs/a.ts#L3`, `file:///abs/a.ts`), and where it
/// is: a relative path is relative to the conversation's working directory (the agent's cwd), not the Space's folder.
public enum AgentFileLink {
    public struct Target: Equatable, Sendable { public var path: String; public var line: Int? }

    /// The file a link names, or nil for a web, mail or app link.
    public static func target(_ href: String) -> Target? {
        if href.hasPrefix(scheme + ":") {
            let raw = String(href.dropFirst(scheme.count + 1))
            return target(raw.removingPercentEncoding ?? raw)
        }
        guard !href.isEmpty, !href.hasPrefix("#"),
              href.range(of: #"^(https?|mailto|tel|melon|data|blob|javascript|sms):"#, options: [.regularExpression, .caseInsensitive]) == nil
        else { return nil }
        var p = href.replacingOccurrences(of: #"^file://"#, with: "", options: [.regularExpression, .caseInsensitive])
        p = p.removingPercentEncoding ?? p
        var line: Int?
        if let r = p.range(of: #"(#L(\d+)(-L?\d+)?|:(\d+)(:\d+)?)$"#, options: .regularExpression) {
            let tail = String(p[r])
            line = Int(tail.drop(while: { !$0.isNumber }).prefix(while: \.isNumber))
            p.removeSubrange(r)
        }
        return p.isEmpty ? nil : Target(path: p, line: line)
    }

    /// The scheme of the links made for file paths written as inline code: any text survives in it (a URL made from
    /// `a.ts:12` alone would read `a.ts` as its scheme, and spaces or brackets would not make a URL at all).
    public static let scheme = "melon-file"

    /// A link for a file path written as inline code (`src/a.ts:12`), or nil when the code isn't one: the same rule as
    /// the desktop's agent pane, a single word ending in a file extension, with an optional line. A version number
    /// (`1.2`) or a bare word doesn't count; a name without a folder counts only with a line or a common extension.
    public static func codeLink(_ code: String) -> URL? {
        let t = code.trimmingCharacters(in: .whitespaces)
        guard t.count <= 400,
              let m = t.wholeMatch(of: /~?[\w.\/@+\[\]()-]+\.([A-Za-z][A-Za-z0-9]{0,7})((?::\d+){1,2}|#L\d+(?:-L?\d+)?)?/)
        else { return nil }
        let ext = String(m.output.1).lowercased()
        guard t.contains("/") || m.output.2 != nil || commonExtensions.contains(ext) else { return nil }
        let enc = t.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: ":#?"))) ?? t
        return URL(string: "\(scheme):\(enc)")
    }

    /// A link to `path` itself (a changed file's row), opened like the links in the agent's prose.
    public static func url(forPath path: String) -> URL? {
        let enc = path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: ":#?"))) ?? path
        return URL(string: "\(scheme):\(enc)")
    }

    private static let commonExtensions: Set<String> = [
        "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "py", "rb", "go", "rs", "c", "h", "cc", "cpp", "hpp",
        "m", "mm", "java", "kt", "cs", "php", "html", "css", "scss", "yml", "yaml", "toml", "sh", "zsh", "sql", "txt",
        "xml", "plist", "lock", "env", "vue", "svelte", "dart", "lua", "ex", "exs", "gradle", "png", "jpg", "jpeg", "svg",
        "pdf", "log", "csv", "ini", "cfg", "conf", "xcconfig", "pbxproj", "entitlements", "gn", "gni", "patch", "diff",
    ]

    /// `path` made absolute against `cwd` (`..` and `.` folded); absolute paths and `~` stay as they are.
    public static func resolve(_ path: String, cwd: String?) -> String {
        guard let cwd, !cwd.isEmpty, !path.hasPrefix("/"), !path.hasPrefix("~") else { return path }
        // A home-relative folder (`~/proj`, as a remote server reports it) stays home-relative, not `/~/proj/…`.
        let home = cwd == "~" || cwd.hasPrefix("~/")
        var out: [Substring] = []
        for part in ((home ? String(cwd.dropFirst()) : cwd) + "/" + path).split(separator: "/") {
            if part == "." { continue }
            if part == ".." { if !out.isEmpty { out.removeLast() }; continue }
            out.append(part)
        }
        return (home ? "~/" : "/") + out.joined(separator: "/")
    }
}
