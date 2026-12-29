import Foundation

/// A conversation as this phone last saw it, so opening it again shows it at once while the Core catches it up
/// (`agents.subscribe` with the cached seq answers with only what changed). Kept as the Core sent it: the last snapshot
/// and the events after it, one file per environment and thread in Caches (the system may clear it; it's only a head
/// start). Older pages loaded by scrolling up aren't kept; they page in again.
public struct AgentThreadCache: Sendable {
    /// More events than this since the snapshot: the file stops being worth keeping until the next snapshot.
    /// (Replaying them happens on the main thread before the cached conversation shows: 1500 made a busy conversation
    /// open on a blank screen for seconds. Past this, the next open asks for a small fresh snapshot instead.)
    static let maxEvents = 250

    public var snapshot: JSON
    public var events: [JSON]

    static var directory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("agent-threads", isDirectory: true)
    }

    static func file(environmentId: String, threadId: String) -> URL {
        let safe = { (s: String) in String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" }.prefix(80)) }
        return directory.appendingPathComponent(L("{value}-{value2}.json", ["value": safe(environmentId), "value2": safe(threadId)]))
    }

    /// What was cached, or nil (none, unreadable, or a shape this build doesn't know).
    static func load(environmentId: String, threadId: String) async -> AgentThreadCache? {
        let url = file(environmentId: environmentId, threadId: threadId)
        return await Task.detached(priority: .userInitiated) {
            guard let data = try? Data(contentsOf: url), let j = try? JSONDecoder().decode(JSON.self, from: data),
                  j["v"]?.int == 1, let snap = j["snapshot"], snap["kind"]?.string == "snapshot" else { return nil }
            return AgentThreadCache(snapshot: snap, events: j["events"]?.array ?? [])
        }.value
    }

    static func save(_ c: AgentThreadCache, environmentId: String, threadId: String) {
        let url = file(environmentId: environmentId, threadId: threadId)
        let body: JSON = ["v": 1, "snapshot": c.snapshot, "events": .array(c.events)]
        Task.detached(priority: .utility) {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            if let data = try? JSONEncoder().encode(body) { try? data.write(to: url, options: .atomic) }
        }
    }

    static func remove(environmentId: String, threadId: String) {
        let url = file(environmentId: environmentId, threadId: threadId)
        Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: url) }
    }

    /// The snapshot as it's restored: no live phase (whatever ran then may have ended) and no draft (it syncs itself).
    var restorable: AgentSubscribeResult? {
        guard case .object(var o) = snapshot else { return nil }
        o["live"] = .null
        o["draft"] = nil
        return AgentSubscribeResult(json: .object(o))
    }
}
