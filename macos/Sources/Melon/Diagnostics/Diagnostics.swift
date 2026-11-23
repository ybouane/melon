import AppKit
import Darwin

/// Crash and error capture. Everything Melon and its engine print goes to ~/Library/Logs/Melon/Melon.log (when it isn't
/// running in a terminal), so a crash leaves the lines that led to it. At launch the macOS crash reports Melon's
/// processes left since the last run are read, summarised into that log and, in an official build, sent to Melon Cloud:
/// automatically when the person turned that on, otherwise after they say yes to the sidebar notice. Runtime failures
/// (a page's renderer dying, the Core exiting) are recorded the same way. Reports never carry web addresses, page
/// content or the person's files: paths under the home folder, URLs and email addresses are scrubbed first.
@MainActor
final class Diagnostics: ObservableObject {
    static let shared = Diagnostics()

    enum Kind: String { case crash, hang, exception, core, renderer, gpu }

    struct Event {
        var kind: Kind
        var message: String
        var process: String
        var exception: String?
        var stack: String
        var frames: [[String: Any]] = []
        var at = Date()
        /// The scrubbed macOS crash report, for symbolicating offline.
        var report: (name: String, data: Data)?
    }

    /// Send crash and error reports without asking (official builds). Off until the person turns it on.
    @Published var autoSend: Bool { didSet { AppDefaults.store.set(autoSend, forKey: "diagnostics.autoSend") } }
    /// A crash from an earlier run that the person hasn't decided about yet (the sidebar notice).
    @Published private(set) var pendingCrash: Event?
    @Published private(set) var sendingCrash = false

    /// Reports can only go somewhere in an official build.
    var canSend: Bool { CloudConfig.enabled }

    private var queued: [Event] = []
    private var flushTask: Task<Void, Never>?
    private var sentThisRun = 0
    private static let maxReportsPerRun = 5
    private let launchedAt = Date()

    private init() {
        autoSend = AppDefaults.store.bool(forKey: "diagnostics.autoSend")
    }

    // MARK: paths

    static var logsDir: URL {
        let base = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"].map { URL(fileURLWithPath: $0).appendingPathComponent("Logs") }
            ?? FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first!.appendingPathComponent("Logs/Melon")
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }
    static var logFile: URL { logsDir.appendingPathComponent("Melon.log") }
    nonisolated private static var exceptionFile: URL { AppPaths.support.appendingPathComponent("diagnostics-exception.json") }

    /// Bookkeeping (clean exit, last scan, what was sent), kept beside Melon's other data so a test copy never
    /// touches the real one's.
    private struct State: Codable { var running = false; var lastScan: Double?; var sent: [String: Double] = [:] }
    private static var stateFile: URL { AppPaths.support.appendingPathComponent("diagnostics.json") }
    private var state: State = (try? JSONDecoder().decode(State.self, from: Data(contentsOf: Diagnostics.stateFile))) ?? State() {
        didSet { Log.attempt("save diagnostics.json") { try JSONEncoder().encode(state).write(to: Self.stateFile, options: .atomic) } }
    }

    // MARK: lifecycle

