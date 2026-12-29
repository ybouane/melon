import Foundation

/// A bookmarks file the person picked: the Netscape HTML every browser exports, or a Chromium `Bookmarks` JSON file
/// (core/src/modules/bookmarksFile.ts does the same on Windows and Linux; the Mac app's copy of this file is
/// macos/Sources/Melon/Browser/BookmarksFile.swift: change them together).
/// The file is untrusted: it is only scanned as bytes (never loaded into a web view or an HTML importer, nothing it
/// points at is fetched), only http(s) addresses come out, and its size, entry count, folder depth and text lengths are
/// capped.
public enum BookmarksFile {
    public static let maxBytes = 32 * 1024 * 1024
    public static let maxItems = 10_000
    public static let maxFolders = 2_000
    /// Deeper folders' bookmarks stay in the folder at this depth.
    public static let maxDepth = 16
    public static let maxTitle = 500
    public static let maxFolderName = 200
    public static let maxURL = 8_192

    public struct Bookmark: Equatable, Sendable {
        public var url: String
        public var title: String
        /// Outermost first. The toolbar's own folder is left out: its contents sit at the top.
        public var path: [String]
    }

    public struct Result: Equatable, Sendable {
        public var bookmarks: [Bookmark]
        /// Entries left out because their address isn't a web page's.
        public var skipped: Int
        /// More than the limit: the rest were left out.
        public var truncated: Bool
    }

    public enum Failure: LocalizedError, Equatable {
        case tooBig, unreadable, empty
        public var errorDescription: String? {
            switch self {
            case .tooBig: return L("That file is too big to be a bookmarks file.")
            case .unreadable: return L("That file isn't a bookmarks file.")
            case .empty: return L("No web bookmarks were found in that file.")
            }
        }
    }

    public static func read(_ url: URL) throws -> Result {
        // A regular file only: a pipe or a device would never end.
        guard let v = try? url.resolvingSymlinksInPath().resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              v.isRegularFile == true else { throw Failure.unreadable }
        guard (v.fileSize ?? 0) <= maxBytes else { throw Failure.tooBig }
        guard let handle = try? FileHandle(forReadingFrom: url) else { throw Failure.unreadable }
        defer { try? handle.close() }
        var data = Data()
        while data.count <= maxBytes {
            guard let chunk = try? handle.read(upToCount: maxBytes + 1 - data.count), !chunk.isEmpty else { break }
            data.append(chunk)
        }
        return try parse(data)
    }

    public static func parse(_ data: Data) throws -> Result {
        guard data.count <= maxBytes else { throw Failure.tooBig }
        var bytes = [UInt8](data)
        if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { bytes.removeFirst(3) }
        var c = Collector()
        if bytes.first(where: { !isSpace($0) }) == UInt8(ascii: "{") { try parseJSON(Data(bytes), &c) }
        else { parseHTML(bytes, &c) }
        guard !c.out.isEmpty else { throw Failure.empty }
        return Result(bookmarks: c.out, skipped: c.skipped, truncated: c.truncated)
    }

    // MARK: Collecting

    private struct Collector {
        var out: [Bookmark] = []
        var skipped = 0
        var truncated = false
        private var folders = Set<String>()

        mutating func add(_ address: String?, _ title: String, _ path: [String]) {
            guard let url = address.flatMap(webAddress) else { skipped += 1; return }
            guard out.count < maxItems else { truncated = true; return }
            let t = clean(title, maxTitle)
            out.append(Bookmark(url: url, title: t.isEmpty ? url : t, path: path))
        }

        /// `path` with `name` under it, or `path` itself past the depth or folder limits.
        mutating func enter(_ path: [String], _ name: String) -> [String] {
            guard path.count < maxDepth else { return path }
            let n = clean(name, maxFolderName)
            let next = path + [n.isEmpty ? L("Folder") : n]
            let key = next.joined(separator: "\u{1F}")
            if !folders.contains(key) {
                guard folders.count < maxFolders else { return path }
                folders.insert(key)
            }
            return next
        }
    }

