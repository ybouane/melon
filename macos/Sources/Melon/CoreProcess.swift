import Foundation

/// Launches and supervises the Core (PLAN.md §2.1: the shell "launches the app-backend
/// process"). The Core is a Node/TS process; the shell parents it so it shares the app
/// lifecycle. In a packaged .app the Core is bundled and launched from Resources.
final class CoreProcess {
    private var process: Process?
    /// Fired ONCE (on the main thread) when the Core reports it's listening — so the shell can (re)load
    /// any tool tab whose `melon://<tool>` page tried to load before the Core socket existed (cold-start
    /// race: session restore opens tool tabs immediately, but the Node Core takes a moment to come up).
    var onReady: (() -> Void)?
    private var readyFired = false

    /// Locate `core/dist/index.js` by walking up from the executable / CWD looking for the
    /// monorepo marker, or honoring MELON_CORE_ENTRY.
    static func resolveCoreEntry() -> String? {
        if let override = ProcessInfo.processInfo.environment["MELON_CORE_ENTRY"],
           FileManager.default.fileExists(atPath: override) {
            return override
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

    private static func resolveNode() -> String {
        for path in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if FileManager.default.fileExists(atPath: path) { return path }
        }
        return "node"
    }

    func start() {
        guard let entry = Self.resolveCoreEntry() else {
            NSLog("[Melon] Core entry not found — build it with `pnpm build:core`. Shell will keep retrying to connect.")
            return
        }
        // Resolve the secret-store master key OFF the main thread, THEN launch the Core back on main. The
        // Keychain read (SecItemCopyMatching) can block on a SecurityAgent ACL prompt — reading it on the
        // main thread froze the whole window bring-up (the app launched windowless until approved). An
        // already-set MELON_SECRET_KEY (override / test harness) wins and skips the Keychain entirely.
        if let preset = ProcessInfo.processInfo.environment["MELON_SECRET_KEY"], !preset.isEmpty {
            launch(entry: entry, secretKey: preset)
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let key = Keychain.masterKeyBase64()
            DispatchQueue.main.async { self?.launch(entry: entry, secretKey: key) }
        }
    }

    private func launch(entry: String, secretKey: String?) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: Self.resolveNode())
        proc.arguments = [entry]
        var env = ProcessInfo.processInfo.environment
        env["MELON_PORT"] = env["MELON_PORT"] ?? "8787"
        // Forward the portless socket path (set at runtime in main.swift via setenv, so it isn't in the
        // cached ProcessInfo snapshot — read it live). The Core listens on this socket and, because it's
        // set, skips the TCP port entirely.
        if let sock = getenv("MELON_SOCK") { env["MELON_SOCK"] = String(cString: sock) }
        // The Core encrypts its on-disk secret blob with this master key; passed in-memory via env, never
        // written to disk by us (read off the main thread in start()).
        if env["MELON_SECRET_KEY"] == nil, let secretKey { env["MELON_SECRET_KEY"] = secretKey }
        // A GUI app launched from Finder/launchd inherits a minimal PATH (/usr/bin:/bin:…) that omits
        // where dev CLIs live — so the agent harness detection (`which claude`) and dash-p's `claude`
        // spawn fail ("not installed"). Prepend the usual user/dev bin dirs so the Core finds them.
        let home = NSHomeDirectory()
        let extraPath = ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
                         "\(home)/.bun/bin", "\(home)/.cargo/bin", "\(home)/.deno/bin",
                         "/opt/homebrew/sbin"]
        env["PATH"] = (extraPath + [env["PATH"] ?? "/usr/bin:/bin"]).joined(separator: ":")
        proc.environment = env
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if !data.isEmpty, let s = String(data: data, encoding: .utf8) {
                FileHandle.standardError.write(Data("[core] \(s)".utf8))
                // The Core prints "ready"/"listening on unix socket" once it's accepting connections.
                if let self, !self.readyFired, s.contains("listening on unix socket") || s.contains("] ready") {
                    self.readyFired = true
                    DispatchQueue.main.async { self.onReady?() }
                }
            }
        }
        do {
            try proc.run()
            process = proc
            NSLog("[Melon] Core launched: node \(entry)")
        } catch {
            NSLog("[Melon] Failed to launch Core: \(error.localizedDescription)")
        }
    }

    func stop() {
        process?.terminate()
        process = nil
    }
}
