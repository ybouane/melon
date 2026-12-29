import SwiftUI
import MelonKit

/// A synced Space's tool tab, full screen with its own top bar (no browser footer).
struct ToolScreen: View {
    let tabId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationStack {
            if let tab = model.directory.tab(id: tabId), let kind = tab.toolKind {
                ToolShell(tab: tab, kind: kind)
            } else {
                StateView(symbol: "xmark.square", title: L("Tab Closed"), message: L("This tab was closed on your computer."),
                          actionTitle: L("Open Spaces")) { model.showDrawer() }
                    .toolbar { SpacesToolbarButton() }
            }
        }
    }
}

/// The leading "Spaces" button every tool's bar carries: back to the drawer hub (where a browser's tabs button sits).
struct SpacesToolbarButton: ToolbarContent {
    @Environment(AppModel.self) private var model
    var body: some ToolbarContent {
        // On the iPad the sidebar is the Spaces list: the button only shows while the sidebar is away.
        ToolbarItem(placement: .topBarLeading) {
            if !model.padLayout {
            // One tap: the Spaces drawer. Two: a new tab on This Phone, address field open.
            Image(systemName: "square.on.square")
                .frame(width: 34, height: 34)
                .contentShape(.rect)
                .onTapGesture(count: 2) { model.quickPhoneTab() }
                .onTapGesture { model.showDrawer() }
                .accessibilityElement()
                .accessibilityAddTraits(.isButton)
                .accessibilityLabel(L("Spaces and tabs"))
                .accessibilityAction { model.showDrawer() }
                .accessibilityAction(named: "New Tab on \(ThisDevice.spaceName)") { model.quickPhoneTab() }
            }
        }
    }
}

extension View {
    /// The Spaces button beside the back button of a screen pushed inside a tool (a folder, a file, a diff, a note), so
    /// the Spaces drawer (and, tapped twice, a new tab) is one tap away from any depth.
    func spacesButtonBesideBack() -> some View { toolbar { SpacesToolbarButton() } }
}

/// The consistent mini-app container: title, Spaces button, and the environment's connection states as friendly
/// screens with Retry. The tool's content gets the live session once connected.
struct ToolShell: View {
    let tab: SyncedTab
    let kind: ToolKind
    @Environment(AppModel.self) private var model
    @State private var session: RemoteSession?
    @State private var error: String?
    @State private var attempt = 0

    var body: some View {
        let status = model.directory.status(for: tab.spaceId)
        Group {
            if kind == .notes {
                // Notes live on the phone and sync through Melon Cloud: no connection to the Space's computer.
                NotesHomeView(spaceId: tab.spaceId, initialNote: tab.toolParam("note"))
            } else if !kind.hasMobileView {
                StateView(symbol: kind.symbol, title: L("Open on Your Computer"),
                          message: L("{title} isn't available on the phone yet. It's running on {computer}.", ["title": kind.title, "computer": computer]))
            } else if let session {
                ZStack(alignment: .top) {
                    content(session)
                    ConnectionBanner(status: status, computer: computer) { retry() }
                }
            } else {
                connectionState(status)
            }
        }
        .navigationTitle(kind == .notes ? L("Notes") : model.shownTitle(tab))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { if kind != .notes { SpacesToolbarButton() } }
        .task(id: attempt) { await connect() }
        .onChange(of: status) { _, s in
            if case .connected = s, session == nil { retry() }
        }
    }

    /// Where the Space's tools run, as sentences name it: its server ("devbox", "the server") or its owner computer.
    private var computer: String { model.directory.place(ofSpace: tab.spaceId).subject }
    private var computerTitle: String { computer.prefix(1).uppercased() + computer.dropFirst() }
    /// The computer that owns the Space (it gives out access), wherever the Space runs.
    private var owner: String {
        model.directory.space(id: tab.spaceId).flatMap { model.directory.ownerName(of: $0) } ?? L("your computer")
    }

    private var spaceName: String { model.directory.space(id: tab.spaceId)?.name ?? L("this Space") }
    /// Opened straight on its server by any device of the account: no other device is involved (or named).
    private var availableToAll: Bool { model.directory.space(id: tab.spaceId)?.availableOnAllDevices ?? false }

    private func retry() { error = nil; attempt += 1 }

