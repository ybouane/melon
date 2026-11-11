import AppKit
import CryptoKit

/// One announcement from Melon Cloud: a card above the Space icons, on the new-tab page, or a dialog shown once.
struct CloudMessage: Codable, Identifiable, Equatable {
    struct CTA: Codable, Equatable { var label: String; var url: String }
    struct Embed: Codable, Equatable { var url: String; var height: Int }
    struct Match: Codable, Equatable { var urlPatterns: [String]?; var account: String? }
    var id: String
    var rev: Int
    var placement: String           // "sidebar" | "start" | "dialog"
    var kind: String                // "notice" | "embed"
    var tone: String?               // nil/"info" | "success" | "warning" | "critical"
    var title: String?
    var body: String?
    var icon: String?
    var image: String?
    var cta: CTA?
    var embed: Embed?
    var match: Match?
    var dismissible: Bool?
    var priority: Int?
    var startsAt: String?
    var endsAt: String?

    /// Inside its time window at `now`. The server filters by time when it answers, but the set is cached for days.
    func isCurrent(_ now: Date = Date()) -> Bool {
        if let s = startsAt.flatMap(Self.date), now < s { return false }
        if let e = endsAt.flatMap(Self.date), now >= e { return false }
        return true
    }

    /// The text split into paragraphs (a blank line starts one).
    var paragraphs: [String] {
        (body ?? "").components(separatedBy: "\n\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    private static func date(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }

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
    /// Re-evaluates start and end times between fetches, so a scheduled message appears (or an expired one leaves) on time.
    private var clock: Timer?
    private var dialogShown = false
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
        clock = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { _ in
            Task { @MainActor in
                guard self.messages.contains(where: { $0.startsAt != nil || $0.endsAt != nil }) else { return }
                self.objectWillChange.send()
                self.presentDialogIfDue()
            }
        }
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
        presentDialogIfDue()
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
        let now = Date()
        return messages.filter { m in
            guard (dismissed[m.id] ?? -1) < m.rev, m.isCurrent(now) else { return false }
            switch m.match?.account {
            case "signedIn"?: return signedIn
            case "signedOut"?: return !signedIn
            default: return true
            }
        }.sorted { ($0.priority ?? 0) > ($1.priority ?? 0) }
    }

    func dismiss(_ id: String) {
        guard let m = messages.first(where: { $0.id == id }), m.dismissible ?? true || m.placement == "dialog" else { return }
        remember(m)
        report(id, "dismissed")
    }

    private func remember(_ m: CloudMessage) {
        dismissed[m.id] = m.rev
        UserDefaults.standard.set(dismissed, forKey: "melon.cloud.dismissed")
    }

    // MARK: Dialog

    /// A dialog message opens once per device (per revision), over the front window, a few seconds after there is one.
    /// One per launch at most; the rest wait for the next.
    func presentDialogIfDue() {
        // Never over the first-run guide: the 5-minute clock asks again once it's done.
        guard !dialogShown, !Onboarding.isActive, let m = live.first(where: { $0.placement == "dialog" && $0.kind == "notice" }) else { return }
        dialogShown = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
            MainActor.assumeIsolated {
                if Onboarding.isActive { self?.dialogShown = false } else { self?.present(m) }
            }
        }
    }

    private func present(_ m: CloudMessage) {
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow ?? NSApp.windows.first(where: { $0.isVisible && $0.canBecomeMain }),
              window.attachedSheet == nil else { dialogShown = false; return }   // try again on the next refresh or tick
        remember(m)   // shown means seen: it never opens twice, whichever way it closes
        markShown(m.id)
        let alert = NSAlert()
        alert.messageText = m.title ?? ""
        alert.informativeText = m.paragraphs.joined(separator: "\n\n")
        alert.alertStyle = m.tone == "critical" ? .critical : .informational
        alert.icon = NSImage(systemSymbolName: m.symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 40, weight: .regular).applying(.init(paletteColors: [Self.toneColor(m.tone) ?? .controlAccentColor])))
        let link = m.cta.flatMap { c in URL(string: c.url).flatMap { ["https", "melon"].contains($0.scheme ?? "") ? (c.label, $0) : nil } }
        if let link {
            alert.addButton(withTitle: link.0)
            alert.addButton(withTitle: "Not Now")
        } else {
            alert.addButton(withTitle: "OK")
        }
        alert.beginSheetModal(for: window) { [weak self] response in
            MainActor.assumeIsolated {
                if let link, response == .alertFirstButtonReturn {
                    self?.markClicked(m.id)
                    (window.windowController as? MainWindowController)?.browser.newTab(url: link.1)
                } else {
                    self?.report(m.id, "dismissed")
                }
            }
        }
    }

    /// The colour of a message's tone; nil for info, which wears the Space's accent.
    static func toneColor(_ tone: String?) -> NSColor? {
        switch tone {
        case "success": return .systemGreen
        case "warning": return .systemOrange
        case "critical": return .systemRed
        default: return nil
        }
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
