import AppKit
import CryptoKit

/// One announcement from Melon Cloud: a card above the Space icons, or on the new-tab page.
struct CloudMessage: Codable, Identifiable, Equatable {
    struct CTA: Codable, Equatable { var label: String; var url: String }
    struct Embed: Codable, Equatable { var url: String; var height: Int }
    struct Match: Codable, Equatable { var urlPatterns: [String]?; var account: String? }
    var id: String
    var rev: Int
    var placement: String           // "sidebar" | "start"
    var kind: String                // "notice" | "embed"
    var title: String?
    var body: String?
    var icon: String?
    var image: String?
    var cta: CTA?
    var embed: Embed?
    var match: Match?
    var dismissible: Bool?
    var priority: Int?

    /// The SF Symbol for the message's icon name (a fixed set; anything else gets the sparkles).
    var symbol: String {
        switch icon {
        case "megaphone": return "megaphone.fill"
        case "gift": return "gift.fill"
        case "star": return "star.fill"
        case "bubble": return "bubble.left.and.bubble.right.fill"
        case "info": return "info.circle.fill"
        case "bolt": return "bolt.fill"
        case "heart": return "heart.fill"
        default: return "sparkles"
        }
    }
}

/// Fetches Melon Cloud's announcements on launch, every few hours and on wake, and keeps the last good set on disk so
/// they show offline. Every payload must carry a valid signature from the key pinned in the app; remote content is shown
/// as native cards or a sandboxed frame, never run as script in a browser page.
@MainActor
final class CloudMessages: ObservableObject {
    static let shared = CloudMessages()

    @Published private(set) var messages: [CloudMessage] = []
    /// Dismissed message id → the revision that was dismissed (a higher revision shows again).
    @Published private(set) var dismissed: [String: Int] = UserDefaults.standard.dictionary(forKey: "melon.cloud.dismissed") as? [String: Int] ?? [:]

    private struct Envelope: Codable { var kid: String?; var payload: String; var sig: String }
    private struct Payload: Codable { var issuedAt: Double; var ttl: Double?; var messages: [CloudMessage] }
    private var issuedAt: Double = 0
    private var timer: Timer?
    private var shown: Set<String> = []
    private var cacheFile: URL { AppPaths.support.appendingPathComponent("cloud/messages.json") }
    private static let interval: TimeInterval = 6 * 3600
    private static let maxAge: Double = 7 * 86_400_000

    func start() {
        guard timer == nil, CloudConfig.enabled, CloudConfig.signingKey != nil else { return }   // unverifiable without the pinned key
        if let data = try? Data(contentsOf: cacheFile), let env = try? JSONDecoder().decode(Envelope.self, from: data),
           let p = verify(env) {
            issuedAt = p.issuedAt; messages = p.messages
        }
        Task { await refresh() }
        timer = Timer.scheduledTimer(withTimeInterval: Self.interval, repeats: true) { _ in Task { @MainActor in await self.refresh() } }
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in await self.refresh() }
        }
    }

    func refresh() async {
        var q = URLComponents()
        q.queryItems = [URLQueryItem(name: "app", value: "mac"), URLQueryItem(name: "version", value: CloudConfig.appVersion),
                        URLQueryItem(name: "channel", value: CloudConfig.channel),
                        URLQueryItem(name: "locale", value: Locale.preferredLanguages.first ?? "en")]
        guard let data = try? await CloudClient.shared.call("GET", "/v1/messages?" + (q.percentEncodedQuery ?? "")),
              let env = try? JSONDecoder().decode(Envelope.self, from: data), let p = verify(env),
              p.issuedAt >= issuedAt else { return }
        issuedAt = p.issuedAt
        if messages != p.messages { messages = p.messages }
        try? FileManager.default.createDirectory(at: cacheFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: cacheFile, options: .atomic)
    }

    /// The payload, if the signature checks out with the pinned key and it isn't stale.
    private func verify(_ env: Envelope) -> Payload? {
        guard let key = CloudConfig.signingKey, let payload = Self.base64url(env.payload), let sig = Self.base64url(env.sig),
              key.isValidSignature(sig, for: payload),
              let p = try? JSONDecoder().decode(Payload.self, from: payload),
              Date().timeIntervalSince1970 * 1000 - p.issuedAt < Self.maxAge else { return nil }
        return p
    }

    // MARK: What to show

    /// The sidebar card for the page in front: the highest-priority sidebar message that isn't dismissed and whose URL
    /// patterns (if any) match `activeURL`.
    func sidebarMessage(activeURL: String?) -> CloudMessage? {
        live.first { m in
            guard m.placement == "sidebar" else { return false }
            guard let pats = m.match?.urlPatterns, !pats.isEmpty else { return true }
            guard let url = activeURL, !url.isEmpty else { return false }
            return pats.contains { Self.glob($0, matches: url) }
        }
    }

    var startMessages: [CloudMessage] { live.filter { $0.placement == "start" } }

    private var live: [CloudMessage] {
        let signedIn = CloudAccount.shared.session != nil
        return messages.filter { m in
            guard (dismissed[m.id] ?? -1) < m.rev else { return false }
            switch m.match?.account {
            case "signedIn"?: return signedIn
            case "signedOut"?: return !signedIn
            default: return true
            }
        }.sorted { ($0.priority ?? 0) > ($1.priority ?? 0) }
    }

    func dismiss(_ id: String) {
        guard let m = messages.first(where: { $0.id == id }), m.dismissible ?? true else { return }
        dismissed[id] = m.rev
        UserDefaults.standard.set(dismissed, forKey: "melon.cloud.dismissed")
        report(id, "dismissed")
    }

    func markShown(_ id: String) { if shown.insert(id).inserted { report(id, "shown") } }
    func markClicked(_ id: String) { report(id, "clicked") }

    /// Anonymous aggregate counters (no account, no device id).
    private func report(_ id: String, _ event: String) {
        Task { _ = try? await CloudClient.shared.call("POST", "/v1/messages/\(id)/events", body: ["event": event]) }
    }

    // MARK: Helpers

    /// Glob match where `*` is any run of characters; a `*.` host prefix also matches the bare domain (`*.github.com`
    /// matches github.com).
    static func glob(_ pattern: String, matches url: String) -> Bool {
        var rx = "^"
        var rest = Substring(pattern)
        while let c = rest.first {
            if rest.hasPrefix("://*.") { rx += "://(?:[^/]*\\.)?"; rest = rest.dropFirst(5); continue }
            rx += c == "*" ? ".*" : NSRegularExpression.escapedPattern(for: String(c))
            rest = rest.dropFirst()
        }
        rx += "$"
        return url.range(of: rx, options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func base64url(_ s: String) -> Data? {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b += String(repeating: "=", count: (4 - b.count % 4) % 4)
        return Data(base64Encoded: b)
    }
}
