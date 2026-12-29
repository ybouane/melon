import Foundation
import MelonKit

/// A Space's connection in words, as the drawer, Space Settings and the server screens say it.
enum EnvironmentStatusText {
    static func short(_ s: EnvironmentStatus) -> String {
        switch s {
        case .notShared: L("Not available on this phone")
        case .notConnected: L("Not connected")
        case .requestingAccess: L("Waiting for access")
        case .waitingForServer: L("Waiting for this Space's server")
        case .connecting: L("Connecting…")
        case .connected: L("Connected")
        case .offline: L("Offline")
        case .revoked: L("Access removed")
        case .keyChanged: L("Identity changed")
        case .needsPairing: L("Pair again")
        }
    }

    /// How a connected phone reaches the server, as the desktop names its routes, with the latency when known
    /// ("Local network · 4 ms", "Tailscale", "Tunnel · 85 ms"); nil when not connected.
    static func route(_ s: EnvironmentStatus, link: LinkRoutes? = nil) -> String? {
        guard case .connected(let kind) = s else { return nil }
        guard let link, let active = link.active, active.kind == kind else { return kind == .direct ? L("Local network") : L("Tunnel") }
        let name = active.kind == .tunnel ? L("Tunnel") : RouteText.name(active)
        return [name, link.latencyMs.map(RouteText.ms)].compactMap { $0 }.joined(separator: " · ")
    }

    /// The whole status for VoiceOver ("Connected, local network · 4 ms").
    static func accessibility(_ s: EnvironmentStatus, link: LinkRoutes? = nil) -> String {
        [short(s), route(s, link: link)?.lowercased()].compactMap { $0 }.joined(separator: ", ")
    }

    /// The menu's connect action: "Connect" before the first connection, "Reconnect" after.
    static func connectTitle(_ s: EnvironmentStatus) -> String {
        if case .notConnected = s { return L("Connect") }
        return L("Reconnect")
    }
}

/// Routes in words: what each way of reaching a server is called, and the live one as a sentence.
enum RouteText {
    /// "Local network", "Tailscale", "IPv6", "Router port", "Cloudflare tunnel".
    static func name(_ r: MelonKit.Route) -> String {
        switch r.effectiveVia {
        case .lan: L("Local network")
        case .tailnet: "Tailscale"
        case .ipv6: "IPv6"
        case .mapped: L("Router port")
        case nil: L("Cloudflare tunnel")
        }
    }

    static func symbol(_ r: MelonKit.Route) -> String {
        switch r.effectiveVia {
        case .lan: "wifi"
        case .tailnet: "point.3.connected.trianglepath.dotted"
        case .ipv6, .mapped: "network"
        case nil: "globe"
        }
    }

    static func ms(_ ms: Int) -> String { "\u{2066}" + (ms < 1 ? "<1 ms" : "\(ms) ms") + "\u{2069}" }

    /// "Connected directly · Local network · 4 ms" / "Through the Cloudflare tunnel · 85 ms"; nil when not connected.
    static func summary(_ link: LinkRoutes?) -> String? {
        guard let link, let active = link.active else { return nil }
        let how = active.kind == .tunnel ? L("Through the Cloudflare tunnel") : L("Connected directly · {value}", ["value": name(active)])
        return [how, link.latencyMs.map(ms)].compactMap { $0 }.joined(separator: " · ")
    }

    /// One route's last check: "In use · 4 ms", "Reachable · 12 ms", "No answer", "Not checked".
    static func state(_ e: LinkRoutes.Entry, link: LinkRoutes) -> String {
        switch e.state {
        case .active: [L("In use"), link.latencyMs.map(ms)].compactMap { $0 }.joined(separator: " · ")
        case .reachable(let t): L("Reachable · {value}", ["value": ms(t)])
        case .unreachable(let why): why
        case .notChecked: L("Not checked")
        }
    }

    /// Where an address came from.
    static func source(_ r: MelonKit.Route) -> String {
        switch r.source {
        case .pairing: L("from the pairing code")
        case .lease: L("announced by the server")
        case .manual: L("added on this phone")
        case .bonjour: L("found on this network")
        }
    }
}

extension EnvironmentStatus {
    var isConnected: Bool { if case .connected = self { true } else { false } }
}
