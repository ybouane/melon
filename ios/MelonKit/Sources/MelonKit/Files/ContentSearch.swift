import Foundation

/// What to look for inside files (`search.grep`), with the filters as they are typed.
public struct FsGrepOptions: Hashable, Sendable {
    public var caseSensitive = false
    public var word = false
    public var regex = false
    /// Also search what .gitignore leaves out.
    public var ignored = false
    /// Extensions picked from the folder's types, without the dot.
    public var types: Set<String> = []
    /// Folders, names or globs to search in, or to leave out: "src, *.json".
    public var include = ""
    public var exclude = ""

    public init() {}

    /// "src, *.json" → ["src", "*.json"]. A `{a,b}` glob keeps its commas.
    public static func split(_ text: String) -> [String] {
        var out: [String] = []
        var current = ""
        var braces = 0
        for c in text {
            if c == "{" { braces += 1 }
            if c == "}" { braces = max(0, braces - 1) }
            if c == ",", braces == 0 { out.append(current); current = "" } else { current.append(c) }
        }
        out.append(current)
        return out.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    public var included: [String] { types.sorted().map { ".\($0)" } + Self.split(include) }
    public var excluded: [String] { Self.split(exclude) }
}

/// The matching lines `search.grep` has found since the last time it was asked.
public struct FsGrepState: Decodable, Sendable {
    public struct Match: Decodable, Hashable, Sendable {
        public var path: String
        public var line: Int
        public var column: Int
        /// The line, or the part of a long one around its first match.
        public var text: String
        /// Where the matches are in `text`, as [start, end) in UTF-16.
        public var ranges: [[Int]]

        public init(path: String, line: Int, column: Int, text: String, ranges: [[Int]]) {
            (self.path, self.line, self.column, self.text, self.ranges) = (path, line, column, text, ranges)
        }
    }
    public var matches: [Match]
    public var total: Int
    public var files: Int
    public var done: Bool
    public var truncated: Bool
    public var error: String?

    /// A search that couldn't run.
    public init(failed message: String) {
        (matches, total, files, done, truncated, error) = ([], 0, 0, true, false, message)
    }
}

/// The matches of one file.
public struct FsGrepFile: Identifiable, Sendable {
    public var path: String
    public var matches: [FsGrepState.Match]
    public var id: String { path }

    /// `more` added to their files, in the order found.
    public static func add(_ more: [FsGrepState.Match], to files: inout [FsGrepFile]) {
        guard !more.isEmpty else { return }
        var at: [String: Int] = [:]
        for (i, f) in files.enumerated() { at[f.path] = i }
        for m in more {
            if let i = at[m.path] {
                files[i].matches.append(m)
            } else {
                at[m.path] = files.count
                files.append(FsGrepFile(path: m.path, matches: [m]))
            }
        }
    }
}

public struct FsFileType: Decodable, Hashable, Sendable {
    public var ext: String
    public var count: Int
}

public extension RemoteSession {
    /// Lines below `dir` matching `query`: ask again with the same `id` and the number already held until `done`.
    func searchGrep(spaceId: String, dir: String, query: String, options o: FsGrepOptions, id: String, from: Int) async throws -> FsGrepState {
        try await call("search.grep", [
            "spaceId": .string(spaceId), "dir": .string(dir.isEmpty ? "." : dir), "id": .string(id), "query": .string(query),
            "regex": .bool(o.regex), "caseSensitive": .bool(o.caseSensitive), "word": .bool(o.word), "ignored": .bool(o.ignored),
            "include": .array(o.included.map { .string($0) }), "exclude": .array(o.excluded.map { .string($0) }),
            "from": .number(Double(from)),
        ]).decode(FsGrepState.self)
    }

    func searchGrepStop(spaceId: String, id: String) async {
        _ = try? await call("search.grep", ["spaceId": .string(spaceId), "dir": ".", "query": "", "id": .string(id), "cancel": true])
    }

    /// The extensions of the files under `dir`, the commonest first.
    func searchTypes(spaceId: String, dir: String) async throws -> [FsFileType] {
        try await call("search.types", ["spaceId": .string(spaceId), "dir": .string(dir.isEmpty ? "." : dir)]).decode([FsFileType].self)
    }
}
