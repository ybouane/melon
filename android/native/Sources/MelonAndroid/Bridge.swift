import CBridge
import Foundation
import MelonKit
import Observation

// The trial's commands: pair, stream a terminal, stream an agent thread. MelonKit does the work; this shapes it for
// Compose. Everything runs on the MainActor, which the app's UI thread drains (melon_install_main_loop).

struct Command: Decodable {
    var cmd: String
    var link: String?
    var text: String?
    var cols: Int?
    var rows: Int?
}

func emit(_ kind: String, _ data: Data) {
    data.withUnsafeBytes { melon_host_event(kind, $0.bindMemory(to: UInt8.self).baseAddress, Int32($0.count)) }
}

func emit(_ kind: String, json: [String: Any]) {
    emit(kind, (try? JSONSerialization.data(withJSONObject: json)) ?? Data("{}".utf8))
}

@MainActor final class Bridge {
    static let shared = Bridge()

    private var services: MelonServices!
    private var session: RemoteSession?
    private var spaceId: String?
    private var terminal: TerminalStream?
    private var emulator: TerminalEmulator?
    private var frameDue = false
    private var thread: AgentThreadClient?
    private var rowsDue = false
    private var sentRows: [String: Int] = [:]
    private var sentOrder: [String] = []

    func start() {
        services = MelonServices()
    }

    func run(_ c: Command) async {
        do { try await handle(c) } catch { emit("error", json: ["message": "\(c.cmd): \(error.localizedDescription)"]) }
    }

    private func handle(_ c: Command) async throws {
        switch c.cmd {
        case "pair":
            let clock = ContinuousClock(), began = clock.now
            let server = try await services.environments.pair(url: c.link ?? "") { progress in emit("status", json: ["text": "\(progress)"]) }
            let session = try await services.environments.session(environmentId: server.id)
            self.session = session
            let spaces = try await session.call("spaces.list", .object([:]))
            spaceId = spaces.array?.first?["id"]?.string
            emit("paired", json: ["server": server.name, "space": spaceId ?? "", "ms": Int((clock.now - began) / .milliseconds(1))])
        case "terminal":
            try await openTerminal(cols: c.cols ?? 60, rows: c.rows ?? 40)
        case "input":
            terminal?.send(c.text ?? "")
        case "agent":   // the mock agent on the paired server
            guard let session, let spaceId else { throw MelonKitError.offline("Not paired") }
            let run = try await session.call("agents.start", ["spaceId": .string(spaceId), "model": "mock",
                                                              "request": ["cwd": ".", "prompt": .string(c.text ?? "hello"), "extra": ["permissionMode": "auto"]]])
            await follow(AgentThreadClient(session: session, threadId: run["id"]?.string ?? ""))
        case "demoAgent":   // iOS's never-ending demo stream
            await follow(AgentThreadClient(session: StreamSession(), threadId: DemoAgentStream.thread))
        case "dispatch":
            _ = try await thread?.dispatch(c.text ?? "", mode: "auto", followUp: "queue")
        default:
            emit("error", json: ["message": "unknown command \(c.cmd)"])
        }
    }

    // MARK: Terminal

    private func openTerminal(cols: Int, rows: Int) async throws {
        guard let session, let spaceId else { throw MelonKitError.offline("Not paired") }
        let term = try await session.terminal(spaceId: spaceId, sid: "phone-android", cols: cols, rows: rows, resize: true)
        let screen = TerminalEmulator(cols: cols, rows: rows)
        screen.onResponse = { [weak term] in term?.send($0) }
        terminal = term
        emulator = screen
        screen.replay(term.scrollback)
        frameSoon()
        let events = term.terminalEvents()
        Task { @MainActor in
            for await event in events {
                switch event {
                case .output(let text): screen.feed(text)
                case .reset(let text): screen.reset(); screen.replay(text)
                case .exited: emit("status", json: ["text": "The shell exited"])
                }
                self.frameSoon()
            }
        }
    }

