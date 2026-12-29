import Foundation
import MelonKit

/// Paired servers: their rows in Settings, one server's screen, and its address.
enum ServerFeature {
    private static var model: AppModel { AppHost.model! }

    /// How a server or a Space is connected, as the dot and label beside it say (iOS's ConnectionStatusLabel).
    struct Status: Encodable {
        /// "green", "amber", "red" or "none".
        var color: String
        var connecting: Bool
        var connected: Bool
        var label: String
        var route: String?
        var accessibility: String

        init(_ s: EnvironmentStatus, link: LinkRoutes?) {
            color = switch s {
            case .connected: "green"
            case .connecting, .requestingAccess, .waitingForServer: "amber"
            case .offline, .revoked, .keyChanged, .needsPairing: "red"
            case .notConnected, .notShared: "none"
            }
            connecting = s == .connecting
            connected = s.isConnected
            label = EnvironmentStatusText.short(s)
            route = EnvironmentStatusText.route(s, link: link)
            accessibility = EnvironmentStatusText.accessibility(s, link: link)
        }
    }

    struct Row: Encodable {
        var id: String
        var name: String
        var keyChanged: Bool
        /// Nil: nothing on this device is using it.
        var status: Status?
    }

    static func row(_ server: PairedServer) -> Row {
        let status = ServerList.status(model, server)
        return Row(id: server.id, name: server.name, keyChanged: server.keyChanged,
                   status: status == .notConnected ? nil : Status(status, link: ServerList.link(model, server)))
    }

    private struct Detail: Encodable {
        struct Route: Encodable {
            var url: String
            var name: String
            var symbol: String
            var detail: String
            var state: String
            /// "active", "reachable" or "quiet".
            var stateKind: String
        }
        struct Address: Encodable { var url: String; var symbol: String; var source: String }

        var exists: Bool
        var name = L("Server")
        var keyChanged = false
        var needsPairing = false
        var status: Status?
        var routeSummary: String?
        var fingerprint: String?
        var offline: String?
        var routes: [Route] = []
        var addresses: [Address] = []
    }

    private struct Id: Decodable { var id: String }

    static func register() {
        Bridge.topic("server") { (p: Id) in detail(p.id) }
        Bridge.action("server.forget") { (p: Id) in
            if !model.isDemo { await model.services?.environments.forget(environmentId: p.id) }
        }
        Bridge.action("server.reconnect") { await model.directory.reconnectAll() }
        struct Address: Decodable { var id: String; var text: String }
        Bridge.query("server.updateAddress") { (p: Address) in
            if !model.isDemo {
                guard let hub = model.services?.environments else { throw MelonKitError.cloudUnavailable }
                try await hub.updateAddress(serverId: p.id, input: p.text)
            }
            Haptics.success()
            return Bridge.Empty()
        }
        struct Text: Decodable { var text: String }
        /// Whether a typed or scanned text is a pairing link (the buttons it enables).
        Bridge.query("pair.looksLikeLink") { (p: Text) in PairLink.looksLikeLink(p.text) }
    }

    private static func detail(_ id: String) -> Detail {
        guard let server = ServerList.servers(model).first(where: { $0.id == id }) else { return Detail(exists: false) }
        let status = ServerList.status(model, server)
        let link = ServerList.link(model, server)
        var out = Detail(exists: true)
        out.name = server.name
        out.keyChanged = server.keyChanged
        out.needsPairing = server.needsPairing
        out.status = Status(status, link: link)
        out.routeSummary = RouteText.summary(link)
        out.fingerprint = server.fingerprint
        if case .offline(let why) = status, !why.isEmpty { out.offline = why }
        if let link, !link.entries.isEmpty {
            out.routes = link.entries.map { e in
                Detail.Route(url: e.route.url, name: RouteText.name(e.route), symbol: RouteText.symbol(e.route),
                             detail: e.route.kind == .tunnel ? e.route.host : "\(e.route.host), \(RouteText.source(e.route))",
                             state: RouteText.state(e, link: link),
                             stateKind: e.state == .active ? "active" : { if case .reachable = e.state { "reachable" } else { "quiet" } }())
            }
        } else {
            out.addresses = server.addresses.map { .init(url: $0.url, symbol: RouteText.symbol($0), source: ServerList.sourceText($0)) }
        }
        return out
    }
}
