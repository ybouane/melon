import SwiftUI
import MelonKit

/// How the phone is connected to a Space's server, the desktop's way (its sidebar connection pill): a small dot — green
/// connected, amber waiting, red offline or refused, faint when not connected — or a spinner while connecting, then a
/// short label and, once connected, the route in a quieter tone.
struct ConnectionStatusLabel: View {
    var status: EnvironmentStatus
    /// The live route and its latency, when known: the route then reads "Tailscale · 20 ms" instead of a bare kind.
    var link: LinkRoutes? = nil
    var font: Font = .caption
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 5) {
            ConnectionDot(status: status)
            Text(EnvironmentStatusText.short(status))
                .foregroundStyle(.secondary)
            if let route = EnvironmentStatusText.route(status, link: link) {
                Text(route).foregroundStyle(.tertiary)
            }
        }
        .font(font)
        .lineLimit(1)
        .animation(reduceMotion ? nil : .snappy, value: status)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(EnvironmentStatusText.accessibility(status, link: link))
    }
}

/// Routes in words: what each way of reaching a server is called, and the live one as a sentence.
enum RouteText {
    /// "Local network", "Tailscale", "IPv6", "Router port", "Cloudflare tunnel".
    static func name(_ r: MelonKit.Route) -> String {
        switch r.effectiveVia {
        case .lan: "Local network"
        case .tailnet: "Tailscale"
        case .ipv6: "IPv6"
        case .mapped: "Router port"
        case nil: "Cloudflare tunnel"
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

    static func ms(_ ms: Int) -> String { ms < 1 ? "<1 ms" : "\(ms) ms" }

    /// "Connected directly · Local network · 4 ms" / "Through the Cloudflare tunnel · 85 ms"; nil when not connected.
    static func summary(_ link: LinkRoutes?) -> String? {
        guard let link, let active = link.active else { return nil }
        let how = active.kind == .tunnel ? "Through the Cloudflare tunnel" : "Connected directly · \(name(active))"
        return [how, link.latencyMs.map(ms)].compactMap { $0 }.joined(separator: " · ")
    }

    /// One route's last check: "In use · 4 ms", "Reachable · 12 ms", "No answer", "Not checked".
    static func state(_ e: LinkRoutes.Entry, link: LinkRoutes) -> String {
        switch e.state {
        case .active: ["In use", link.latencyMs.map(ms)].compactMap { $0 }.joined(separator: " · ")
        case .reachable(let t): "Reachable · \(ms(t))"
        case .unreachable(let why): why
        case .notChecked: "Not checked"
        }
    }

    /// Where an address came from.
    static func source(_ r: MelonKit.Route) -> String {
        switch r.source {
        case .pairing: "from the pairing code"
        case .lease: "announced by the server"
        case .manual: "added on this phone"
        case .bonjour: "found on this network"
        }
    }
}

/// The dot alone (or the spinner while connecting).
struct ConnectionDot: View {
    var status: EnvironmentStatus
    var size: CGFloat = 7

    var body: some View {
        Group {
            if status == .connecting {
                ProgressView().controlSize(.mini).scaleEffect(0.75)
            } else {
                let c = Self.color(status)
                Circle()
                    .fill(c ?? Color.secondary.opacity(0.45))
                    .frame(width: size, height: size)
                    .shadow(color: (c ?? .clear).opacity(status.isConnected ? 0.6 : 0), radius: 3)
            }
        }
        .frame(width: size + 3, height: size + 3)
    }

    /// The desktop's colors (RemoteStatusPill): green connected, amber on the way, red offline or refused.
    static func color(_ s: EnvironmentStatus) -> Color? {
        switch s {
        case .connected: Color(red: 0.30, green: 0.80, blue: 0.45)
        case .connecting, .requestingAccess, .waitingForServer: Color(red: 0.96, green: 0.70, blue: 0.25)
        case .offline, .revoked, .keyChanged, .needsPairing: Color(red: 0.95, green: 0.38, blue: 0.35)
        case .notConnected, .notShared: nil
        }
    }
}

extension EnvironmentStatus {
    var isConnected: Bool { if case .connected = self { true } else { false } }
}
