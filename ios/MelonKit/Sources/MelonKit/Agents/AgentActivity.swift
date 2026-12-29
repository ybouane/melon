import Foundation
import Observation

/// One agent session as a Space's shell stream describes it (`agents.subscribeSpace`, then `agent.shell`): enough for
/// a badge and a "Jump back in" row without opening the thread.
public struct AgentThreadSummary: Codable, Hashable, Sendable, Identifiable {
    public var threadId: String
    public var spaceId: String
    public var provider: String
    public var title: String
    /// A request (a permission, a question, a plan) waits for the person.
    public var needsYou: Bool
    /// A turn settled since a client last had the thread open.
    public var unseen: Bool
    public var activeTurnId: String?
    public var turnStartedAt: Double?
    public var lastTurnStatus: String?
    public var updatedAt: Double
    /// Background tasks still running after the turn ended (nil = none).
    public var background: Int?

    public var id: String { threadId }

    public init(threadId: String, spaceId: String, provider: String = "claude", title: String = "", needsYou: Bool = false,
                unseen: Bool = false, activeTurnId: String? = nil, lastTurnStatus: String? = nil, updatedAt: Double = 0, background: Int? = nil) {
        self.threadId = threadId
        self.spaceId = spaceId
        self.provider = provider
        self.title = title
        self.needsYou = needsYou
        self.unseen = unseen
        self.activeTurnId = activeTurnId
        self.lastTurnStatus = lastTurnStatus
        self.updatedAt = updatedAt
        self.background = background
    }

    /// Lenient: a field that's missing or of another shape takes its default instead of dropping the summary.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadId = try c.decode(String.self, forKey: .threadId)
        spaceId = (try? c.decode(String.self, forKey: .spaceId)) ?? ""
        provider = (try? c.decode(String.self, forKey: .provider)) ?? "claude"
        title = (try? c.decode(String.self, forKey: .title)) ?? ""
        needsYou = (try? c.decode(Bool.self, forKey: .needsYou)) ?? false
        unseen = (try? c.decode(Bool.self, forKey: .unseen)) ?? false
        activeTurnId = try? c.decode(String.self, forKey: .activeTurnId)
        turnStartedAt = try? c.decode(Double.self, forKey: .turnStartedAt)
        lastTurnStatus = try? c.decode(String.self, forKey: .lastTurnStatus)
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
        background = (try? c.decode(Double.self, forKey: .background)).map { Int($0) }
    }

    /// Background work still runs: the agent isn't done though no turn is open.
    public var hasBackground: Bool { (background ?? 0) > 0 }
    /// Working: a turn runs, or background work it started still does.
    public var isRunning: Bool { activeTurnId != nil || hasBackground }

    public var status: AgentAmbient {
        if needsYou { return .needsYou }
        if isRunning { return .running }
        if unseen { return lastTurnStatus == "failed" ? .needsYou : .doneUnseen }
        return .idle
    }

    /// Worth surfacing: it needs you, it's working, or it finished something you haven't seen.
    public var hasNews: Bool { status != .idle }

    /// This session's badge (the desktop's standard).
    public var badge: AgentBadge {
        let attention: AgentBadge.Attention =
            needsYou ? .needsYou : unseen && activeTurnId == nil ? (lastTurnStatus == "failed" ? .failed : .done) : .none
        return AgentBadge(attention: attention, running: isRunning)
    }
}

/// The agent badge, the same as on the Mac (tabs, Spaces, the Dock): top-right, its colour says what happened — amber
/// waiting for you, red stopped with an error, green finished and not seen, white while it only works — and never the
/// Space's colour or the light/dark mode. Several sessions combine: the most urgent colour, and a spinner on it while
/// any still runs ("!" wins when one waits for you).
public struct AgentBadge: Equatable, Sendable {
    public enum Attention: Int, Comparable, Sendable {
        case none = 0, done, failed, needsYou
        public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
    }
    public var attention: Attention
    public var running: Bool
    public init(attention: Attention = .none, running: Bool = false) {
        self.attention = attention
        self.running = running
    }
    public var isEmpty: Bool { attention == .none && !running }
    public static func of<S: Sequence>(_ s: S) -> AgentBadge where S.Element == AgentThreadSummary {
        s.reduce(AgentBadge()) { b, t in
            let x = t.badge
            return AgentBadge(attention: max(b.attention, x.attention), running: b.running || x.running)
        }
    }
    /// Words for VoiceOver: "Working, finished", "Needs you".
    public var label: String? {
        var parts: [String] = []
        switch attention {
        case .needsYou: parts.append(L("Needs you"))
        case .failed: parts.append(L("Stopped with an error"))
        case .done: parts.append(L("Finished"))
        case .none: break
        }
        if running && attention != .needsYou { parts.insert(L("Working"), at: 0) }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
}

/// The desktop's agent badge states. A Space rolls its sessions up in this order: needs you, then working, then has
/// updates (an error a person hasn't seen counts as needing them).
public enum AgentAmbient: Int, Comparable, Sendable {
    case idle = 0, doneUnseen, running, needsYou
    public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }

    public static func rollup<S: Sequence>(_ s: S) -> AgentAmbient where S.Element == AgentThreadSummary {
        s.map(\.status).max() ?? .idle
    }
}

