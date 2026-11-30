import SwiftUI
import MelonKit

/// One synced Space's settings: what it is, where it runs, how this phone is connected to it, and who may open it.
/// App-wide things (account, servers, browsing, privacy) stay in Settings.
struct SpaceSettingsView: View {
    let spaceId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let space = model.directory.space(id: spaceId) {
                    form(space)
                } else {
                    ContentUnavailableView("Space Not Synced", systemImage: "rectangle.stack.badge.minus",
                                           description: Text("This Space is no longer synced to this phone."))
                }
            }
            .navigationTitle("Space Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    private func form(_ space: SyncedSpace) -> some View {
        let place = model.directory.place(of: space)
        let status = model.directory.status(for: spaceId)
        let link = model.directory.linkRoutes(for: spaceId)
        let owner = model.directory.ownerName(of: space)
        let hasServer = space.hasServer
        return Form {
            identity(space, owner: owner)

            Section {
                LabeledContent {
                    Text(locationKindTitle(space, place: place)).foregroundStyle(.secondary)
                } label: {
                    Label("Kind", systemImage: locationSymbol(space, place: place))
                }
                // No folder: it runs on no particular device (each computer opens its tools itself).
                if !space.hasNoFolder {
                LabeledContent {
                    HStack(spacing: 6) {
                        if !place.isServer, hasServer {
                            Circle().fill(statusDot(status)).frame(width: 7, height: 7).accessibilityHidden(true)
                        }
                        Text(place.subject).foregroundStyle(.secondary)
                    }
                } label: {
                    Label("Runs On", systemImage: place.isServer ? "server.rack" : "desktopcomputer")
                }
                }
                if let path = space.folderPath, hasServer {
                    LabeledContent {
                        Text(path).font(.callout.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    } label: {
                        Label("Folder", systemImage: "folder")
                    }
                }
                if space.onRemoteServer, let host = SpacePlace.displayName(space.hostLabel), host != place.subject {
                    LabeledContent {
                        Text(host).foregroundStyle(.secondary)
                    } label: {
                        Label("SSH Host", systemImage: "terminal")
                    }
                }
                if space.onRemoteServer, let owner {
                    LabeledContent {
                        Text(owner).foregroundStyle(.secondary)
                    } label: {
                        Label("Set Up From", systemImage: "laptopcomputer")
                    }
                }
            } header: {
                Text("Location")
            } footer: {
                if space.hasNoFolder {
                    Text("This Space has no project folder, so it doesn't belong to any one device. Its tabs sync everywhere. Terminals, agents and files are available in Melon on your computers, where each opens them in its own home folder.")
                } else if !hasServer {
                    Text("This Space has no folder or server: its web tabs sync, but it has no terminals, agents or files.")
                } else {
                    Text("Change where it runs from the Space's settings in Melon on any of your Macs.")
                }
            }

            if hasServer {
                Section {
                    LabeledContent("Status") { ConnectionStatusLabel(status: status, link: link, font: .body) }
                    if status.isConnected, let summary = RouteText.summary(link) {
                        LabeledContent("Route") {
                            Text(summary).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
                        }
                    }
                    if case .offline(let why) = status, !why.isEmpty {
                        Text(why).font(.footnote).foregroundStyle(.secondary)
                    }
                    if status != .notShared, status != .connecting {
                        Button {
                            Task {
                                await model.directory.reconnectAll()
                                // A Space never connected has no link to re-probe yet: open one.
                                _ = try? await model.directory.session(for: spaceId)
                            }
                        } label: {
                            Label(EnvironmentStatusText.connectTitle(status), systemImage: "arrow.clockwise")
                        }
                    }
                    if let server = pairedServer(space) {
                        NavigationLink { ServerDetailView(serverId: server.id) } label: {
                            Label("Server Details", systemImage: "info.circle")
                        }
                    }
                } header: {
                    Text("Connection")
                } footer: {
                    Text(connectionFooter(status, place: place, link: link))
                }
            }

            if !space.isDetached, hasServer {
                Section {
                    Toggle(isOn: Binding(get: { space.availableOnAllDevices },
                                         set: { model.directory.setAvailableOnAllDevices(spaceId: spaceId, $0) })) {
                        Label("Available on All My Devices", systemImage: "laptopcomputer.and.iphone")
                    }
                } header: {
                    Text("Access")
                } footer: {
                    Text(space.availableOnAllDevices
                         ? "Any device signed in to your Melon account can open this Space's terminals, agents and files. Turning this off signs out the devices that were let in this way."
                         : "Only devices given access to this Space can open its terminals, agents and files.")
                }
            }

            Section {
                if space.isDetached {
                    Label("No longer synced — kept as a copy", systemImage: "link.badge.plus")
                } else {
                    LabeledContent {
                        Text(syncSummary).foregroundStyle(.secondary)
                    } label: {
                        Label("Synced", systemImage: "arrow.triangle.2.circlepath")
                    }
                }
            } header: {
                Text("Sync")
            } footer: {
                Text(space.isDetached
                     ? "Its owner stopped syncing this Space and kept the copies. This one no longer updates."
                     : space.hasNoFolder
                     ? "To stop syncing this Space, turn on Don't Sync This Space in its settings in Melon on one of your computers."
                     : "To stop syncing this Space, turn on Don't Sync This Space in its settings on \(owner ?? "the computer that owns it").")
            }
        }
    }

    /// The Space as its owner set it up: icon, name, color. Edited on the computer that owns it.
    private func identity(_ space: SyncedSpace, owner: String?) -> some View {
        let theme = model.theme(for: spaceId)
        return Section {
            HStack(spacing: 14) {
                // A swatch of the Space's own surface, with its ink, as its window looks on the Mac.
                SpaceIcon(icon: space.icon, image: space.iconImage, name: space.name, size: 24)
                    .foregroundStyle(theme.inkIsDark ? Color.black.opacity(0.85) : .white)
                    .frame(width: 48, height: 48)
                    .background { SpaceBackgroundView.surface(theme) }
                    .clipShape(.rect(cornerRadius: 14, style: .continuous))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(space.name).font(.title3.weight(.semibold))
                    Text(model.directory.place(of: space).title).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 4)
            .accessibilityElement(children: .combine)
        } footer: {
            Text(space.hasNoFolder
                 ? "The name, icon and color are set in Melon on any of your computers."
                 : "The name, icon and color are set on \(owner ?? "the computer that owns this Space").")
        }
    }

    /// The three kinds of place, as the Mac's Space editor names them.
    private func locationKindTitle(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return "No project folder" }
        if place.isServer { return "Remote server (SSH)" }
        return "Folder on a device running Melon"
    }

    private func locationSymbol(_ space: SyncedSpace, place: SpacePlace) -> String {
        if !space.hasServer { return "square.dashed" }
        return place.isServer ? "server.rack" : "laptopcomputer"
    }

    private func statusDot(_ s: EnvironmentStatus) -> Color {
        switch s {
        case .connected: .green
        case .offline, .revoked, .keyChanged: .red
        case .connecting, .requestingAccess, .waitingForServer: .orange
        default: .secondary
        }
    }

    private func pairedServer(_ space: SyncedSpace) -> PairedServer? {
        let servers = ServerList.servers(model)
        if let id = space.serverId { return servers.first { $0.id == id } }
        // A record that doesn't name its server yet: the paired server that lists this Space.
        return servers.first { $0.spaceIds.contains(space.id) }
    }

    private func connectionFooter(_ s: EnvironmentStatus, place: SpacePlace, link: LinkRoutes?) -> String {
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

    private var syncSummary: String {
        switch model.directory.syncStatus {
        case .off: "Off"
        case .syncing: "Syncing…"
        case .upToDate(let at): "Up to date · \(RelativeTime.string(at))"
        case .offline: "Offline"
        case .failed: "Problem"
        case .locked: "Needs approval"
        }
    }
}

#Preview("Space Settings") {
    let model = AppModel(services: nil, directory: DemoSpaceDirectory(), phone: PhoneStore(empty: true), isDemo: true)
    return SpaceSettingsView(spaceId: "server").environment(model)
}
