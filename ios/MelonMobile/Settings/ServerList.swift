import Foundation
import MelonKit

/// The paired servers as Settings shows them (MelonKit's hub, or canned ones in demo mode).
@MainActor
enum ServerList {
    static func servers(_ model: AppModel) -> [PairedServer] {
        model.isDemo ? DemoServers.all : model.services?.environments.servers ?? []
    }

    static func status(_ model: AppModel, _ server: PairedServer) -> EnvironmentStatus {
        if model.isDemo { return DemoServers.status(server.id) }
        if server.keyChanged { return .keyChanged }
        if server.needsPairing { return .needsPairing }
        return model.services?.environments.environmentStatuses[server.id] ?? .notConnected
    }

    /// The live route, latency and other routes of a server.
    static func link(_ model: AppModel, _ server: PairedServer) -> LinkRoutes? {
        model.isDemo ? DemoServers.link(server.id) : model.services?.environments.linkRoutes[server.id]
    }

    /// An address of a server nobody has connected to yet: what kind it is and where it came from.
    static func sourceText(_ r: MelonKit.Route) -> String {
        let kind = r.kind == .tunnel ? L("Internet tunnel") : "Direct, \(RouteText.name(r).lowercased())"
        return "\(kind), \(RouteText.source(r))"
    }
}
