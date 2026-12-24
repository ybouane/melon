import Foundation
import MelonKit

/// One synced Space's settings.
enum SpaceSettingsFeature {
    private static var model: AppModel { AppHost.model! }

    private struct State: Encodable {
        struct Connection: Encodable {
            var status: ServerFeature.Status
            var routeSummary: String?
            var offline: String?
            /// "Connect" or "Reconnect"; nil when there is nothing to try.
            var connectTitle: String?
            var serverId: String?
            var footer: String
        }
        struct Access: Encodable { var on: Bool; var enabled: Bool; var footer: String }

        var exists: Bool
        var name = ""
        var icon: String?
        var image: String?
        var theme: ThemeState?
        var placeTitle = ""
        var identityFooter = ""
        var kindTitle = ""
        var kindSymbol = ""
        /// Where it runs: nil for a Space with no folder, which runs on no particular device.
        var runsOn: String?
        var runsOnServer = false
        /// "green", "amber", "red" or "none", beside a computer's name.
        var runsOnDot: String?
        var folder: String?
        var sshHost: String?
        var setUpFrom: String?
        var locationFooter = ""
        var connection: Connection?
        var access: Access?
        var detached = false
        var sync = ""
        var syncFooter = ""
    }

    private struct Id: Decodable { var spaceId: String }

    static func register() {
        Bridge.topic("spaceSettings") { (p: Id) in state(p.spaceId) }
        Bridge.action("spaceSettings.reconnect") { (p: Id) in
            await model.directory.reconnectAll()
            // A Space never connected has no link to re-probe yet: open one.
            _ = try? await model.directory.session(for: p.spaceId)
        }
        struct Available: Decodable { var spaceId: String; var on: Bool }
        Bridge.action("spaceSettings.available") { (p: Available) in
            model.directory.setAvailableOnAllDevices(spaceId: p.spaceId, p.on)
        }
    }

    private static func state(_ spaceId: String) -> State {
        guard let space = model.directory.space(id: spaceId) else { return State(exists: false) }
        let place = model.directory.place(of: space)
        let status = model.directory.status(for: spaceId)
        let link = model.directory.linkRoutes(for: spaceId)
        let owner = model.directory.ownerName(of: space)
        var out = State(exists: true)
        out.name = space.name
        out.icon = space.icon
        out.image = space.iconImage
        out.theme = ThemeState(model.theme(for: spaceId, system: AppHost.system.dark ? .dark : .light))
        out.placeTitle = place.title
        out.identityFooter = SpaceSettingsText.identityFooter(space, owner: owner)
        out.kindTitle = SpaceSettingsText.kindTitle(space, place: place)
        out.kindSymbol = SpaceSettingsText.kindSymbol(space, place: place)
        if !space.hasNoFolder {
            out.runsOn = place.subject
            out.runsOnServer = place.isServer
            if !place.isServer, space.hasServer { out.runsOnDot = ServerFeature.Status(status, link: link).color }
        }
        if let path = space.folderPath, space.hasServer { out.folder = path }
        if space.onRemoteServer, let host = SpacePlace.displayName(space.hostLabel), host != place.subject { out.sshHost = host }
        if space.onRemoteServer { out.setUpFrom = owner }
        out.locationFooter = SpaceSettingsText.locationFooter(space)
        if space.hasServer {
            var offline: String?
            if case .offline(let why) = status, !why.isEmpty { offline = why }
            out.connection = .init(
                status: .init(status, link: link), routeSummary: status.isConnected ? RouteText.summary(link) : nil, offline: offline,
                connectTitle: status != .notShared && status != .connecting ? EnvironmentStatusText.connectTitle(status) : nil,
                serverId: SpaceSettingsText.pairedServer(space, model: model)?.id,
                footer: SpaceSettingsText.connectionFooter(status, place: place, link: link))
        }
        if !space.isDetached, space.hasServer {
            // A computer's folder is shared only by that computer: from here it can be switched off, not on.
            out.access = .init(on: space.availableOnAllDevices, enabled: !(space.environment == .local && !space.availableOnAllDevices),
                               footer: SpaceSettingsText.accessFooter(space))
        }
        out.detached = space.isDetached
        out.sync = SettingsText.spaceSync(model.directory.syncStatus)
        out.syncFooter = SpaceSettingsText.syncFooter(space, owner: owner)
        return out
    }
}
