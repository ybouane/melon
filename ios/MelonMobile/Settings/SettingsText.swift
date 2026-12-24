import Foundation
import MelonKit

// What Settings and Space Settings say, free of UI (the Android app's screens link this file).

enum SettingsText {
    @MainActor static func account(_ model: AppModel) -> String {
        switch model.services?.account.state {
        case .signedIn(let email, _): email
        case .awaitingCode: "Waiting for code"
        case .unavailable: "Unavailable"
        case .signedOut: "Signed out"
        case nil: model.isDemo ? "Demo" : "—"
        }
    }

    static func sync(_ status: SyncStatus) -> String {
        switch status {
        case .off: "Off"
        case .syncing: "Syncing…"
        case .upToDate(let at): "Up to date · \(RelativeTime.string(at))"
        case .offline: "Offline"
        case .failed(let why): why
        case .locked: "Needs approval"
        }
    }

    /// The same in a Space's own settings, where a failure isn't spelled out.
    static func spaceSync(_ status: SyncStatus) -> String {
        if case .failed = status { return "Problem" }
        return sync(status)
    }

    static func vault(_ s: SyncVault.State) -> String {
        switch s {
        case .newRecoveryKey: "Set up"
        case .waitingForApproval(_, _, let declined): declined ? "Declined" : "Waiting for approval"
        case .failed: "Problem"
        case .changed: "Reset elsewhere"
        case .checking, .off: "Checking…"
        case .ready: "On"
        }
    }
}

/// One synced Space's settings in words.
@MainActor
enum SpaceSettingsText {
    /// The three kinds of place, as the Mac's Space editor names them.
    static func kindTitle(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return "No project folder" }
        if place.isServer { return "Remote server (SSH)" }
        return "Folder on a device running Melon"
    }

    static func kindSymbol(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return "square.dashed" }
        return place.isServer ? "server.rack" : "laptopcomputer"
    }

    static func locationFooter(_ space: SyncedSpace) -> String {
        if space.hasNoFolder {
            "This Space has no project folder, so it doesn't belong to any one device. Its tabs sync everywhere. Terminals, agents and files are available in Melon on your computers, where each opens them in its own home folder."
        } else if !space.hasServer {
            "This Space has no folder or server: its web tabs sync, but it has no terminals, agents or files."
        } else {
            "Change where it runs from the Space's settings in Melon on any of your Macs."
        }
    }

    static func identityFooter(_ space: SyncedSpace, owner: String?) -> String {
        space.hasNoFolder
            ? "The name, icon and color are set in Melon on any of your computers."
            : "The name, icon and color are set on \(owner ?? "the computer that owns this Space")."
    }

    static func pairedServer(_ space: SyncedSpace, model: AppModel) -> PairedServer? {
        let servers = ServerList.servers(model)
        if let id = space.serverId { return servers.first { $0.id == id } }
        // A record that doesn't name its server yet: the paired server that lists this Space.
        return servers.first { $0.spaceIds.contains(space.id) }
    }

    static func connectionFooter(_ s: EnvironmentStatus, place: SpacePlace, link: LinkRoutes?) -> String {
        switch s {
        case .notShared: "This phone can't open \(place.subject)'s terminals, agents or files for this Space. Turn on Available on All My Devices, or give this phone access from the computer that owns it."
        case .waitingForServer: "This Space's record doesn't name its server yet. It connects once its owner computer syncs again."
        case .requestingAccess: "Waiting for another of your devices to let this phone in."
        case .revoked: "Access to this Space was removed on its server."
        case .keyChanged: "The server answered with a different identity. Check the server, then pair again."
        case .needsPairing: "Pair this phone with the server again."
        case .connected(let route):
            switch route == .direct ? link?.active?.effectiveVia ?? .lan : nil {
            case .lan: "Connected directly over your local network."
            case .tailnet: "Connected directly over Tailscale, end-to-end encrypted."
            case .ipv6, .mapped: "Connected directly over the internet, end-to-end encrypted."
            case nil: "Connected through the server's tunnel, end-to-end encrypted. The phone moves to a direct route when one becomes reachable."
            }
        case .offline, .notConnected, .connecting: "Terminals, agents and files run on \(place.subject). The phone connects when you open one."
        }
    }

    static func accessFooter(_ space: SyncedSpace) -> String {
        space.availableOnAllDevices
            ? "Any device signed in to your Melon account can open this Space's terminals, agents and files. Turning this off signs out the devices that were let in this way."
            : space.environment == .local
            ? "Only the computer this Space runs on can share its folder: turn this on there, in the Space's settings."
            : "Only devices given access to this Space can open its terminals, agents and files."
    }

    static func syncFooter(_ space: SyncedSpace, owner: String?) -> String {
        space.isDetached
            ? "Its owner stopped syncing this Space and kept the copies. This one no longer updates."
            : space.hasNoFolder
            ? "To stop syncing this Space, turn on Don't Sync This Space in its settings in Melon on one of your computers."
            : "To stop syncing this Space, turn on Don't Sync This Space in its settings on \(owner ?? "the computer that owns it")."
    }
}
