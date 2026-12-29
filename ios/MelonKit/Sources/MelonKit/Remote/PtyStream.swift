import Foundation
import Synchronization

/// What a terminal view hears from a `TerminalStream`.
public enum TerminalEvent: Sendable, Equatable {
    /// Live output, in order.
    case output(String)
    /// The view must start over from this text: the stream re-attached after a reconnect (or the desktop's terminal was
    /// restarted with the same session id) and this is the PTY's bounded scrollback now. Drop what was shown, feed this.
    case reset(String)
    /// The shell exited (`code` when known). No more events follow.
    case exited(Int?)
}

/// The full-reset sequence (RIS). `output()` emits it before a fresh scrollback after a re-attach, so a view that just
/// feeds `output()` into `TerminalEmulator` repaints correctly instead of duplicating history.
public let terminalResetSequence = "\u{1b}c"

/// A shared PTY on the environment, re-attached automatically after the link reconnects.
final class PtyStream: TerminalStream {
    private struct State {
        var id: String
        var cols: Int
        var rows: Int
        var scrollback: String
        var outputs: [UUID: AsyncStream<String>.Continuation] = [:]
        var events: [UUID: AsyncStream<TerminalEvent>.Continuation] = [:]
        var early: [TerminalEvent] = []        // before the first subscriber
        var earlyBytes = 0
        var hadSubscriber = false
        var reattaching = false
        var held: [(Int, StreamFrame)] = []    // frames that arrived while re-attaching
        var finished = false
    }

    let conn: RemoteConnection
    let spaceId: String
    let sid: String?
    let resizes: Bool
    private let state: Mutex<State>
    private let input: AsyncStream<String>.Continuation
    private let tasks = Mutex<[Task<Void, Never>]>([])
    private let reconnectToken = Mutex<UUID?>(nil)
    private let gapToken = Mutex<UUID?>(nil)
    private let streamToken = Mutex<UUID?>(nil)

    var id: String { state.withLock { $0.id } }
    var cols: Int { state.withLock { $0.cols } }
    var rows: Int { state.withLock { $0.rows } }
    var scrollback: String { state.withLock { $0.scrollback } }

    private init(conn: RemoteConnection, spaceId: String, sid: String?, resizes: Bool, session: JSON) {
        self.conn = conn
        self.spaceId = spaceId
        self.sid = sid
        self.resizes = resizes
        state = Mutex(State(id: session["id"]?.string ?? "", cols: session["cols"]?.int ?? 80, rows: session["rows"]?.int ?? 24,
                            scrollback: session["scrollback"]?.string ?? ""))
        let (stream, cont) = AsyncStream<String>.makeStream()
        input = cont
        let core = conn.core
        let writer = Task { [weak self] in
            for await text in stream {
                guard let id = self?.id else { return }
                await core.send(["t": "stream.data", "streamId": .string(id), "data": .string(text)])
            }
        }
        tasks.withLock { $0.append(writer) }
    }

