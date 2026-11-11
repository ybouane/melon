import AppKit
import Foundation

/// Where first-run choices live (onboarding, consent, telemetry). An isolated run (`MELON_APP_SUPPORT` set: tests,
/// audits) keeps them in its own defaults domain, so a test copy never answers the onboarding for the real install.
enum AppDefaults {
    static let store: UserDefaults = {
        guard let dir = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"], !dir.isEmpty else { return .standard }
        let tag = String(dir.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) ? Character($0) : "-" }.suffix(60))
        return UserDefaults(suiteName: "surf.melon.browser.isolated.\(tag)") ?? .standard
    }()
}

/// Anonymous usage statistics, only when the person turned them on (first-run or Settings ▸ Privacy) and only in an
/// official build. Events go to Melon Cloud (`POST /v1/telemetry`), which forwards them to Google Analytics; the app
/// never holds the Analytics secret. An event names a feature and carries small enumerated values or counts: never a
/// URL, a title, a search, a file name or anything typed. The installation id is random, not the Melon account, and a
/// new one is made each time statistics are turned back on.
@MainActor
final class Telemetry: ObservableObject {
    static let shared = Telemetry()

    private let d = AppDefaults.store
    @Published var enabled: Bool {
        didSet {
            guard enabled != oldValue else { return }
            d.set(enabled, forKey: "telemetry.enabled")
            if enabled {
                track("telemetry_on")
            } else {
                queue.removeAll()
                d.removeObject(forKey: "telemetry.clientId")
            }
        }
    }

    /// Statistics can only go somewhere in an official build.
    var available: Bool { CloudConfig.enabled }

    private var queue: [[String: Any]] = []
    private var timer: Timer?
    private var sending = false
    /// GA groups events into sessions by this id: one per launch.
    private let sessionId = Int(Date().timeIntervalSince1970)
    private static let maxQueued = 200

    private init() {
        enabled = d.bool(forKey: "telemetry.enabled")
    }

    private var clientId: String {
        if let id = d.string(forKey: "telemetry.clientId") { return id }
        let id = UUID().uuidString.lowercased()
        d.set(id, forKey: "telemetry.clientId")
        return id
    }

    /// Queue an event. Names and keys are snake_case; values are short strings, numbers or booleans.
    func track(_ name: String, _ params: [String: Any] = [:]) {
        guard enabled, available else { return }
        var p: [String: Any] = ["session_id": String(sessionId), "engagement_time_msec": 1]
        for (k, v) in params.prefix(18) {
            switch v {
            case let s as String: p[k] = String(s.prefix(100))
            case let b as Bool: p[k] = b
            case let i as Int: p[k] = i
            case let x as Double where x.isFinite: p[k] = x
            default: continue
            }
        }
        queue.append(["name": name, "params": p])
        if queue.count > Self.maxQueued { queue.removeFirst(queue.count - Self.maxQueued) }
        if queue.count >= 20 { flush() } else { scheduleFlush() }
    }

    /// The launch event, with the coarse facts GA reports group by.
    func trackLaunch() {
        let os = ProcessInfo.processInfo.operatingSystemVersion
        track("app_open", ["os_version": "\(os.majorVersion).\(os.minorVersion)",
                           "arch": Self.arch, "locale": Locale.current.language.languageCode?.identifier ?? "",
                           "channel": CloudConfig.channel])
    }

    private static var arch: String {
        #if arch(arm64)
        "arm64"
        #else
        "x64"
        #endif
    }

    private func scheduleFlush() {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.timer = nil; self?.flush() }
        }
    }

    func flush() {
        timer?.invalidate(); timer = nil
        guard enabled, available, !sending, !queue.isEmpty else { return }
        let batch = Array(queue.prefix(25))
        queue.removeFirst(batch.count)
        sending = true
        let body: [String: Any] = ["clientId": clientId, "events": batch]
        Task {
            defer { sending = false; if !queue.isEmpty { scheduleFlush() } }
            do { _ = try await CloudClient.shared.call("POST", "/v1/telemetry", body: body) }
            catch let e as CloudError where e.status == 0 {
                // Offline: keep the batch for the next try.
                queue.insert(contentsOf: batch, at: 0)
            } catch {
                NSLog("[Melon] telemetry: dropped %d event(s): %@", batch.count, error.localizedDescription)
            }
        }
    }
}
