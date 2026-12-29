import Foundation

/// Launches and supervises the Core. The Core is a Node/TS process; the shell parents it so it shares the app
/// lifecycle. In a packaged .app the Core is bundled and launched from Resources.
/// Lifecycle of the supervised Core, surfaced to the UI as a non-blocking status banner.
enum CoreStatus: Equatable {
    case starting
    case ready
    /// Core died unexpectedly; relaunching (attempt N, in `delay` seconds).
    case restarting(attempt: Int, delay: Double)
    /// Gave up (too many rapid crashes, missing entry, or protocol mismatch).
    case failed(String)
}

final class CoreProcess {
    /// Wire protocol this shell speaks; must equal the Core's `CORE_PROTOCOL` (core/src/version.ts).
    static let protocolVersion = 1
    /// Give up after this many crashes in a row that each lived < `stableAfter` seconds.
    static let maxRapidCrashes = 5
    static let stableAfter: TimeInterval = 30
    private var process: Process?
    private var launchedAt = Date()
    private var rapidCrashes = 0
    private var stopping = false
    private var entryPath: String?
    private var secretKey: String?
    private var lineBuf = ""
    private(set) var status: CoreStatus = .starting {
        didSet { if status != oldValue { let st = status; DispatchQueue.main.async { self.onStatus?(st) } } }
    }
    /// Fired on the main thread whenever `status` changes.
    var onStatus: ((CoreStatus) -> Void)?
    /// Fired ONCE (on the main thread) when the Core reports it's listening — so the shell can (re)load
    /// any tool tab whose `melon://<tool>` page tried to load before the Core socket existed (cold-start
    /// race: session restore opens tool tabs immediately, but the Node Core takes a moment to come up).
    var onReady: (() -> Void)?
    private var readyFired = false   // per launch

    /// The self-contained melon-service runtime (official Node + the Core) bundled into a distributed app, if any.
    static var bundledRuntime: URL? {
        guard let r = Bundle.main.resourceURL?.appendingPathComponent("melon-service"),
              FileManager.default.fileExists(atPath: r.appendingPathComponent("manifest.json").path) else { return nil }
        return r
    }

    /// Locate `core/dist/index.js` by walking up from the executable / CWD looking for the
    /// monorepo marker, or honoring MELON_CORE_ENTRY.
    static func resolveCoreEntry() -> String? {
        if let override = ReleaseOverrides.env("MELON_CORE_ENTRY"),
           FileManager.default.fileExists(atPath: override) {
            return override
        }
        // A distributed app carries its own runtime (tooling/build-app.sh: Resources/melon-service).
        if let b = bundledRuntime {
            let entry = b.appendingPathComponent("app/dist/index.js").path
            if FileManager.default.fileExists(atPath: entry) { return entry }
        }
        var dir = URL(fileURLWithPath: CommandLine.arguments.first ?? ".").deletingLastPathComponent()
        // Also consider the current working directory.
        let candidates = [dir, URL(fileURLWithPath: FileManager.default.currentDirectoryPath)]
        for start in candidates {
            dir = start
            for _ in 0..<12 {
                let entry = dir.appendingPathComponent("core/dist/index.js")
                if FileManager.default.fileExists(atPath: entry.path) { return entry.path }
                let marker = dir.appendingPathComponent("pnpm-workspace.yaml")
                if FileManager.default.fileExists(atPath: marker.path) {
                    let e = dir.appendingPathComponent("core/dist/index.js")
                    return FileManager.default.fileExists(atPath: e.path) ? e.path : nil
                }
                dir = dir.deletingLastPathComponent()
            }
        }
        return nil
    }

