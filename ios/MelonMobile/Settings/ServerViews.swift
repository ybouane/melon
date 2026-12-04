import SwiftUI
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
}

/// A row in Settings › Servers.
struct ServerRow: View {
    var server: PairedServer
    var status: EnvironmentStatus
    var link: LinkRoutes? = nil

    var body: some View {
        LabeledContent {
            if case .notConnected = status {
                // Nothing on the phone is using it: no connection is kept open for it (one opens when a Space needs it).
                Text("Not in use").font(.subheadline).foregroundStyle(.tertiary)
            } else {
                ConnectionStatusLabel(status: status, link: link, font: .subheadline)
            }
        } label: {
            Label {
                Text(server.name)
            } icon: {
                Image(systemName: server.keyChanged ? "exclamationmark.shield.fill" : "desktopcomputer")
                    .foregroundStyle(server.keyChanged ? .orange : .accentColor)
            }
        }
    }
}

/// One server: its identity, status, addresses, the key-changed / pair-again warnings, and its actions.
struct ServerDetailView: View {
    let serverId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmForget = false

    private var server: PairedServer? { ServerList.servers(model).first { $0.id == serverId } }

    var body: some View {
        Form {
            if let server {
                let status = ServerList.status(model, server)
                let link = ServerList.link(model, server)
                if server.keyChanged {
                    Section { KeyChangedCard(name: server.name) }
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                } else if server.needsPairing {
                    Section {
                        NoticeCard(symbol: "qrcode.viewfinder", tint: .accentColor, title: "Pair Again",
                                   message: "\(server.name) was paired by an older version of Melon. Create a new pairing code on it and scan it with this phone.")
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                Section {
                    LabeledContent("Status") { ConnectionStatusLabel(status: status, link: link, font: .body) }
                    if let summary = RouteText.summary(link) {
                        LabeledContent("Route") {
                            Text(summary).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
                        }
                        .accessibilityIdentifier("server-active-route")
                    }
                    if let fp = server.fingerprint {
                        LabeledContent("Identity") {
                            Text(fp).font(.footnote.monospaced()).multilineTextAlignment(.trailing).textSelection(.enabled)
                        }
                    }
                    if case .offline(let why) = status, !why.isEmpty {
                        Text(why).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                if let link, !link.entries.isEmpty {
                    Section {
                        ForEach(link.entries) { entry in RouteRow(entry: entry, link: link) }
                    } header: {
                        Text("Routes")
                    } footer: {
                        Text("The phone uses the best route that answers and moves to a better one when it becomes reachable, such as when you get home. Every route is end-to-end encrypted and checked against the server's identity.")
                    }
                } else if !server.addresses.isEmpty {
                    Section("Addresses") {
                        ForEach(server.addresses, id: \.url) { route in
                            VStack(alignment: .leading, spacing: 2) {
                                Label(route.url, systemImage: RouteText.symbol(route))
                                    .font(.callout)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Text(Self.sourceText(route))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.leading, 34)
                            }
                        }
                    }
                }
                Section {
                    if server.keyChanged || server.needsPairing {
                        NavigationLink { PairView(initialLink: nil, embedded: true) } label: {
                            Label("Pair Again", systemImage: "qrcode.viewfinder")
                        }
                    } else {
                        NavigationLink { UpdateAddressView(serverId: server.id, serverName: server.name) } label: {
                            Label("Update Server Address", systemImage: "arrow.triangle.2.circlepath")
                        }
                        Button {
                            Task { await model.directory.reconnectAll() }
                        } label: {
                            Label("Reconnect", systemImage: "arrow.clockwise")
                        }
                    }
                } footer: {
                    if !server.keyChanged && !server.needsPairing {
                        Text("If the server moved (a new network, a new tunnel), scan its pairing code again or paste its address. This doesn't pair the phone again.")
                    }
                }
                Section {
                    Button("Forget Server", role: .destructive) { confirmForget = true }
                } footer: {
                    Text("This phone stays authorized on the server until it is removed there.")
                }
            } else {
                ContentUnavailableView("Server Forgotten", systemImage: "desktopcomputer")
            }
        }
        .navigationTitle(server?.name ?? "Server")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Forget \(server?.name ?? "this server")?", isPresented: $confirmForget, titleVisibility: .visible) {
            Button("Forget", role: .destructive) {
                Task {
                    if !model.isDemo { await model.services?.environments.forget(environmentId: serverId) }
                    dismiss()
                }
            }
        } message: {
            Text("Its Spaces stop opening on this phone until you pair again.")
        }
    }

    static func sourceText(_ r: MelonKit.Route) -> String {
        let kind = r.kind == .tunnel ? "Internet tunnel" : "Direct, \(RouteText.name(r).lowercased())"
        return "\(kind), \(RouteText.source(r))"
    }
}

/// One route of a server: what it is, its address, and its last check (or that the session runs over it).
struct RouteRow: View {
    var entry: LinkRoutes.Entry
    var link: LinkRoutes

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: RouteText.symbol(entry.route))
                .foregroundStyle(entry.state == .active ? Color.accentColor : .secondary)
                .frame(width: 22)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(RouteText.name(entry.route)).font(.callout)
                Text(entry.route.kind == .tunnel ? entry.route.host : "\(entry.route.host), \(RouteText.source(entry.route))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 8)
            Text(RouteText.state(entry, link: link))
                .font(.caption)
                .foregroundStyle(stateColor)
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
        }
        .accessibilityElement(children: .combine)
    }