    static func open(conn: RemoteConnection, spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> PtyStream {
        let (session, mark) = try await attachOrCreate(conn: conn, spaceId: spaceId, sid: sid, knownId: nil, cols: cols, rows: rows, resize: resize)
        let s = PtyStream(conn: conn, spaceId: spaceId, sid: sid, resizes: resize, session: session)
        s.claim(after: mark)
        s.watch()
        return s
    }

    /// Find the live PTY (by id, or by `sid` without resizing when asked), else create/re-attach by `sid`.
    static func attachOrCreate(conn: RemoteConnection, spaceId: String, sid: String?, knownId: String?, cols: Int, rows: Int,
                                       resize: Bool) async throws -> (JSON, Int) {
        func attach(_ id: String) async throws -> (JSON, Int) {
            var p: [String: JSON] = ["id": .string(id)]
            if resize { p["cols"] = .number(Double(cols)); p["rows"] = .number(Double(rows)) }
            return try await conn.callMarked("pty.attach", .object(p))
        }
        if let knownId {
            do { return try await attach(knownId) } catch MelonKitError.server(let code, _) where code != "permission_denied" || sid != nil {
                // Gone (the server restarted, the shell exited): fall through to the sid path. A Space-restricted device
                // (a grant) is refused an id the server no longer knows with permission_denied rather than not-found,
                // so with a sid that is also "gone"; `pty.create` below is still authorized against the Space.
            }
        } else if let sid, !resize {
            // Attach to the desktop's terminal as it is: find it by sid (when the Core lists sids) and don't resize it.
            if let list = try? await conn.call("pty.list", ["spaceId": .string(spaceId)]).array,
               let hit = list.first(where: { $0["sid"]?.string == sid && $0["alive"]?.bool != false }), let id = hit["id"]?.string,
               let r = try? await attach(id) {
                return r
            }
        }
        if knownId != nil, sid == nil { throw MelonKitError.server(code: "not_found", message: L("This terminal has ended.")) }
        var p: [String: JSON] = ["spaceId": .string(spaceId), "cols": .number(Double(cols)), "rows": .number(Double(rows))]
        if let sid { p["sid"] = .string(sid) }
        return try await conn.callMarked("pty.create", .object(p))
    }

    private func claim(after mark: Int) {
        let id = self.id
        let token = conn.hub.claim(id, after: mark) { [weak self] seq, frame in self?.frame(seq, frame) }
        streamToken.withLock { $0 = token }
    }

    private func releaseStream(_ id: String) {
        if let t = streamToken.withLock({ t in defer { t = nil }; return t }) { conn.hub.release(id, t) }
    }

    private func watch() {
        let token = conn.hub.onReconnect { [weak self] in
            guard let self else { return }
            let t = Task { await self.reattach() }
            self.tasks.withLock { $0.append(t) }
        }
        reconnectToken.withLock { $0 = token }
        // Flow control skipped this terminal's output (`stream.gap`): re-attach and repaint from its scrollback.
        let gap = conn.hub.onGap { [weak self] streamId in
            guard let self, streamId == self.id else { return }
            let t = Task { await self.reattach() }
            self.tasks.withLock { $0.append(t) }
        }
        gapToken.withLock { $0 = gap }
        let events = conn.events()
        let t = Task { [weak self] in
            for await e in events {
                guard let self else { return }
                if e.name == "pty.exited", e.payload["id"]?.string == self.id {
                    self.finish(code: e.payload["exitCode"]?.int)
                    return
                }
            }
        }
        tasks.withLock { $0.append(t) }
    }

    private func frame(_ seq: Int, _ f: StreamFrame) {
        let deliver: Bool = state.withLock { s in
            if s.reattaching { s.held.append((seq, f)); return false }
            return true
        }
        guard deliver else { return }
        switch f {
        case .data(let d): publish(.output(d))
        case .close: finish(code: nil)
        }
    }

    /// Size the shared PTY to this view and repaint from its scrollback at the new size (the shell rewraps for it).
    func refitPty(cols: Int, rows: Int) async {
        let changed = state.withLock { s -> Bool in
            guard s.cols != cols || s.rows != rows, !s.finished else { return false }
            s.cols = cols
            s.rows = rows
            return true
        }
        if changed { await reattach(resize: true) }
    }

    /// Another client resized the PTY: repaint from its scrollback at that size, without resizing it back.
    func followPty() async { await reattach(resize: false) }

    /// After a reconnect or a `stream.gap`: attach again, replace the scrollback, and tell views to repaint from it.
    private func reattach(resize: Bool? = nil) async {
        let (oldId, cols, rows, done) = state.withLock { s -> (String, Int, Int, Bool) in
            s.reattaching = true
            s.held = []
            return (s.id, s.cols, s.rows, s.finished)
        }
        guard !done else { return }
        do {
            let (session, mark) = try await Self.attachOrCreate(conn: conn, spaceId: spaceId, sid: sid, knownId: oldId, cols: cols,
                                                                 rows: rows, resize: resize ?? resizes)
            let newId = session["id"]?.string ?? oldId
            let sb = session["scrollback"]?.string ?? ""
            if newId != oldId {
                releaseStream(oldId)
                state.withLock { $0.id = newId }
                claim(after: mark)
            }
            let held: [(Int, StreamFrame)] = state.withLock { s in
                s.scrollback = sb
                s.cols = session["cols"]?.int ?? s.cols
                s.rows = session["rows"]?.int ?? s.rows
                s.reattaching = false
                defer { s.held = [] }
                return s.held
            }
            publish(.reset(sb))
            for (seq, f) in held where seq > mark { frame(seq, f) }
        } catch {
            state.withLock { $0.reattaching = false }
            if case MelonKitError.server = error { finish(code: nil) }   // the terminal is gone for good
        }
    }

    private func publish(_ e: TerminalEvent) {
        let (outs, evs) = state.withLock { s -> ([AsyncStream<String>.Continuation], [AsyncStream<TerminalEvent>.Continuation]) in
            if !s.hadSubscriber {
                s.early.append(e)
                if case .output(let d) = e { s.earlyBytes += d.utf8.count }
                while s.earlyBytes > 1 << 20, !s.early.isEmpty {
                    if case .output(let d) = s.early.removeFirst() { s.earlyBytes -= d.utf8.count }
                }
            }
            return (Array(s.outputs.values), Array(s.events.values))
        }
        for c in evs { c.yield(e) }
        switch e {
        case .output(let d): for c in outs { c.yield(d) }
        case .reset(let sb): for c in outs { c.yield(terminalResetSequence + sb) }
        case .exited: for c in outs { c.finish() }
        }
        if case .exited = e { for c in evs { c.finish() } }
    }

    private func finish(code: Int?) {
        let first = state.withLock { s in defer { s.finished = true }; return !s.finished }
        guard first else { return }
        publish(.exited(code))
        cleanup()
    }

    private func cleanup() {
        releaseStream(id)
        if let t = reconnectToken.withLock({ $0 }) { conn.hub.removeReconnect(t) }
        if let t = gapToken.withLock({ $0 }) { conn.hub.removeGap(t) }
        input.finish()
        let ts = tasks.withLock { t in defer { t = [] }; return t }
        for t in ts { t.cancel() }
    }

    // MARK: TerminalStream

    func output() -> AsyncStream<String> {
        let (stream, cont) = AsyncStream<String>.makeStream(bufferingPolicy: .unbounded)
        let key = UUID()
        let (early, done) = state.withLock { s -> ([TerminalEvent], Bool) in
            s.outputs[key] = cont
            defer { s.hadSubscriber = true; s.early = []; s.earlyBytes = 0 }
            return (s.hadSubscriber ? [] : s.early, s.finished)
        }
        for e in early {
            switch e {
            case .output(let d): cont.yield(d)
            case .reset(let sb): cont.yield(terminalResetSequence + sb)
            case .exited: cont.finish()
            }
        }
        if done { cont.finish() }
        cont.onTermination = { [weak self] _ in _ = self?.state.withLock { $0.outputs.removeValue(forKey: key) } }
        return stream
    }

    func terminalEvents() -> AsyncStream<TerminalEvent> {
        let (stream, cont) = AsyncStream<TerminalEvent>.makeStream(bufferingPolicy: .unbounded)
        let key = UUID()
        let (early, done) = state.withLock { s -> ([TerminalEvent], Bool) in
            s.events[key] = cont
            defer { s.hadSubscriber = true; s.early = []; s.earlyBytes = 0 }
            return (s.hadSubscriber ? [] : s.early, s.finished)
        }
        for e in early { cont.yield(e) }
        if done { cont.finish() }
        cont.onTermination = { [weak self] _ in _ = self?.state.withLock { $0.events.removeValue(forKey: key) } }
        return stream
    }

    func send(_ text: String) {
        guard !text.isEmpty else { return }
        input.yield(text)
    }

    func resize(cols: Int, rows: Int) async {
        let id = state.withLock { s -> String in s.cols = cols; s.rows = rows; return s.id }
        _ = try? await conn.call("pty.resize", ["id": .string(id), "cols": .number(Double(cols)), "rows": .number(Double(rows))])
    }

    /// Detach this view. The PTY keeps running on the computer (the desktop shows the same session).
    func close() {
        let first = state.withLock { s in defer { s.finished = true }; return !s.finished }
        guard first else { return }
        let (outs, evs) = state.withLock { s in (Array(s.outputs.values), Array(s.events.values)) }
        for c in outs { c.finish() }
        for c in evs { c.finish() }
        cleanup()
    }
}

public extension TerminalStream {
    /// Make the shared PTY this view's size, and replay its scrollback at that size (a `.reset` event follows).
    /// Other conformers just resize.
    func refit(cols: Int, rows: Int) async {
        if let pty = self as? PtyStream { await pty.refitPty(cols: cols, rows: rows) } else { await resize(cols: cols, rows: rows) }
    }

    /// Another client resized the PTY (`pty.resized`): replay the scrollback at its new size, leaving the size alone.
    func follow() async {
        if let pty = self as? PtyStream { await pty.followPty() }
    }
}
