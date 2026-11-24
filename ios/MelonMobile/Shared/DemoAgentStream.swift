import Foundation
import MelonKit

/// `MELON_DEMO_AGENT=stream`: an agent that never stops talking, at a high rate, for measuring how the conversation
/// keeps up (and that it follows new output). Each turn streams a long Markdown reply in small `item.append` frames
/// (`MELON_DEMO_STREAM_HZ` frames a second, default 60, `MELON_DEMO_STREAM_CHARS` characters each, default 4), runs a
/// command between replies, then settles, and a new turn starts. A message sent from the composer ends the turn and
/// starts the next one with it, as a real Core would once the turn is done.
nonisolated final class DemoAgentStream: @unchecked Sendable {
    static let shared = DemoAgentStream()

    private let lock = NSLock()
    private var conts: [UUID: AsyncStream<RemoteEvent>.Continuation] = [:]
    private var task: Task<Void, Never>?
    private var inbox: [String] = []
    private var seq = 100

    static var hz: Double { Double(ProcessInfo.processInfo.environment["MELON_DEMO_STREAM_HZ"] ?? "") ?? 60 }
    static var charsPerFrame: Int { Int(ProcessInfo.processInfo.environment["MELON_DEMO_STREAM_CHARS"] ?? "") ?? 4 }

    static let thread = "r-t1"

    /// The snapshot: a settled turn and a running one that has only its prompt so far.
    static func snapshot() -> JSON {
        let n = DemoAgentScenes.now()
        let ord = DemoAgentScenes.Ord()
        let (t1, i1) = DemoAgentScenes.settled(ord, start: n - 3_600_000)
        let ask = "Walk me through how the sync queue works, in detail."
        let t2 = DemoAgentScenes.turn(2, ask, status: "running", start: n - 2000)
        let o2 = DemoAgentScenes.Ord()
        o2.n = 0
        let i2 = [DemoAgentScenes.item(o2, "t2", "t2-u", "user_message", ["text": .string(ask)])]
        return DemoAgentScenes.snapshot(seq: 100, thread: DemoAgentScenes.thread(["availability": "melon", "sub": "turn_running", "checkedAt": 0], extra: ["activeTurnId": "t2"]),
                                        turns: [t1, t2], items: i1 + i2, live: ["phase": "streaming", "since": .number(n - 2000)])
    }

    func events() -> AsyncStream<RemoteEvent> {
        AsyncStream { cont in
            let id = UUID()
            lock.withLock {
                conts[id] = cont
                if task == nil { task = Task { await self.run() } }
            }
            cont.onTermination = { [weak self] _ in self?.lock.withLock { _ = self?.conts.removeValue(forKey: id) } }
        }
    }

    /// A message sent from the composer (the next turn starts with it).
    func dispatch(_ text: String) { lock.withLock { inbox.append(text) } }

    private func emit(_ name: String, _ payload: [String: JSON]) {
        let all = lock.withLock { Array(conts.values) }
        for c in all { c.yield(RemoteEvent(name: name, payload: .object(payload), seq: 0)) }
    }

    private func committed(_ body: [String: JSON]) {
        let s = lock.withLock { seq += 1; return seq }
        var o = body
        o["seq"] = .number(Double(s)); o["eventId"] = .string("e\(s)"); o["threadId"] = .string(Self.thread); o["at"] = .number(DemoAgentScenes.now())
        emit("agent.thread", ["threadId": .string(Self.thread), "seq": .number(Double(s)), "event": .object(o)])
    }

    private func live(_ frame: [String: JSON]) {
        emit("agent.live", ["threadId": .string(Self.thread), "frame": .object(frame)])
    }

    private func upsert(_ item: JSON) { committed(["type": "item.upserted", "item": item]) }

    private func takeMessage() -> String? { lock.withLock { inbox.isEmpty ? nil : inbox.removeFirst() } }

    private func run() async {
        try? await Task.sleep(for: .milliseconds(1200))
        var turn = 2
        let ord = DemoAgentScenes.Ord()
        ord.n = 1
        let frame = Duration.seconds(1 / max(1, Self.hz))
        while !Task.isCancelled {
            let tid = "t\(turn)"
            var cut = false
            segments: for seg in 0..<3 {
                // The reply, a few characters a frame.
                let aid = "\(tid)-a\(seg)"
                let text = Self.reply(turn: turn, segment: seg)
                upsert(DemoAgentScenes.item(ord, tid, aid, "assistant_message", status: "running", streaming: true, ["text": ""]))
                let units = Array(text.utf16)
                var at = 0
                while at < units.count {
                    if Task.isCancelled { return }
                    let end = min(units.count, at + Self.charsPerFrame)
                    live(["type": "item.append", "itemId": .string(aid), "from": .number(Double(at)), "kind": "text",
                          "text": .string(String(decoding: units[at..<end], as: UTF16.self))])
                    at = end
                    try? await Task.sleep(for: frame)
                    if lock.withLock({ !inbox.isEmpty }) { cut = true; break }
                }
                let sent = String(decoding: units[0..<at], as: UTF16.self)
                upsert(DemoAgentScenes.item(ord, tid, aid, "assistant_message", ["text": .string(sent)]))
                if cut { break segments }
                // Then a command, between replies.
                let cid = "\(tid)-c\(seg)"
                let start = DemoAgentScenes.now()
                upsert(DemoAgentScenes.item(ord, tid, cid, "command_execution", status: "running", start: start,
                                            ["tool": "Bash", "command": .string("npm test -- src/sync/part\(seg)"), "cwd": "/Users/me/melon"]))
                try? await Task.sleep(for: .milliseconds(900))
                upsert(DemoAgentScenes.item(ord, tid, cid, "command_execution", start: start, end: DemoAgentScenes.now(),
                                            ["tool": "Bash", "command": .string("npm test -- src/sync/part\(seg)"), "exitCode": 0, "durationMs": 900,
                                             "output": "\u{1B}[32m✓\u{1B}[39m 12 passed"]))
            }
            // The turn settles; the next one starts (with a sent message, else a canned one).
            committed(["type": "turn.upserted", "turn": DemoAgentScenes.turn(turn, "", status: "completed", start: DemoAgentScenes.now() - 30_000, end: DemoAgentScenes.now())])
            committed(["type": "thread.upserted", "thread": ["activeTurnId": .null, "lastTurnStatus": "completed"]])
            live(["type": "thread.live", "live": .null])
            var sentAsk = takeMessage()
            if sentAsk == nil { try? await Task.sleep(for: .milliseconds(1500)); sentAsk = takeMessage() }
            let ask = sentAsk ?? "Next: step \(turn) of the sync walkthrough."
            turn += 1
            let ntid = "t\(turn)"
            committed(["type": "turn.upserted", "turn": DemoAgentScenes.turn(turn, ask, status: "running", start: DemoAgentScenes.now())])
            committed(["type": "thread.upserted", "thread": ["activeTurnId": .string(ntid)]])
            upsert(DemoAgentScenes.item(ord, ntid, "\(ntid)-u", "user_message", ["text": .string(ask)]))
            live(["type": "thread.live", "live": ["phase": "streaming", "since": .number(DemoAgentScenes.now())]])
            try? await Task.sleep(for: .milliseconds(500))
        }
    }

    static func reply(turn: Int, segment: Int) -> String {
        let topics = ["the outbox", "the merge step", "conflict handling", "the cursor", "retries"]
        let t = topics[(turn + segment) % topics.count]
        return """
        ## \(t.prefix(1).uppercased() + t.dropFirst()) (step \(turn).\(segment + 1))

        Here is how **\(t)** fits in. Every change lands in a local journal first, so nothing waits on the network, and the journal is replayed in order once the link is back. That keeps the phone responsive and makes a dropped connection harmless: the same record is sent again with the same id, and the server's receipt answers the first result instead of applying it twice.

        - Records are keyed by `(collection, id)` and carry a version.
        - A newer version always wins; equal versions keep the server's copy.
        - Tombstones stay for 30 days so a device that was away still learns about deletes.

        ```swift
        func apply(_ r: Record) {
            guard r.version > (store[r.key]?.version ?? -1) else { return }
            store[r.key] = r
        }
        ```

        > The important part is that every step is idempotent, so retrying is always safe.

        After that, the cursor moves past what was applied, and the next pull starts there. If the server says the cursor is too old, the client starts over from a snapshot, which is slower but always correct.
        """
    }
}
