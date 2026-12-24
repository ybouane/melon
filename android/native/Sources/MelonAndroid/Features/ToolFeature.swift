import Foundation
import MelonKit
import Observation

/// The frame every tool tab shares (iOS's ToolShell): connect to the Space's server, say why when it can't.
/// A tool's own feature gets the live session with `ToolSessions.context(tabId:)`.
@Observable
final class ToolSessions {
    static let shared = ToolSessions()
    private var sessions: [String: RemoteSession] = [:]
    private var errors: [String: String] = [:]
    @ObservationIgnored private var connecting: Set<String> = []
    /// The tools whose server was up when last looked at.
    @ObservationIgnored private var up: Set<String> = []

    /// Nil until the tool is connected (the tool's screen is only shown once it is).
    static func context(tabId: String) -> ToolContext? {
        guard let session = shared.sessions[tabId], let tab = AppHost.model.directory.tab(id: tabId) else { return nil }
        return ToolContext(session: session, spaceId: tab.spaceId, tab: tab,
                           computer: AppHost.model.directory.place(ofSpace: tab.spaceId).subject)
    }

    func connect(_ tabId: String) {
        let model = AppHost.model!
        guard let tab = model.directory.tab(id: tabId), let kind = tab.toolKind, kind.hasMobileView, kind != .notes,
              sessions[tabId] == nil, !connecting.contains(tabId) else { return }
        connecting.insert(tabId)
        Task {
            do {
                let session = try await model.directory.session(for: tab.spaceId)
                sessions[tabId] = session
                errors[tabId] = nil
            } catch {
                errors[tabId] = error.localizedDescription
            }
            connecting.remove(tabId)
        }
    }

    func retry(_ tabId: String) { errors[tabId] = nil; connect(tabId) }
    /// True the first time `tabId`'s server is seen up after being down: iOS tries again by itself then.
    func cameBack(_ tabId: String, isUp: Bool) -> Bool {
        if !isUp { up.remove(tabId); return false }
        return up.insert(tabId).inserted
    }
    func connected(_ tabId: String) -> Bool { sessions[tabId] != nil }
    func error(_ tabId: String) -> String? { errors[tabId] }
}

struct ToolScreenState: Encodable {
    struct Message: Encodable {
        /// An SF Symbol name; Kotlin picks the matching icon.
        var symbol: String
        var title: String
        var message: String?
        var progress = false
        /// "retry", "settings", "pair" or "spaces".
        var action: String?
        var actionTitle: String?
    }

    var exists: Bool
    var kind: String
    var title: String
    var spaceId: String
    var computer: String
    /// The session is up: show the tool (with `banner` over it when the connection dropped).
    var ready: Bool
    var state: Message?
    var banner: String?
    var reconnecting: Bool
    var editorPath: String?
}

enum ToolFeature {
    private struct Tab: Decodable { var tabId: String }

    static func register() {
        Bridge.topic("tool") { (p: Tab) in state(p.tabId) }
        Bridge.action("tool.retry") { (p: Tab) in ToolSessions.shared.retry(p.tabId) }
        // A tool opened again tries again after an earlier failure, as iOS's screen does each time it appears.
        Bridge.action("tool.appear") { (p: Tab) in
            if ToolSessions.shared.error(p.tabId) != nil { ToolSessions.shared.retry(p.tabId) }
        }
    }

