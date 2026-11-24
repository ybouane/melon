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

    public var id: String { threadId }

    public init(threadId: String, spaceId: String, provider: String = "claude", title: String = "", needsYou: Bool = false,
                unseen: Bool = false, activeTurnId: String? = nil, lastTurnStatus: String? = nil, updatedAt: Double = 0) {
        self.threadId = threadId
        self.spaceId = spaceId
        self.provider = provider
        self.title = title
        self.needsYou = needsYou
        self.unseen = unseen
        self.activeTurnId = activeTurnId
        self.lastTurnStatus = lastTurnStatus
        self.updatedAt = updatedAt
    }

    public var status: AgentAmbient {
        if needsYou { return .needsYou }
        if activeTurnId != nil { return .running }
        if unseen { return lastTurnStatus == "failed" ? .needsYou : .doneUnseen }
        return .idle
    }

    /// Worth surfacing: it needs you, it's working, or it finished something you haven't seen.
    public var hasNews: Bool { status != .idle }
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
                    guard let s = try? e.payload["summary"]?.decode(AgentThreadSummary.self), s.spaceId == spaceId else { continue }
                    self.upsert(s)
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

    func upsert(_ s: AgentThreadSummary) {
        var list = bySpace[s.spaceId] ?? []
        if let i = list.firstIndex(where: { $0.threadId == s.threadId }) { list[i] = s } else { list.append(s) }
        bySpace[s.spaceId] = list
    }
}