    /// At most one frame per display refresh, however fast the output comes.
    private func frameSoon() {
        guard !frameDue else { return }
        frameDue = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(16))
            self.frameDue = false
            self.sendFrame()
        }
    }

    private func sendFrame() {
        guard let s = emulator else { return }
        var out = Data(capacity: 9 + s.cols * s.rows * 13)
        func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.bigEndian) { out.append(contentsOf: $0) } }
        func argb(_ c: TerminalEmulator.Color) -> UInt32 {
            switch c {
            case .default: return 0
            case .rgb(let r, let g, let b): return 0xFF00_0000 | UInt32(r) << 16 | UInt32(g) << 8 | UInt32(b)
            case .indexed(let i):
                let (r, g, b) = TerminalEmulator.rgb(forIndex: i)
                return 0xFF00_0000 | UInt32(r) << 16 | UInt32(g) << 8 | UInt32(b)
            }
        }
        put(UInt16(s.cols)); put(UInt16(s.rows)); put(UInt16(s.cursorRow)); put(UInt16(s.cursorCol))
        out.append(s.cursorVisible ? 1 : 0)
        for y in 0..<s.rows {
            let row = s.row(y)
            for x in 0..<s.cols {
                let cell = x < row.count ? row[x] : TerminalEmulator.Cell()
                put(cell.width == 0 ? UInt32.max : cell.scalar)
                put(argb(cell.fg)); put(argb(cell.bg))
                out.append(UInt8(truncatingIfNeeded: cell.attributes.rawValue))
            }
        }
        emit("frame", out)
    }

    // MARK: Agent thread (the rows iOS shows: AgentPresentation.timeline)

    private func follow(_ client: AgentThreadClient) async {
        thread?.stop()
        thread = client
        sentRows = [:]
        sentOrder = []
        await client.start()
        observe()
    }

    private func observe() {
        withObservationTracking { sendRows() } onChange: { [weak self] in
            Task { @MainActor in self?.rowsSoon() }
        }
    }

    private func rowsSoon() {
        guard !rowsDue else { return }
        rowsDue = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(50))
            self.rowsDue = false
            self.observe()
        }
    }

    private func sendRows() {
        guard let thread else { return }
        let view = thread.view
        let rows = AgentPresentation.timeline(view, cwd: view.thread?.cwd).suffix(400)
        var upserts: [[String: Any]] = []
        var next: [String: Int] = [:]
        for row in rows {
            let hash = row.hashValue
            next[row.id] = hash
            if sentRows[row.id] != hash { upserts.append(Self.shape(row)) }
        }
        let order = rows.map(\.id)
        sentRows = next
        if upserts.isEmpty && order == sentOrder { return }
        var out: [String: Any] = ["upserts": upserts, "turns": view.timelineTurns.count]
        if order != sentOrder { out["order"] = order; sentOrder = order }
        emit("rows", json: out)
    }

    private static func shape(_ row: AgentTimelineRow) -> [String: Any] {
        let (kind, text): (String, String)
        switch row.kind {
        case .user(_, let t, _): (kind, text) = ("user", t)
        case .assistant(_, let t, _): (kind, text) = ("assistant", t)
        case .work(_, _, let summary, _, _, _, _): (kind, text) = ("work", summary)
        case .live(let action, let thought): (kind, text) = ("live", action?.label ?? thought?.lines.last ?? "")
        case .working: (kind, text) = ("working", "Working…")
        case .files(_, let files, _): (kind, text) = ("work", "\(files.count) files changed")
        case .steer(_, let t, _, _): (kind, text) = ("user", t)
        case .divider(_, let t): (kind, text) = ("work", t)
        default: (kind, text) = ("work", row.id)
        }
        return ["id": row.id, "kind": kind, "text": text]
    }
}

/// The demo agent's stream as a server session, as iOS's DemoSession serves it.
nonisolated final class StreamSession: RemoteSession, Sendable {
    let environmentId = "demo"
    func call(_ method: String, _ params: JSON) async throws -> JSON {
        switch method {
        case "agents.subscribe", "agents.follow": return DemoAgentStream.snapshot()
        case "agents.dispatch":
            if let t = params["text"]?.string { DemoAgentStream.shared.dispatch(t) }
            return ["commandId": params["commandId"] ?? "", "seq": 80, "threadId": "r-t1", "outcome": "noop"]
        default: return .object([:])
        }
    }
    func events() -> AsyncStream<RemoteEvent> { DemoAgentStream.shared.events() }
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        throw MelonKitError.notImplemented("A terminal in the demo stream")
    }
}

@_cdecl("melon_start") public func melonStart(_ filesDir: UnsafePointer<CChar>) {
    let dir = String(cString: filesDir)
    setenv("HOME", dir, 1)
    setenv("TMPDIR", dir, 1)
    setenv("MELON_MOBILE_HOME", dir + "/MelonKit", 1)
    setenv("MELON_MOCK_KEYCHAIN", "1", 1)   // trial only: the app will hand MelonKit a Keystore-backed store
    MelonPlatform.socketOpener = { try await HostSocket.open(url: $0, subprotocols: $1, timeout: $2) }
    melon_install_main_loop()
    MainActor.assumeIsolated { Bridge.shared.start() }
}

@_cdecl("melon_command") public func melonCommand(_ json: UnsafePointer<UInt8>, _ length: Int32) {
    guard let command = try? JSONDecoder().decode(Command.self, from: Data(bytes: json, count: Int(length))) else { return }
    Task { @MainActor in await Bridge.shared.run(command) }
}