    private static func state(_ tabId: String) -> ToolScreenState {
        let model = AppHost.model!
        guard let tab = model.directory.tab(id: tabId), let kind = tab.toolKind else {
            return ToolScreenState(exists: false, kind: "", title: "", spaceId: "", computer: "", ready: false,
                                   state: .init(symbol: "xmark.square", title: "Tab Closed", message: "This tab was closed on your computer.",
                                                action: "spaces", actionTitle: "Open Spaces"),
                                   reconnecting: false)
        }
        let status = model.directory.status(for: tab.spaceId)
        let computer = model.directory.place(ofSpace: tab.spaceId).subject
        var out = ToolScreenState(exists: true, kind: kind.rawValue, title: kind == .notes ? "Notes" : model.shownTitle(tab),
                                  spaceId: tab.spaceId, computer: computer, ready: false, reconnecting: false,
                                  editorPath: tab.content.editorPath)
        if kind == .notes {
            out.ready = true   // Notes live on this device and sync through Melon Cloud.
        } else if !kind.hasMobileView {
            out.state = .init(symbol: kind.symbol, title: "Open on Your Computer",
                              message: "\(kind.title) isn't available on the phone yet. It's running on \(computer).")
        } else if ToolSessions.shared.connected(tabId) {
            out.ready = true
            out.banner = banner(status, computer)
            if case .connecting = status { out.reconnecting = true }
        } else {
            out.state = connectionState(status, tab: tab, computer: computer, error: ToolSessions.shared.error(tabId))
            // Connect on first sight, and again when the server comes back after a failure.
            let isUp = if case .connected = status { true } else { false }
            if ToolSessions.shared.cameBack(tabId, isUp: isUp), ToolSessions.shared.error(tabId) != nil {
                Task { ToolSessions.shared.retry(tabId) }
            } else if ToolSessions.shared.error(tabId) == nil {
                Task { ToolSessions.shared.connect(tabId) }
            }
        }
        return out
    }

    private static func capitalized(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }

    private static func banner(_ status: EnvironmentStatus, _ computer: String) -> String? {
        switch status {
        case .connected, .notShared, .notConnected: nil
        case .connecting: "Reconnecting to \(computer)…"
        case .requestingAccess: "Waiting for access…"
        case .waitingForServer: "Waiting for this Space's server"
        case .offline: "\(capitalized(computer)) is offline"
        case .revoked: "Access removed"
        case .keyChanged: "Server identity changed"
        case .needsPairing: "Pair this phone again"
        }
    }

    private static func connectionState(_ status: EnvironmentStatus, tab: SyncedTab, computer: String, error: String?) -> ToolScreenState.Message {
        let model = AppHost.model!
        let space = model.directory.space(id: tab.spaceId)
        let owner = space.flatMap { model.directory.ownerName(of: $0) } ?? "your computer"
        let spaceName = space?.name ?? "this Space"
        let availableToAll = space?.availableOnAllDevices ?? false
        switch status {
        case .requestingAccess:
            return .init(symbol: "lock.open", title: "Waiting for \(owner)",
                         message: "Melon on \(owner) is giving this phone access to \(spaceName). Keep Melon open there.", progress: true)
        case .waitingForServer:
            return .init(symbol: "server.rack", title: "Waiting for This Space's Server",
                         message: "\(spaceName)'s server hasn't published it to your account yet. Once it does, this phone connects to it directly.",
                         action: "retry", actionTitle: "Try Again")
        case .connecting:
            return .init(symbol: "antenna.radiowaves.left.and.right", title: "Connecting to \(computer)…", progress: true)
        case .offline(let why):
            return .init(symbol: "moon.zzz", title: "\(capitalized(computer)) Is Offline",
                         message: why.isEmpty ? "Wake it or check its network, then try again." : why, action: "retry", actionTitle: "Try Again")
        case .revoked:
            return .init(symbol: "hand.raised", title: "Access Removed",
                         message: availableToAll
                            ? "\(capitalized(computer)) doesn't let this phone into \(spaceName). Check that “Available on all my devices” is on for it."
                            : "This phone no longer has access to \(spaceName). Turn on sync for it again on \(owner).",
                         action: "retry", actionTitle: "Try Again")
        case .keyChanged:
            return .init(symbol: "exclamationmark.shield", title: "Server Identity Changed",
                         message: "The server running \(spaceName) answered with a different identity key than the one this phone trusts, so Melon stopped connecting. Check the server, then pair again.",
                         action: "settings", actionTitle: "Review")
        case .needsPairing:
            return .init(symbol: "qrcode.viewfinder", title: "Pair Again",
                         message: "This phone was paired with \(computer) by an older Melon. Create a new pairing code there and scan it.",
                         action: "pair", actionTitle: "Pair")
        case .notShared, .notConnected:
            if let error { return .init(symbol: "icloud.slash", title: "Not Available", message: error, action: "retry", actionTitle: "Try Again") }
            return .init(symbol: "link", title: "Connecting to \(computer)…", progress: true)
        case .connected:
            if let error { return .init(symbol: "exclamationmark.triangle", title: "Couldn't Connect", message: error, action: "retry", actionTitle: "Try Again") }
            return .init(symbol: "link", title: "Opening…", progress: true)
        }
    }
}