    /// Call first thing at launch.
    func start() {
        redirectOutput()
        NSSetUncaughtExceptionHandler { e in Diagnostics.saveException(e) }
        if state.running {
            NSLog("[Melon] diagnostics: the previous run didn't quit cleanly")
        }
        state.running = true
        NSLog("[Melon] diagnostics: Melon %@ (%@) started, pid %d", CloudConfig.appVersion, canSend ? "official" : "self-build",
              ProcessInfo.processInfo.processIdentifier)
        // macOS can take a while to write a crash report, so a quick relaunch can beat it: look a few times.
        for delay in [6.0, 30.0, 90.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.scanCrashReports() }
        }
    }

    func markCleanExit() {
        state.running = false
    }

    /// Without a terminal (launched from Finder or the Dock) stderr goes nowhere; send it, and everything the engine's
    /// child processes inherit, to the log file instead. Written synchronously, so a failed check's message lands
    /// before the process dies.
    private func redirectOutput() {
        guard isatty(STDERR_FILENO) == 0 || ProcessInfo.processInfo.environment["MELON_LOG_FILE"] == "1" else { return }
        let url = Self.logFile
        if let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int), size > 8 << 20 {
            let old = Self.logsDir.appendingPathComponent("Melon.1.log")
            try? FileManager.default.removeItem(at: old)
            try? FileManager.default.moveItem(at: url, to: old)
        }
        let fd = open(url.path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
        guard fd >= 0 else { return }
        dup2(fd, STDERR_FILENO)
        dup2(fd, STDOUT_FILENO)
        close(fd)
        setvbuf(stdout, nil, _IOLBF, 0)
        let stamp = ISO8601DateFormatter().string(from: Date())
        FileHandle.standardError.write(Data("\n──── \(stamp) ────\n".utf8))
    }

    /// An Objective-C exception nobody caught is about to end the process: note it for the next launch.
    nonisolated private static func saveException(_ e: NSException) {
        let o: [String: Any] = ["name": e.name.rawValue, "reason": e.reason ?? "", "stack": e.callStackSymbols.joined(separator: "\n"),
                                "at": Date().timeIntervalSince1970]
        NSLog("[Melon] uncaught exception %@: %@", e.name.rawValue, e.reason ?? "")
        if let data = SafeJSON.data(o) { try? data.write(to: exceptionFile) }
    }

    // MARK: recording

    /// A failure seen while running (a renderer died, the Core exited). Logged, and sent when automatic sending is on.
    func record(_ kind: Kind, _ message: String, process: String = "Melon", stack: String = "") {
        NSLog("[Melon] diagnostics: %@ in %@: %@", kind.rawValue, process, message)
        guard canSend, autoSend else { return }
        queued.append(Event(kind: kind, message: message, process: process, stack: Self.scrub(stack)))
        // Batch a cascade (one failure often brings others) into a single report.
        flushTask?.cancel()
        flushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            let batch = self.queued; self.queued = []
            await self.send(batch)
        }
    }

    /// Send the crash the sidebar notice is asking about.
    func sendPendingCrash() {
        guard let e = pendingCrash, !sendingCrash else { return }
        sendingCrash = true
        Task {
            await send([e])
            sendingCrash = false
            pendingCrash = nil
        }
    }

    func dismissPendingCrash() { pendingCrash = nil }

    // MARK: crash reports

    /// Read the crash reports Melon's processes left since the last look.
    func scanCrashReports() {
        let now = Date().timeIntervalSince1970
        // The first time, look back two days, so a crash that happened before this existed still gets asked about.
        let since = state.lastScan ?? now - 2 * 86_400
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/DiagnosticReports")
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        var found: [(URL, Double)] = []
        for f in files where f.pathExtension == "ips" && f.lastPathComponent.hasPrefix("Melon") {
            let m = (try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0
            if m > since { found.append((f, m)) }
        }
        state.lastScan = max(since, found.map(\.1).max() ?? since)
        var events = found.sorted { $0.1 < $1.1 }.suffix(5).compactMap { CrashReport.event(from: $0.0) }

        // An uncaught exception names what went wrong; the crash report that follows it has only the stack.
        if let data = try? Data(contentsOf: Self.exceptionFile),
           let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            try? FileManager.default.removeItem(at: Self.exceptionFile)
            let what = "\(o["name"] as? String ?? "NSException"): \(o["reason"] as? String ?? "")"
            if let i = events.lastIndex(where: { $0.process == "Melon" }) {
                events[i].kind = .exception
                events[i].message = what
            } else {
                events.append(Event(kind: .exception, message: what, process: "Melon", stack: Self.scrub(o["stack"] as? String ?? "")))
            }
        }
        guard !events.isEmpty else { return }
        for e in events {
            NSLog("[Melon] diagnostics: %@ crashed (%@) — %@\n%@", e.process, e.exception ?? e.kind.rawValue, e.message,
                  String(e.stack.split(separator: "\n").prefix(12).joined(separator: "\n")))
        }
        guard canSend else { return }
        if autoSend {
            Task { for e in events { await send([e]) } }
        } else if let main = events.last(where: { $0.process == "Melon" }) ?? events.last {
            pendingCrash = main
        }
    }

    private static func newestCrashReport(within seconds: Double) -> Event? {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/DiagnosticReports")
        let since = Date().timeIntervalSince1970 - seconds
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        let newest = files.filter { $0.pathExtension == "ips" && $0.lastPathComponent.hasPrefix("Melon-") }
            .map { f in (f, (try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0) }
            .filter { $0.1 > since }.max { $0.1 < $1.1 }
        return newest.flatMap { CrashReport.event(from: $0.0) }
    }

    // MARK: sending

    private func send(_ events: [Event]) async {
        guard canSend, let first = events.first, sentThisRun < Self.maxReportsPerRun else { return }
        // The same failure in the same version goes out at most once a day.
        let key = "\(CloudConfig.appVersion)|\(first.process)|\(first.kind.rawValue)|\(first.stack.split(separator: "\n").prefix(8).joined(separator: "|"))"
        let now = Date().timeIntervalSince1970
        state.sent = state.sent.filter { now - $0.value < 86_400 }
        if state.sent[key] != nil { return }
        sentThisRun += 1

        var body: [String: Any] = [
            "kind": "error", "source": "auto",
            "title": "\(first.process): \(first.message)",
            "appVersion": CloudConfig.appVersion, "locale": Locale.current.identifier,
            "environment": environment(),
            "errors": events.map { e -> [String: Any] in
                var o: [String: Any] = ["kind": e.kind.rawValue, "message": e.message, "stack": e.stack, "process": e.process,
                                        "t": Int(e.at.timeIntervalSince1970 * 1000), "count": 1]
                if let x = e.exception { o["exception"] = x }
                if !e.frames.isEmpty { o["frames"] = Array(e.frames.prefix(64)) }
                return o
            },
        ]
        if let r = first.report, r.data.count <= 2 << 20 {
            body["attachments"] = [["kind": "log", "name": r.name, "contentType": "application/json", "base64": r.data.base64EncodedString()]]
        }
        do {
            // Never signed: an automatic report isn't tied to the account (Melon Cloud ignores a session on one anyway).
            let o = try await CloudClient.shared.json("POST", "/v1/feedback", body: body, auth: false)
            state.sent[key] = now
            NSLog("[Melon] diagnostics: report sent (%@)", o["id"] as? String ?? "?")
        } catch {
            NSLog("[Melon] diagnostics: report not sent: %@", error.localizedDescription)
        }
    }

    /// A bug report, feature request or feedback the person wrote. Returns the issue's id.
    func submitFeedback(kind: String, comment: String, email: String?, screenshot: Data?, includeLog: Bool,
                        progress: (@MainActor (Double) -> Void)? = nil) async throws -> String {
        var body = feedbackBody(kind: kind, comment: comment, email: email)
        var attachments: [[String: Any]] = []
        if let screenshot, let jpeg = Self.jpeg(screenshot) {
            attachments.append(["kind": "raster", "name": "window.jpg", "contentType": "image/jpeg", "base64": jpeg.base64EncodedString()])
        }
        if includeLog, let log = Self.recentLog(lines: 600) {
            attachments.append(["kind": "log", "name": "Melon.log", "contentType": "text/plain", "base64": Data(log.utf8).base64EncodedString()])
        }
        // A report about a crash is most useful with the crash itself: the newest from the last day, whether or not it
        // was already sent on its own.
        if includeLog, let r = Self.newestCrashReport(within: 86_400)?.report, r.data.count <= 2 << 20 {
            attachments.append(["kind": "log", "name": r.name, "contentType": "application/json", "base64": r.data.base64EncodedString()])
        }
        // What each remote server connection did (its steps and errors live in the Core, not in Melon.log).
        if includeLog, let remote = await Self.remoteLog() {
            // "other", not "log": Melon Cloud keeps one attachment per kind, so a second log was dropped.
            attachments.append(["kind": "other", "name": "remote.log", "contentType": "text/plain", "base64": Data(remote.utf8).base64EncodedString()])
        }
        if !attachments.isEmpty { body["attachments"] = attachments }
        let o = try await CloudClient.shared.json("POST", "/v1/feedback", body: body, auth: CloudAccount.shared.session != nil,
                                                  progress: progress)
        return o["id"] as? String ?? ""
    }

    /// The report is just the person's message: Melon Cloud titles it from the message's first line.
    func feedbackBody(kind: String, comment: String, email: String?) -> [String: Any] {
        var body: [String: Any] = [
            "kind": kind, "source": "user", "comment": comment,
            "appVersion": CloudConfig.appVersion, "locale": Locale.current.identifier, "environment": environment(),
        ]
        if let email, !email.isEmpty { body["email"] = email }
        return body
    }

    func environment() -> [String: Any] {
        var model = [CChar](repeating: 0, count: 64), size = 64
        sysctlbyname("hw.model", &model, &size, nil, 0)
        let v = ProcessInfo.processInfo.operatingSystemVersion
        #if arch(arm64)
        let arch = "arm64"
        #else
        let arch = "x64"
        #endif
        return [
            "os": "macOS", "osVersion": "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)", "arch": arch,
            "model": String(cString: model), "chromium": CloudConfig.appVersion.split(separator: "-").first.map(String.init) ?? "",
            "build": canSend ? "official" : "self", "cpuCores": ProcessInfo.processInfo.activeProcessorCount,
            "memoryGb": Int(ProcessInfo.processInfo.physicalMemory >> 30), "locale": Locale.current.identifier,
            "uptimeSec": Int(Date().timeIntervalSince(launchedAt)),
        ]
    }

    // MARK: helpers

    /// The last `lines` of Melon's log, scrubbed.
    /// Every remote environment's state and its recent connection log (setup steps, retries, failures), scrubbed.
    static func remoteLog() async -> String? {
        let client = MelonClient()
        var out: [String] = []
        // Each Space bound to a server: its connection state and failure, as the sidebar shows it.
        if let d = try? await client.callRaw("remote.spaceStatus", timeout: 15),
           let spaces = (try? JSONSerialization.jsonObject(with: d)) as? [[String: Any]] {
            for sp in spaces {
                out.append("space " + sp.sorted { $0.key < $1.key }.compactMap { k, v in v is NSNull ? nil : "\(k)=\(v)" }.joined(separator: " "))
            }
        }
        guard let data = try? await client.callRaw("remote.environments", timeout: 15),
              let envs = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] else { return out.isEmpty ? nil : scrub(out.joined(separator: "\n")) }
        for e in envs {
            guard let id = e["environmentId"] as? String else { continue }
            let head = e.sorted { $0.key < $1.key }.compactMap { k, v -> String? in
                guard !(v is NSNull), !(v is [Any]), !(v is [String: Any]) else { return nil }
                return "\(k)=\(v)"
            }
            out.append("== \(id) " + head.joined(separator: " "))
            if let d = try? await client.callRaw("remote.diagnostics", params: ["environmentId": id], timeout: 15),
               let lines = (try? JSONSerialization.jsonObject(with: d)) as? [[String: Any]] {
                for l in lines.suffix(150) {
                    let at = (l["at"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000).formatted(.iso8601) } ?? "?"
                    out.append("\(at) \(l["level"] as? String ?? "") \(l["message"] as? String ?? "")")
                }
            }
        }
        return out.isEmpty ? nil : scrub(out.joined(separator: "\n"))
    }

    static func recentLog(lines: Int) -> String? {
        guard let h = try? FileHandle(forReadingFrom: logFile) else { return nil }
        defer { try? h.close() }
        let end = (try? h.seekToEnd()) ?? 0
        try? h.seek(toOffset: end > 512_000 ? end - 512_000 : 0)
        guard let data = try? h.readToEnd(), let text = String(data: data, encoding: .utf8) else { return nil }
        return scrub(text.split(separator: "\n", omittingEmptySubsequences: false).suffix(lines).joined(separator: "\n"))
    }

    nonisolated private static let urlPattern = try! NSRegularExpression(pattern: #"\b(?:https?|wss?|ftp|file|blob|data):[^\s"'<>)\]]+"#)
    nonisolated private static let emailPattern = try! NSRegularExpression(pattern: #"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#)
    nonisolated private static let homePattern = try! NSRegularExpression(pattern: #"/Users/[^/\s"']+"#)

    /// Remove what could identify the person or what they were doing: web addresses, email addresses, home folders.
    nonisolated static func scrub(_ s: String) -> String {
        var t = s
        for (re, with) in [(urlPattern, "<url>"), (emailPattern, "<email>"), (homePattern, "~")] {
            t = re.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: with)
        }
        return t
    }

    private static func jpeg(_ png: Data) -> Data? {
        guard let rep = NSBitmapImageRep(data: png) else { return nil }
        return rep.representation(using: .jpeg, properties: [.compressionFactor: 0.75])
    }

    func revealLogs() {
        NSWorkspace.shared.activateFileViewerSelecting([FileManager.default.fileExists(atPath: Self.logFile.path) ? Self.logFile : Self.logsDir])
    }
}

/// Reads a macOS crash report (.ips: a JSON header line, then the JSON report) into an `Event` and a scrubbed copy.
enum CrashReport {
    static func event(from url: URL) -> Diagnostics.Event? {
        guard let text = try? String(contentsOf: url, encoding: .utf8), let nl = text.firstIndex(of: "\n"),
              let header = (try? JSONSerialization.jsonObject(with: Data(text[..<nl].utf8))) as? [String: Any],
              let body = (try? JSONSerialization.jsonObject(with: Data(text[text.index(after: nl)...].utf8))) as? [String: Any]
        else { return nil }
        let process = body["procName"] as? String ?? header["app_name"] as? String ?? "Melon"
        let exc = body["exception"] as? [String: Any]
        let exception = [exc?["type"] as? String, (exc?["signal"] as? String).map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
        let images = body["usedImages"] as? [[String: Any]] ?? []
        let threads = body["threads"] as? [[String: Any]] ?? []
        let faulting = body["faultingThread"] as? Int ?? threads.firstIndex { $0["triggered"] as? Bool == true } ?? 0
        let raw = faulting < threads.count ? threads[faulting]["frames"] as? [[String: Any]] ?? [] : []

        var frames: [[String: Any]] = []
        var lines: [String] = []
        for (i, f) in raw.prefix(64).enumerated() {
            let idx = f["imageIndex"] as? Int ?? -1
            let img = idx >= 0 && idx < images.count ? images[idx] : [:]
            let name = img["name"] as? String ?? "???"
            let offset = f["imageOffset"] as? Int ?? 0
            // The engine framework ships stripped: its nearest exported name is misleading, so it's left out and the
            // frame is symbolicated offline from the release's dSYM (image uuid + offset).
            let engine = (img["path"] as? String ?? "").contains(".framework/") && name == "Melon"
            let symbol = engine ? nil : (f["symbol"] as? String).map { s in "\(s) + \(f["symbolLocation"] as? Int ?? 0)" }
            var o: [String: Any] = ["image": engine ? "Melon.framework" : name, "offset": String(format: "0x%llx", offset)]
            if let u = img["uuid"] as? String { o["uuid"] = u }
            if let symbol { o["symbol"] = symbol }
            frames.append(o)
            lines.append("\(i)  \(o["image"]!)  \(o["offset"]!)\(symbol.map { "  \($0)" } ?? "")")
        }
        let first = frames.first
        let message = "\(exception.isEmpty ? "crash" : exception)" + (first.map { " at \($0["image"]!)+\($0["offset"]!)" } ?? "")
            + ((first?["symbol"] as? String).map { " (\($0))" } ?? "")
        var e = Diagnostics.Event(kind: .crash, message: message, process: process, exception: exception.isEmpty ? nil : exception,
                                  stack: lines.joined(separator: "\n"), frames: frames)
        if let mod = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate { e.at = mod }
        if let data = scrubbed(header: header, body: body) { e.report = (url.lastPathComponent, data) }
        return e
    }

    /// Only what debugging needs: the exception, every thread's frames and the loaded images. Machine identifiers
    /// (crash-reporter key, boot and wake ids) and home-folder paths are left out.
    private static func scrubbed(header: [String: Any], body: [String: Any]) -> Data? {
        let keepHeader = ["app_name", "app_version", "build_version", "bundleID", "name", "os_version", "timestamp", "bug_type"]
        let keepBody = ["procName", "procRole", "parentProc", "cpuType", "modelCode", "osVersion", "captureTime", "procLaunch",
                        "uptime", "exception", "termination", "asi", "faultingThread", "threads", "usedImages", "isCorpse",
                        "translated", "vmRegionInfo", "ktriageinfo", "lastExceptionBacktrace", "codeSigningID"]
        var out: [String: Any] = ["header": header.filter { keepHeader.contains($0.key) }]
        for k in keepBody { if let v = body[k] { out[k] = v } }
        guard let data = SafeJSON.data(out), let s = String(data: data, encoding: .utf8) else { return nil }
        return Data(Diagnostics.scrub(s).utf8)
    }
}