/// Agent sessions across Spaces, kept current while the app is up: each watched Space subscribes to its Core's shell
/// stream once and then follows `agent.shell` updates (resubscribing on a new link). Drives the Space switcher's
/// badges and the start page's agents.
@Observable @MainActor
public final class AgentActivity {
    public private(set) var bySpace: [String: [AgentThreadSummary]] = [:]
    @ObservationIgnored private var watchers: [String: Task<Void, Never>] = [:]

    public init() {}

    /// The badge for a Space.
    public func status(for spaceId: String) -> AgentAmbient { AgentAmbient.rollup(bySpace[spaceId] ?? []) }
    /// A Space's combined badge (the desktop's standard).
    public func badge(for spaceId: String) -> AgentBadge { AgentBadge.of(bySpace[spaceId] ?? []) }
    /// One session's badge (an agent tab's icon, as on the desktop's tabs); empty when no watched Space has it.
    public func badge(forThread threadId: String) -> AgentBadge {
        for list in bySpace.values { if let t = list.first(where: { $0.threadId == threadId }) { return t.badge } }
        return AgentBadge()
    }
    /// The app icon's number: sessions that wait for you or finished something not yet seen, in every Space.
    public var unreadCount: Int {
        bySpace.values.reduce(0) { n, list in n + list.filter { $0.badge.attention != .none }.count }
    }

    /// Sessions worth jumping back into, across Spaces: anything that needs you, is working or has news first, then
    /// the most recently active; at most `limit`.
    public func recent(limit: Int = 4, within: TimeInterval = 3 * 24 * 3600, now: Date = .now) -> [AgentThreadSummary] {
        Self.pick(bySpace.values.flatMap { $0 }, limit: limit, within: within, now: now)
    }

    nonisolated public static func pick(_ all: [AgentThreadSummary], limit: Int, within: TimeInterval, now: Date) -> [AgentThreadSummary] {
        let cutoff = (now.timeIntervalSince1970 - within) * 1000
        return all
            .filter { $0.hasNews || $0.updatedAt >= cutoff }
            .sorted { a, b in a.status != b.status ? a.status > b.status : a.updatedAt > b.updatedAt }
            .prefix(limit).map { $0 }
    }

    /// Follow a Space's sessions on its Core (no-op when already watching it).
    public func watch(spaceId: String, session: RemoteSession) {
        guard watchers[spaceId] == nil else { return }
        watchers[spaceId] = Task { [weak self] in
            let events = session.events()
            await self?.load(spaceId: spaceId, session: session)
            for await e in events {
                guard let self, !Task.isCancelled else { return }
                switch e.name {
                case "agent.shell":
                    guard let s = try? e.payload["summary"]?.decode(AgentThreadSummary.self) else { continue }
                    if s.spaceId == spaceId { self.upsert(s) }
                    // It moved to another Space: this one no longer lists it (nor counts it in its badge).
                    else if e.payload["movedFrom"]?.string == spaceId { self.remove(s.threadId, from: spaceId) }
                case "melon.resync", "melon.reconnected":
                    await self.load(spaceId: spaceId, session: session)
                default:
                    continue
                }
            }
        }
    }

    public func stopWatching(spaceId: String) {
        watchers.removeValue(forKey: spaceId)?.cancel()
    }

    /// The Spaces being followed.
    public var watchedSpaceIds: Set<String> { Set(watchers.keys) }

    /// A session's current title (what the desktop's agent tab follows), when a watched Space has it and it's named.
    public func title(forThread threadId: String) -> String? {
        for list in bySpace.values {
            if let s = list.first(where: { $0.threadId == threadId }) {
                let t = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
                return t.isEmpty ? nil : t
            }
        }
        return nil
    }

    /// A session the person just opened here: its news is read (the Core marks it seen too).
    public func markSeen(threadId: String) {
        for (space, list) in bySpace {
            guard let i = list.firstIndex(where: { $0.threadId == threadId }), list[i].unseen else { continue }
            bySpace[space]![i].unseen = false
        }
    }

    private func load(spaceId: String, session: RemoteSession) async {
        guard let r = try? await session.call("agents.subscribeSpace", ["spaceId": .string(spaceId)]),
              let threads = try? (r["threads"] ?? .array([])).decode([AgentThreadSummary].self) else { return }
        bySpace[spaceId] = threads
    }

    func remove(_ threadId: String, from spaceId: String) {
        guard bySpace[spaceId]?.contains(where: { $0.threadId == threadId }) == true else { return }
        bySpace[spaceId]?.removeAll { $0.threadId == threadId }
    }

    func upsert(_ s: AgentThreadSummary) {
        // A thread is in one Space: one that moved leaves the list of the Space it was in.
        for (space, list) in bySpace where space != s.spaceId && list.contains(where: { $0.threadId == s.threadId }) {
            bySpace[space] = list.filter { $0.threadId != s.threadId }
        }
        var list = bySpace[s.spaceId] ?? []
        if let i = list.firstIndex(where: { $0.threadId == s.threadId }) { list[i] = s } else { list.append(s) }
        bySpace[s.spaceId] = list
    }
}
