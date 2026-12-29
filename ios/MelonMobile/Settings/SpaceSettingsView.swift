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
                    ContentUnavailableView(L("Space Not Synced"), systemImage: "rectangle.stack.badge.minus",
                                           description: Text(L("This Space is no longer synced to this phone.")))
                }
            }
            .navigationTitle(L("Space Settings"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } } }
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
                    Text(SpaceSettingsText.kindTitle(space, place: place)).foregroundStyle(.secondary)
                } label: {
                    Label(L("Kind"), systemImage: SpaceSettingsText.kindSymbol(space, place: place))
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
                    Label(L("Runs On"), systemImage: place.isServer ? "server.rack" : "desktopcomputer")
                }
                }
                if let path = space.folderPath, hasServer {
                    LabeledContent {
                        Text(path).font(.callout.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    } label: {
                        Label(L("Folder"), systemImage: "folder")
                    }
                }
                if space.onRemoteServer, let host = SpacePlace.displayName(space.hostLabel), host != place.subject {
                    LabeledContent {
                        Text(host).foregroundStyle(.secondary)
                    } label: {
                        Label(L("SSH Host"), systemImage: "terminal")
                    }
                }
                if space.onRemoteServer, let owner {
                    LabeledContent {
                        Text(owner).foregroundStyle(.secondary)
                    } label: {
                        Label(L("Set Up From"), systemImage: "laptopcomputer")
                    }
                }
            } header: {
                Text(L("Location"))
            } footer: {
                Text(SpaceSettingsText.locationFooter(space))
            }

            if hasServer {
                Section {
                    LabeledContent(L("Status")) { ConnectionStatusLabel(status: status, link: link, font: .body) }
                    if status.isConnected, let summary = RouteText.summary(link) {
                        LabeledContent(L("Route")) {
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
                    if let server = SpaceSettingsText.pairedServer(space, model: model) {
                        NavigationLink { ServerDetailView(serverId: server.id) } label: {
                            Label(L("Server Details"), systemImage: "info.circle")
                        }
                    }
                } header: {
                    Text(L("Connection"))
                } footer: {
                    Text(SpaceSettingsText.connectionFooter(status, place: place, link: link))
                }
            }

            if !space.isDetached, hasServer {
                Section {
                    Toggle(isOn: Binding(get: { space.availableOnAllDevices },
                                         set: { model.directory.setAvailableOnAllDevices(spaceId: spaceId, $0) })) {
                        Label(L("Available on All My Devices"), systemImage: "laptopcomputer.and.iphone")
                    }
                    // A computer's folder is shared only by that computer: from here it can be switched off, not on.
                    .disabled(space.environment == .local && !space.availableOnAllDevices)
                } header: {
                    Text(L("Access"))
                } footer: {
                    Text(SpaceSettingsText.accessFooter(space))
                }
            }

            Section {
                if space.isDetached {
                    Label(L("No longer synced — kept as a copy"), systemImage: "link.badge.plus")
                } else {
                    LabeledContent {
                        Text(SettingsText.spaceSync(model.directory.syncStatus)).foregroundStyle(.secondary)
                    } label: {
                        Label(L("Synced"), systemImage: "arrow.triangle.2.circlepath")
                    }
                }
            } header: {
                Text(L("Sync"))
            } footer: {
                Text(SpaceSettingsText.syncFooter(space, owner: owner))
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
            Text(SpaceSettingsText.identityFooter(space, owner: owner))
        }
    }

    private func statusDot(_ s: EnvironmentStatus) -> Color {
        switch s {
        case .connected: .green
        case .offline, .revoked, .keyChanged: .red
        case .connecting, .requestingAccess, .waitingForServer: .orange
        default: .secondary
        }
    }
}

#Preview("Space Settings") {
    let model = AppModel(services: nil, directory: DemoSpaceDirectory(), phone: PhoneStore(empty: true), isDemo: true)
    return SpaceSettingsView(spaceId: "server").environment(model)
}