    private func connect() async {
        guard kind.hasMobileView, kind != .notes, session == nil else { return }
        do {
            session = try await model.directory.session(for: tab.spaceId)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    @ViewBuilder private func content(_ session: RemoteSession) -> some View {
        let ctx = ToolContext(session: session, spaceId: tab.spaceId, tab: tab, computer: computer)
        switch kind {
        case .terminal: TerminalToolView(ctx: ctx)
        case .agents: AgentToolView(ctx: ctx)
        case .git: GitToolView(ctx: ctx)
        case .files: FilesToolView(ctx: ctx)
        case .editor:
            if let path = tab.content.editorPath { FileEditorView(ctx: ctx, path: path) } else { FilesToolView(ctx: ctx) }
        default: EmptyView()
        }
    }

    @ViewBuilder private func connectionState(_ status: EnvironmentStatus) -> some View {
        switch status {
        case .requestingAccess:
            StateView(symbol: "lock.open", title: L("Waiting for {owner}", ["owner": owner]),
                      message: L("Melon on {owner} is giving this phone access to {spaceName}. Keep Melon open there.", ["owner": owner, "spaceName": spaceName]), progress: true)
        case .waitingForServer:
            StateView(symbol: "server.rack", title: L("Waiting for This Space's Server"),
                      message: L("{spaceName}'s server hasn't published it to your account yet. Once it does, this phone connects to it directly.", ["spaceName": spaceName]),
                      actionTitle: L("Try Again")) { retry() }
        case .connecting:
            StateView(symbol: "antenna.radiowaves.left.and.right", title: L("Connecting to {computer}…", ["computer": computer]), progress: true)
        case .offline(let why):
            StateView(symbol: "moon.zzz", title: L("{computerTitle} Is Offline", ["computerTitle": computerTitle]), message: why.isEmpty ? L("Wake it or check its network, then try again.") : why,
                      actionTitle: L("Try Again")) { retry() }
        case .revoked:
            StateView(symbol: "hand.raised", title: L("Access Removed"),
                      message: availableToAll
                          ? L("{computerTitle} doesn't let this phone into {spaceName}. Check that “Available on all my devices” is on for it.", ["computerTitle": computerTitle, "spaceName": spaceName])
                          : L("This phone no longer has access to {spaceName}. Turn on sync for it again on {owner}.", ["spaceName": spaceName, "owner": owner]),
                      actionTitle: L("Try Again")) { retry() }
        case .keyChanged:
            StateView(symbol: "exclamationmark.shield", title: L("Server Identity Changed"),
                      message: L("The server running {spaceName} answered with a different identity key than the one this phone trusts, so Melon stopped connecting. Check the server, then pair again.", ["spaceName": spaceName]),
                      actionTitle: L("Review")) { model.sheet = .settings }
        case .needsPairing:
            StateView(symbol: "qrcode.viewfinder", title: L("Pair Again"),
                      message: L("This phone was paired with {computer} by an older Melon. Create a new pairing code there and scan it.", ["computer": computer]),
                      actionTitle: L("Pair")) { model.sheet = .pair(nil) }
        case .notShared, .notConnected:
            if let error {
                StateView(symbol: "icloud.slash", title: L("Not Available"), message: error, actionTitle: L("Try Again")) { retry() }
            } else {
                StateView(symbol: "link", title: L("Connecting to {computer}…", ["computer": computer]), progress: true)
            }
        case .connected:
            if let error {
                StateView(symbol: "exclamationmark.triangle", title: L("Couldn't Connect"), message: error, actionTitle: L("Try Again")) { retry() }
            } else {
                StateView(symbol: "link", title: L(L("Opening…")), progress: true)
            }
        }
    }
}

/// A slim banner over a connected tool when the environment drops (the session reconnects on its own).
private struct ConnectionBanner: View {
    var status: EnvironmentStatus
    var computer: String
    var retry: () -> Void

    var body: some View {
        if let text {
            Button(action: retry) {
                HStack(spacing: 8) {
                    if case .connecting = status { ProgressView().controlSize(.small) } else { Image(systemName: "wifi.slash") }
                    Text(text).font(.footnote.weight(.medium)).lineLimit(1)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .frame(minHeight: 34)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .capsule)
            .padding(.top, 6)
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityHint(L("Tries to reconnect"))
        }
    }

    private var text: String? {
        switch status {
        case .connected, .notShared, .notConnected: nil
        case .connecting: L("Reconnecting to {computer}…", ["computer": computer])
        case .requestingAccess: L("Waiting for access…")
        case .waitingForServer: L("Waiting for this Space's server")
        case .offline: L("{value} is offline", ["value": computer.prefix(1).uppercased() + computer.dropFirst()])
        case .revoked: L("Access removed")
        case .keyChanged: L("Server identity changed")
        case .needsPairing: L("Pair this phone again")
        }
    }
}