    /// Text for a sidebar row: one line, without control or direction-override characters, cut at `max`.
    private static func clean(_ text: String, _ max: Int) -> String {
        var out = String.UnicodeScalarView()
        var count = 0, space = false
        for s in text.unicodeScalars {
            let v = s.value
            if s.properties.isWhitespace || v < 0x20 || (0x7F...0x9F).contains(v) || v == 0x200E || v == 0x200F
                || (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v) {
                space = count > 0
                continue
            }
            if count + (space ? 1 : 0) >= max { break }
            if space { out.append(" "); count += 1; space = false }
            out.append(s); count += 1
        }
        return String(out)
    }

    private static func webAddress(_ raw: String) -> String? {
        guard raw.utf8.count <= maxURL else { return nil }
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = s.prefix(8).lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://"),
              !s.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }),
              let u = URL(string: s), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = u.host, !host.isEmpty else { return nil }
        let out = u.absoluteString
        return out.utf8.count <= maxURL ? out : nil
    }

    // MARK: Chromium JSON

    private static func parseJSON(_ data: Data, _ c: inout Collector) throws {
        // JSONSerialization refuses nesting deeper than a few hundred levels, so hostile files fail here.
        guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let roots = json["roots"] as? [String: Any] else { throw Failure.unreadable }
        var todo: [(node: [String: Any], path: [String])] = []
        for (key, title) in [("synced", "Mobile Bookmarks"), ("other", "Other Bookmarks"), ("bookmark_bar", "")] {
            if let node = roots[key] as? [String: Any] { todo.append((node, title.isEmpty ? [] : [title])) }
        }
        while let (node, path) = todo.popLast() {
            if node["type"] as? String == "url" { c.add(node["url"] as? String, node["name"] as? String ?? "", path) }
            for child in ((node["children"] as? [Any]) ?? []).reversed() {
                guard let kid = child as? [String: Any] else { continue }
                todo.append((kid, kid["type"] as? String == "folder" ? c.enter(path, kid["name"] as? String ?? "") : path))
            }
        }
    }

    // MARK: Netscape HTML

    private static func isSpace(_ b: UInt8) -> Bool { b == 0x20 || (0x09...0x0D).contains(b) }
    private static func isLetter(_ b: UInt8) -> Bool { (0x41...0x5A).contains(b) || (0x61...0x7A).contains(b) }
    private static func lower(_ b: UInt8) -> UInt8 { (0x41...0x5A).contains(b) ? b + 32 : b }

    /// `<H3>` names a folder, the `<DL>` after it holds it, `<A HREF>` is a bookmark.
    private static func parseHTML(_ s: [UInt8], _ c: inout Collector) {
        enum Capture { case none, link(String?), folder(toolbar: Bool) }
        var path: [String] = []
        var stack: [[String]] = []
        var beyond = 0
        var folder: (name: String, toolbar: Bool)?
        var capture = Capture.none
        var text: [UInt8] = []

        func take(_ range: Range<Int>) {
            if case .none = capture { return }
            text.append(contentsOf: s[range].prefix(max(0, 4_000 - text.count)))
        }
        func close() {
            let t = decodeEntities(String(decoding: text, as: UTF8.self))
            switch capture {
            case .link(let href): c.add(href, t, path)
            case .folder(let toolbar): folder = (t, toolbar)
            case .none: break
            }
            capture = .none
            text = []
        }

        var i = 0
        let n = s.count
        while i < n {
            var lt = i
            while lt < n && s[lt] != UInt8(ascii: "<") { lt += 1 }
            take(i..<lt)
            if lt >= n { break }
            if lt + 3 < n, s[lt + 1] == UInt8(ascii: "!"), s[lt + 2] == UInt8(ascii: "-"), s[lt + 3] == UInt8(ascii: "-") {
                var j = lt + 4
                while j + 2 < n && !(s[j] == UInt8(ascii: "-") && s[j + 1] == UInt8(ascii: "-") && s[j + 2] == UInt8(ascii: ">")) { j += 1 }
                if j + 2 >= n { break }
                i = j + 3
                continue
            }
            let after: UInt8 = lt + 1 < n ? s[lt + 1] : 0
            guard isLetter(after) || after == UInt8(ascii: "/") || after == UInt8(ascii: "!") || after == UInt8(ascii: "?") else {
                take(lt..<lt + 1)
                i = lt + 1
                continue
            }
            // The closing ">" (one inside a quoted attribute value doesn't count).
            var end = lt + 1
            var quote: UInt8 = 0, last: UInt8 = 0
            while end < n {
                let b = s[end]
                if quote != 0 { if b == quote { quote = 0 } }
                else if b == UInt8(ascii: ">") { break }
                else {
                    if (b == UInt8(ascii: "\"") || b == UInt8(ascii: "'")) && last == UInt8(ascii: "=") { quote = b }
                    if !isSpace(b) { last = b }
                }
                end += 1
            }
            if end >= n { break }
            i = end + 1
            var p = lt + 1
            let closing = s[p] == UInt8(ascii: "/")
            if closing { p += 1 }
            var nameEnd = p
            while nameEnd < end && !isSpace(s[nameEnd]) && s[nameEnd] != UInt8(ascii: "/") { nameEnd += 1 }
            guard nameEnd - p <= 2 else { continue }
            switch String(decoding: s[p..<nameEnd].map(lower), as: UTF8.self) {
            case "a":
                close()
                if !closing { capture = .link(attribute(s, nameEnd..<end, "href")) }
            case "h3":
                close()
                if !closing { capture = .folder(toolbar: attribute(s, nameEnd..<end, "personal_toolbar_folder")?.lowercased() == "true") }
            case "dl":
                close()
                if !closing {
                    // Past any real nesting, only count, so a file of opening tags can't grow the stack.
                    if stack.count >= 256 { beyond += 1 }
                    else {
                        stack.append(path)
                        if let f = folder, !f.toolbar { path = c.enter(path, f.name) }
                    }
                    folder = nil
                } else if beyond > 0 { beyond -= 1 }
                else { path = stack.popLast() ?? [] }
            case "dt", "dd": close()
            default: break
            }
        }
        close()
    }

    /// The value of `name` among the attributes in `range`.
    private static func attribute(_ s: [UInt8], _ range: Range<Int>, _ name: String) -> String? {
        let want = Array(name.utf8)
        var i = range.lowerBound
        let end = range.upperBound
        while i < end {
            while i < end && (isSpace(s[i]) || s[i] == UInt8(ascii: "/")) { i += 1 }
            let start = i
            while i < end && !isSpace(s[i]) && s[i] != UInt8(ascii: "=") && s[i] != UInt8(ascii: "/") { i += 1 }
            let matches = i - start == want.count && s[start..<i].map(lower) == want
            var j = i
            while j < end && isSpace(s[j]) { j += 1 }
            var value = i..<i
            if j < end && s[j] == UInt8(ascii: "=") {
                j += 1
                while j < end && isSpace(s[j]) { j += 1 }
                if j < end && (s[j] == UInt8(ascii: "\"") || s[j] == UInt8(ascii: "'")) {
                    let q = s[j]
                    j += 1
                    let from = j
                    while j < end && s[j] != q { j += 1 }
                    value = from..<j
                    j = min(j + 1, end)
                } else {
                    let from = j
                    while j < end && !isSpace(s[j]) { j += 1 }
                    value = from..<j
                }
                i = j
            } else if i == start {
                i += 1
            }
            if matches {
                // Longer than any address is kept long enough to be refused, not cut into a different one.
                return decodeEntities(String(decoding: s[value].prefix(maxURL * 6), as: UTF8.self))
            }
        }
        return nil
    }

    private static func decodeEntities(_ s: String) -> String {
        guard s.contains("&") else { return s }
        let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " "]
        let u = Array(s.unicodeScalars)
        var out = String.UnicodeScalarView()
        var i = 0
        while i < u.count {
            if u[i] == "&", let semi = u[(i + 1)..<min(u.count, i + 10)].firstIndex(of: ";") {
                var body = String.UnicodeScalarView()
                body.append(contentsOf: u[(i + 1)..<semi])
                let e = String(body)
                var decoded = named[e]
                if e.hasPrefix("#") {
                    let hex = e.hasPrefix("#x") || e.hasPrefix("#X")
                    if let v = UInt32(e.dropFirst(hex ? 2 : 1), radix: hex ? 16 : 10), v > 0, let scalar = Unicode.Scalar(v) {
                        decoded = String(Character(scalar))
                    }
                }
                if let decoded {
                    out.append(contentsOf: decoded.unicodeScalars)
                    i = semi + 1
                    continue
                }
            }
            out.append(u[i])
            i += 1
        }
        return String(out)
    }
}