    /// A packaged app runs its bundled runtime's Node (Node 22 LTS, the same as Melon Servers). A dev build runs the
    /// Node that built the Core (`core/dist/.node`, written by the Core build), then the usual locations; the Core
    /// needs Node 22.13+ there (node:sqlite) or its durable state is disabled.
    private static func resolveNode(entry: String? = nil) -> String {
        if let o = ReleaseOverrides.env("MELON_NODE"), FileManager.default.isExecutableFile(atPath: o) { return o }
        if let b = bundledRuntime, let entry, entry.hasPrefix(b.path + "/") {
            let node = b.appendingPathComponent("node/bin/node").path
            if FileManager.default.isExecutableFile(atPath: node) { return node }
        }
        if let entry,
           let rec = try? String(contentsOfFile: (entry as NSString).deletingLastPathComponent + "/.node", encoding: .utf8)
               .trimmingCharacters(in: .whitespacesAndNewlines),
           FileManager.default.isExecutableFile(atPath: rec) { return rec }
        for path in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if FileManager.default.fileExists(atPath: path) { return path }
        }
        return "node"
    }

    func start() {
        guard let entry = Self.resolveCoreEntry() else {
            NSLog("[Melon] Core entry not found — build it with `pnpm build:core`. Shell will keep retrying to connect.")
            // A packaged app always carries its runtime, so a missing one means a damaged install, not a dev step.
            let packaged = Bundle.main.bundlePath.hasSuffix(".app") && !Bundle.main.bundlePath.contains("/dist/")
            status = .failed(packaged ? t("Melon's tools are missing — reinstall Melon to restore them")
                                      : t("Core not found — build it with `pnpm build:core`"))
            return
        }
        // Resolve the secret-store master key OFF the main thread, THEN launch the Core back on main. The
        // Keychain read (SecItemCopyMatching) can block on a SecurityAgent ACL prompt — reading it on the
        // main thread froze the whole window bring-up (the app launched windowless until approved). An
        // already-set MELON_SECRET_KEY (override / test harness) wins and skips the Keychain entirely.
        entryPath = entry
        if let preset = ReleaseOverrides.env("MELON_SECRET_KEY"), !preset.isEmpty {
            secretKey = preset
            launch(entry: entry, secretKey: preset)
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let key = Keychain.masterKeyBase64()
            DispatchQueue.main.async { self?.secretKey = key; self?.launch(entry: entry, secretKey: key) }
        }
    }

    /// The Core's last output lines, kept for a crash report.
    private var recent: [String] = []

    private func launch(entry: String, secretKey: String?) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: Self.resolveNode(entry: entry))
        proc.arguments = [entry]
        var env = ProcessInfo.processInfo.environment
        ReleaseOverrides.scrub(&env)
        env["MELON_PORT"] = env["MELON_PORT"] ?? "8787"
        // The Core runs as the Melon Server version this app bundles; remote hosts are pinned to it (core/src/remote).
        if env["MELON_CORE_VERSION"] == nil, let v = CloudConfig.serverVersion { env["MELON_CORE_VERSION"] = v }
        // The update channel this Mac follows, for the servers it updates (core/src/remote/channel.ts).
        env["MELON_UPDATE_CHANNEL"] = CloudConfig.updateChannel
        // The key released runtimes must be signed with (a fork's own key; the Core pins Melon's by default).
        if env["MELON_RELEASE_PUBKEY"] == nil, let k = Bundle.main.object(forInfoDictionaryKey: "MelonReleasePublicKey") as? String {
            env["MELON_RELEASE_PUBKEY"] = k
        }
        if let web = Bundle.main.resourceURL?.appendingPathComponent("webapp"),
           FileManager.default.fileExists(atPath: web.appendingPathComponent("index.html").path) {
            env["MELON_WEBAPP_DIR"] = env["MELON_WEBAPP_DIR"] ?? web.path
        }
        env["MELON_EXIT_WITH_PARENT"] = "1"   // Core exits if this app dies without cleaning up (no orphan holding the socket)
        // Forward the portless socket path (set at runtime in main.swift via setenv, so it isn't in the
        // cached ProcessInfo snapshot — read it live). The Core listens on this socket and, because it's
        // set, skips the TCP port entirely.
        if let sock = getenv("MELON_SOCK") { env["MELON_SOCK"] = String(cString: sock) }
        // The Core encrypts its on-disk secret blob with this master key; passed in-memory via env, never
        // written to disk by us (read off the main thread in start()).
        if env["MELON_SECRET_KEY"] == nil, let secretKey { env["MELON_SECRET_KEY"] = secretKey }
        // A key made just now (the Keychain had none): secrets saved with an older one can never be read again, so the
        // Core may start over. Without this flag a store it can't read stays untouched.
        if Keychain.createdFreshKey { env["MELON_SECRET_KEY_FRESH"] = "1" }
        // Melon Cloud (server discovery + address publishing): an official build hands the Core its cloud, version and build key so the Core's
        // requests carry the same build proof as the shell's. A self-build passes none, and the Core's cloud calls stay off.
        if let cloud = CloudConfig.baseURL, let key = CloudConfig.buildKey {
            env["MELON_CLOUD_URL"] = cloud.absoluteString
            env["MELON_CLOUD_VERSION"] = CloudConfig.appVersion
            env["MELON_CLOUD_BUILD_KEY"] = key
        } else {
            env["MELON_CLOUD_BUILD_KEY"] = nil
        }
        // A GUI app launched from Finder/launchd inherits a minimal PATH (/usr/bin:/bin:…) that omits
        // where dev CLIs live — so the agent harness detection (`which claude`) and the SDK's `claude`
        // spawn fail ("not installed"). Prepend the usual user/dev bin dirs so the Core finds them.
        let home = NSHomeDirectory()
        let extraPath = ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
                         "\(home)/.bun/bin", "\(home)/.cargo/bin", "\(home)/.deno/bin",
                         "/opt/homebrew/sbin"]
        env["PATH"] = (extraPath + [env["PATH"] ?? "/usr/bin:/bin"]).joined(separator: ":")
        // The socket token goes on stdin. An engine too old to send it would be refused, so none is asked for then.
        // (Launched from the main thread only.)
        let sendsToken = MainActor.assumeIsolated { EngineBridge.shared.engine.map { $0.setCoreToken != nil } ?? true }
        if sendsToken {
            env["MELON_SOCK_TOKEN_STDIN"] = "1"
            let input = Pipe()
            input.fileHandleForWriting.write(Data((CoreSocket.token + "\n").utf8))
            try? input.fileHandleForWriting.close()
            proc.standardInput = input
        }
        proc.environment = env
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        readyFired = false
        lineBuf = ""
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            guard let s = String(data: data, encoding: .utf8) else { return }
            FileHandle.standardError.write(Data("[core] \(s)".utf8))
            DispatchQueue.main.async { self?.consume(s) }
        }
        proc.terminationHandler = { [weak self] p in
            DispatchQueue.main.async { self?.didExit(p) }
        }
        do {
            try proc.run()
            process = proc
            launchedAt = Date()
            NSLog("%@", "[Melon] Core launched: node \(entry)")
        } catch {
            NSLog("%@", "[Melon] Failed to launch Core: \(error.localizedDescription)")
            status = .failed(t("Could not launch Core: {error}", ["error": error.localizedDescription]))
        }
    }

    /// Line-buffer the Core's output and watch for the machine-readable ready handshake
    /// `{"melon-service":"ready","protocol":N,"version":"…"}`.
    private func consume(_ chunk: String) {
        lineBuf += chunk
        while let nl = lineBuf.firstIndex(of: "\n") {
            let line = String(lineBuf[lineBuf.startIndex..<nl]).trimmingCharacters(in: .whitespaces)
            lineBuf.removeSubrange(lineBuf.startIndex...nl)
            recent.append(line)
            if recent.count > 60 { recent.removeFirst(recent.count - 60) }
            if readyFired || !line.hasPrefix("{") { continue }
            guard let d = line.data(using: .utf8),
                  let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                  (o["melon-service"] as? String) == "ready" else { continue }
            let proto = (o["protocol"] as? Int) ?? 0
            guard proto == Self.protocolVersion else {
                NSLog("%@", "[Melon] Core protocol mismatch: shell=\(Self.protocolVersion) core=\(proto) version=\(o["version"] ?? "?")")
                stopping = true
                process?.terminate()
                process = nil
                status = .failed(t("Core protocol mismatch (shell {protocolVersion}, core {proto}) — rebuild the Core", ["protocolVersion": Self.protocolVersion, "proto": proto]))
                return
            }
            readyFired = true
            NSLog("%@", "[Melon] Core ready: version \(o["version"] ?? "?") protocol \(proto)")
            status = .ready
            onReady?()
        }
    }

    /// Unexpected exit → bounded exponential backoff relaunch; a long-lived run resets the crash counter.
    private func didExit(_ p: Process) {
        guard p === process, !stopping else { return }
        process = nil
        let lived = Date().timeIntervalSince(launchedAt)
        if lived >= Self.stableAfter { rapidCrashes = 0 }
        rapidCrashes += 1
        NSLog("%@", "[Melon] Core exited unexpectedly (status \(p.terminationStatus), ran \(Int(lived))s, crash #\(rapidCrashes))")
        // Its last lines usually hold the uncaught error and its stack.
        let message = t("Core exited unexpectedly (status {terminationStatus}, after {Int}s)", ["terminationStatus": p.terminationStatus, "Int": Int(lived)])
        let stack = recent.suffix(40).joined(separator: "\n")
        MainActor.assumeIsolated { Diagnostics.shared.record(.core, message, process: "melon-service", stack: stack) }
        recent = []
        guard rapidCrashes <= Self.maxRapidCrashes, let entry = entryPath else {
            status = .failed(t("Core keeps crashing ({rapidCrashes} restarts failed)", ["rapidCrashes": rapidCrashes - 1]))
            return
        }
        let delay = min(15.0, 0.5 * pow(2.0, Double(rapidCrashes - 1)))
        status = .restarting(attempt: rapidCrashes, delay: delay)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, !self.stopping, self.process == nil else { return }
            self.launch(entry: entry, secretKey: self.secretKey)
        }
    }

    /// Manual retry after `.failed` (banner button).
    func retry() {
        guard process == nil, let entry = entryPath else { start(); return }
        stopping = false
        rapidCrashes = 0
        status = .starting
        launch(entry: entry, secretKey: secretKey)
    }

    func stop() {
        stopping = true
        process?.terminate()
        process = nil
    }
}
