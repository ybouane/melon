import Foundation

/// A link in agent prose that names a file (`src/a.ts`, `./a.ts:12`, `/abs/a.ts#L3`, `file:///abs/a.ts`), and where it
/// is: a relative path is relative to the conversation's working directory (the agent's cwd), not the Space's folder.
public enum AgentFileLink {
    public struct Target: Equatable, Sendable { public var path: String; public var line: Int? }

    /// The file a link names, or nil for a web, mail or app link.
    public static func target(_ href: String) -> Target? {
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
