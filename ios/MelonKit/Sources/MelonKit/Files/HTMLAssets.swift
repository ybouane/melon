import Foundation

/// The rules for previewing an HTML file that isn't trusted (the desktop's htmlSandbox.ts): which files it may name,
/// and where its Content-Security-Policy goes.
public enum HTMLAssets {
    public enum Kind: Sendable { case media, style, script }

    private static func extensions(_ kind: Kind) -> Set<String> {
        switch kind {
        case .media: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "apng",
                      "mp4", "m4v", "webm", "mov", "mp3", "wav", "ogg", "m4a", "aac", "flac", "vtt"]
        case .style: ["css"]
        case .script: ["js", "mjs"]
        }
    }

    /// The file `ref` stands for, read from the HTML file at `from`; nil when it may not be read. Only relative paths
    /// count, they stay inside the Space (for a page outside it, inside the page's own folder) and never name anything
    /// hidden. `within` is the folder the computer holds the read to, links followed.
    public static func assetPath(_ ref: String, from: String, kind: Kind) -> (path: String, within: String)? {
        let bare = ref.trimmingCharacters(in: .whitespacesAndNewlines).prefix { $0 != "?" && $0 != "#" }
        let clean = String(bare).removingPercentEncoding ?? String(bare)
        if clean.isEmpty || clean.hasPrefix("/") || clean.hasPrefix("\\") || clean.hasPrefix("~") { return nil }
        if clean.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression) != nil { return nil }
        guard extensions(kind).contains((clean as NSString).pathExtension.lowercased()) else { return nil }
        let parts = clean.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
        if parts.contains(where: { $0.hasPrefix(".") && $0 != "." && $0 != ".." }) { return nil }

        let outside = from.hasPrefix("/") || from.hasPrefix("~") || from.range(of: "^[A-Za-z]:/", options: .regularExpression) != nil
        let base = from.lastIndex(of: "/").map { String(from[..<$0]) } ?? ""
        var out = base.isEmpty ? [] : base.components(separatedBy: "/")
        let floor = outside ? out.count : 0
        for part in parts where part != "." {
            if part != ".." { out.append(part) }
            else if out.count > floor { out.removeLast() }
            else { return nil }
        }
        guard out.count > floor else { return nil }
        return (out.joined(separator: "/"), outside ? (base.isEmpty ? "/" : base) : ".")
    }

    /// `html` with the policy ahead of everything in it. Never put inside the page's own markup: a `<header>`, a
    /// commented-out `<head>` or a script before it would take the policy's place.
    public static func withPolicy(_ html: String, policy: String) -> String {
        "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">" + html
    }
}
