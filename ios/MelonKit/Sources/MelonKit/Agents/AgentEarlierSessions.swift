import Foundation

/// A Claude Code or Codex session started outside Melon, on the Space's computer (`agents.searchSessions`): what the
/// desktop's "Earlier sessions" list shows, so the phone can carry one on too.
public struct EarlierSession: Codable, Hashable, Sendable, Identifiable {
    public var provider: String
    public var sessionId: String
    public var cwd: String
    public var title: String
    public var model: String?
    public var startedAt: Double
    public var updatedAt: Double
    public var messageCount: Int
    public var partial: Bool?
    /// The Melon session already linked to it.
    public var runId: String?
    /// The app that ran it ("Claude Code", "Codex app", "VS Code", …).
    public var sourceLabel: String?
    public var firstPrompt: String?
    /// The folder it ran in, short.
    public var folder: String?
    public var inSpace: Bool?
    /// Its folder no longer exists.
    public var missing: Bool?
    /// Already open in another Space (that Space's name).
    public var openIn: String?
    public var availability: Availability?

    public struct Availability: Codable, Hashable, Sendable {
        public var state: String
        public var label: String
    }

    public var id: String { "\(provider):\(sessionId)" }

    public init(provider: String, sessionId: String, cwd: String, title: String, startedAt: Double = 0, updatedAt: Double = 0,
                messageCount: Int = 0, folder: String? = nil, inSpace: Bool? = nil, missing: Bool? = nil, openIn: String? = nil,
                availability: Availability? = nil, sourceLabel: String? = nil) {
        self.provider = provider
        self.sessionId = sessionId
        self.cwd = cwd
        self.title = title
        self.startedAt = startedAt
        self.updatedAt = updatedAt
        self.messageCount = messageCount
        self.folder = folder
        self.inSpace = inSpace
        self.missing = missing
        self.openIn = openIn
        self.availability = availability
        self.sourceLabel = sourceLabel
    }

    /// What tapping it does (the desktop's `rowAction`). Claude Code finds a session by the folder it ran in, so one
    /// whose folder is gone can't be carried on; Codex can carry on in the Space's folder instead. One open in another
    /// Space stays there.
    public enum Action: Equatable, Sendable {
        case pick
        case moveToSpace(folder: String)
        case blocked(short: String, reason: String)
    }

    public var action: Action {
        if let openIn { return .blocked(short: L("Open in {openIn}", ["openIn": openIn]), reason: L("Already open in {openIn}. Carry it on there.", ["openIn": openIn])) }
        if missing == true {
            let f = folder ?? cwd
            if provider == "codex" { return .moveToSpace(folder: f) }
            return .blocked(short: L("Folder gone"), reason: L("{f} no longer exists, and Claude Code can only carry on a session in the folder it ran in.", ["f": f]))
        }
        return .pick
    }

    /// "Running in Claude Code · Terminal" / "Open in Codex app": another program has it now (picking it up still
    /// works: Melon follows it and queues a message until it's free).
    public var heldText: String? {
        guard let a = availability else { return nil }
        return "\(a.state == "running_external" ? "Running in" : "Open in") \(a.label)"
    }

    /// The folder to name: only when it ran outside the Space's folder.
    public var otherFolder: String? { inSpace == false ? (folder ?? cwd) : nil }

    /// "Claude Code · 12 messages".
    public var detail: String {
        let source = sourceLabel ?? (provider == "codex" ? "Codex" : "Claude Code")
        let n = "\(messageCount)\(partial == true ? "+" : "") message\(messageCount == 1 && partial != true ? "" : "s")"
        return "\(source) · \(n)"
    }
}

public struct EarlierSessionPage: Sendable {
    public var sessions: [EarlierSession]
    public var hasMore: Bool
}

public extension RemoteSession {
    /// A page of this Space folder's earlier sessions, searched by the Core. An older Core without search gives its
    /// whole list, filtered here.
    func earlierSessions(spaceId: String, query: String, offset: Int, limit: Int = 20) async throws -> EarlierSessionPage {
        var p: [String: JSON] = ["spaceId": .string(spaceId), "scope": "space", "offset": .number(Double(offset)), "limit": .number(Double(limit))]
        if !query.isEmpty { p["query"] = .string(query) }
        do {
            let r = try await call("agents.searchSessions", .object(p))
            return EarlierSessionPage(sessions: try (r["sessions"] ?? .array([])).decode([EarlierSession].self), hasMore: r["hasMore"]?.bool ?? false)
        } catch where "\(error.localizedDescription)".contains("no handler for method") {
            guard offset == 0 else { return EarlierSessionPage(sessions: [], hasMore: false) }
            let all = try await call("agents.nativeSessions", ["spaceId": .string(spaceId)]).decode([EarlierSession].self)
            return EarlierSessionPage(sessions: EarlierSessionSearch.filter(all, query: query), hasMore: false)
        }
    }

    /// Carry an earlier session on in Melon: the Melon session it now is (the existing one if it was picked up before).
    func importEarlierSession(spaceId: String, _ s: EarlierSession, inSpaceFolder: Bool = false) async throws -> String {
        var p: [String: JSON] = ["spaceId": .string(spaceId), "provider": .string(s.provider), "sessionId": .string(s.sessionId)]
        if inSpaceFolder { p["inSpaceFolder"] = .bool(true) }
        let r = try await call("agents.importSession", .object(p))
        guard let id = r["runId"]?.string else { throw MelonKitError.server(code: "agent", message: L("That session couldn't be opened.")) }
        return id
    }
}

public enum EarlierSessionSearch {
    /// An older Core's list, searched here like the Core does: every word in the title, folder or provider; sessions
    /// already open in Melon left out (they're in Recent).
    public static func filter(_ all: [EarlierSession], query: String) -> [EarlierSession] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        return all.filter { s in
            guard s.runId == nil else { return false }
            let hay = "\(s.title)\n\(s.cwd)\n\(s.provider)".lowercased()
            return words.allSatisfy { hay.contains($0) }
        }
    }
}
