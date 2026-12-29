import Foundation
import MelonKit

// What Settings and Space Settings say, free of UI (the Android app's screens link this file).

enum SettingsText {
    @MainActor static func account(_ model: AppModel) -> String {
        switch model.services?.account.state {
        case .signedIn(let email, _): email
        case .awaitingCode: L("Waiting for code")
        case .unavailable: L("Unavailable")
        case .signedOut: L("Signed out")
        case nil: model.isDemo ? L("Demo") : "—"
        }
    }

    static func sync(_ status: SyncStatus) -> String {
        switch status {
        case .off: L("Off")
        case .syncing: L(L("Syncing…"))
        case .upToDate(let at): L("Up to date · {value}", ["value": RelativeTime.string(at)])
        case .offline: L("Offline")
        case .failed(let why): why
        case .locked: L("Needs approval")
        }
    }

    /// The same in a Space's own settings, where a failure isn't spelled out.
    static func spaceSync(_ status: SyncStatus) -> String {
        if case .failed = status { return L("Problem") }
        return sync(status)
    }

    static func vault(_ s: SyncVault.State) -> String {
        switch s {
        case .newRecoveryKey: L("Set up")
        case .waitingForApproval(_, _, let declined): declined ? L("Declined") : L("Waiting for approval")
        case .failed: L("Problem")
        case .changed: L("Reset elsewhere")
        case .checking, .off: L(L("Checking…"))
        case .ready: L("On")
        }
    }
}

/// One synced Space's settings in words.
@MainActor
enum SpaceSettingsText {
    /// The three kinds of place, as the Mac's Space editor names them.
    static func kindTitle(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return L("No project folder") }
        if place.isServer { return L("Remote server (SSH)") }
        return L("Folder on a device running Melon")
    }

    static func kindSymbol(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return "square.dashed" }
        return place.isServer ? "server.rack" : "laptopcomputer"
    }

    static func locationFooter(_ space: SyncedSpace) -> String {
        if space.hasNoFolder {
            L("This Space has no project folder, so it doesn't belong to any one device. Its tabs sync everywhere. Terminals, agents and files are available in Melon on your computers, where each opens them in its own home folder.")
        } else if !space.hasServer {
            L("This Space has no folder or server: its web tabs sync, but it has no terminals, agents or files.")
        } else {
            L("Change where it runs from the Space's settings in Melon on any of your Macs.")
        }
    }

    static func identityFooter(_ space: SyncedSpace, owner: String?) -> String {
        space.hasNoFolder
            ? L("The name, icon and color are set in Melon on any of your computers.")
            : L("The name, icon and color are set on {owner}.", ["owner": owner ?? L("the computer that owns this Space")])
    }

    static func pairedServer(_ space: SyncedSpace, model: AppModel) -> PairedServer? {
        let servers = ServerList.servers(model)
        if let id = space.serverId { return servers.first { $0.id == id } }
        // A record that doesn't name its server yet: the paired server that lists this Space.
        return servers.first { $0.spaceIds.contains(space.id) }
    }

    static func connectionFooter(_ s: EnvironmentStatus, place: SpacePlace, link: LinkRoutes?) -> String {
        switch s {
        case .notShared: L("This phone can't open {subject}'s terminals, agents or files for this Space. Turn on Available on All My Devices, or give this phone access from the computer that owns it.", ["subject": place.subject])
        case .waitingForServer: L("This Space's record doesn't name its server yet. It connects once its owner computer syncs again.")
        case .requestingAccess: L("Waiting for another of your devices to let this phone in.")
        case .revoked: L("Access to this Space was removed on its server.")
        case .keyChanged: L("The server answered with a different identity. Check the server, then pair again.")
        case .needsPairing: L("Pair this phone with the server again.")
        case .connected(let route):
            switch route == .direct ? link?.active?.effectiveVia ?? .lan : nil {
            case .lan: L("Connected directly over your local network.")
            case .tailnet: L("Connected directly over Tailscale, end-to-end encrypted.")
            case .ipv6, .mapped: L("Connected directly over the internet, end-to-end encrypted.")
            case nil: L("Connected through the server's tunnel, end-to-end encrypted. The phone moves to a direct route when one becomes reachable.")
            }
        case .offline, .notConnected, .connecting: L("Terminals, agents and files run on {subject}. The phone connects when you open one.", ["subject": place.subject])
        }
    }

    static func accessFooter(_ space: SyncedSpace) -> String {
        space.availableOnAllDevices
            ? L("Any device signed in to your Melon account can open this Space's terminals, agents and files. Turning this off signs out the devices that were let in this way.")
            : space.environment == .local
            ? L("Only the computer this Space runs on can share its folder: turn this on there, in the Space's settings.")
            : L("Only devices given access to this Space can open its terminals, agents and files.")
    }

    static func syncFooter(_ space: SyncedSpace, owner: String?) -> String {
        space.isDetached
            ? L("Its owner stopped syncing this Space and kept the copies. This one no longer updates.")
            : space.hasNoFolder
            ? L("To stop syncing this Space, turn on Don't Sync This Space in its settings in Melon on one of your computers.")
            : L("To stop syncing this Space, turn on Don't Sync This Space in its settings on {owner}.", ["owner": owner ?? L("the computer that owns it")])
    }
}