    private var stateColor: Color {
        switch entry.state {
        case .active: Color(red: 0.30, green: 0.80, blue: 0.45)
        case .reachable: .secondary
        case .unreachable, .notChecked: Color.secondary.opacity(0.7)
        }
    }
}

/// The key-changed warning. Melon never re-pins on its own.
struct KeyChangedCard: View {
    var name: String
    var body: some View {
        NoticeCard(symbol: "exclamationmark.shield.fill", tint: .orange, title: "Server Identity Changed",
                   message: "\(name) answered with a different identity key than the one this phone paired with. The server may have been reinstalled, or something may be impersonating it. Melon stopped connecting to it. Check the server, then pair again with a new code.")
            .accessibilityIdentifier("key-changed-warning")
    }
}

struct NoticeCard: View {
    var symbol: String
    var tint: Color
    var title: String
    var message: String

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: symbol)
                .font(.title2)
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.headline)
                Text(message).font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        .glassEffect(.regular.tint(tint.opacity(0.18)), in: .rect(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// "Update server address": a pairing link or a `wss://` address for an already-paired server, scanned or pasted.
struct UpdateAddressView: View {
    let serverId: String
    let serverName: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var scanning = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 16) {
            if scanning {
                QRScannerView { code in
                    guard PairLink.looksLikeLink(code) else { return }
                    text = code
                    scanning = false
                    save()
                } denied: {
                    scanning = false
                    error = "Allow camera access in Settings to scan, or paste the address."
                }
                .aspectRatio(1, contentMode: .fit)
                .clipShape(.rect(cornerRadius: 28, style: .continuous))
                .padding(.horizontal, 20)
            }
            Text("Paste the server's pairing link or its address (wss://…). The phone keeps its pairing; only the way to reach \(serverName) changes.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)
            TextField("melon://pair… or wss://…", text: $text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .padding(.horizontal, 16)
                .frame(minHeight: 48)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.horizontal, 20)
                .onSubmit { save() }
                .accessibilityIdentifier("server-address-field")
            if let error {
                Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center).padding(.horizontal, 28)
            }
            HStack(spacing: 12) {
                Button(scanning ? "Stop Scanning" : "Scan Code", systemImage: "qrcode.viewfinder") { scanning.toggle() }
                    .buttonStyle(.glass)
                Button {
                    save()
                } label: {
                    if busy { ProgressView() } else { Text("Update") }
                }
                .buttonStyle(.glassProminent)
                .disabled(text.trimmingCharacters(in: .whitespaces).isEmpty || busy)
            }
            Spacer(minLength: 0)
        }
        .padding(.top, 16)
        .animation(.smooth, value: scanning)
        .navigationTitle("Server Address")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func save() {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                if !model.isDemo {
                    guard let hub = model.services?.environments else { throw MelonKitError.cloudUnavailable }
                    try await hub.updateAddress(serverId: serverId, input: text)
                }
                Haptics.success()
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
