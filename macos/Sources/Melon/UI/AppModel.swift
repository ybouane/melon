import Foundation
import SwiftUI
import Combine

/// Space → web-profile mapping (spaceId → profileId), so the engine partitions tabs by PROFILE (shared
/// cookies/cache/extensions across spaces with the same profileId) instead of by space. Populated from
/// the Core's spaces list; `EngineWebTab` reads it when creating a WebContents.
@MainActor enum SpaceProfiles { static var map: [String: String] = [:]
    /// The web profile a Space uses: the one it shares, else its own id.
    static func profile(of spaceId: String) -> String { map[spaceId].flatMap { $0.isEmpty ? nil : $0 } ?? spaceId }
    /// The profile browsing history is kept under; nil (no Space) means history of no particular profile.
    static func historyProfile(_ spaceId: String?) -> String? { spaceId.map(profile(of:)) }
    static let changed = Notification.Name("melonSpaceProfilesChanged")
    /// A Space (its id, the object) is being deleted: favorites of every Space move out of it.
    static let deleted = Notification.Name("melonSpaceDeleted")
    /// Every Space stored on this Mac, once per launch: tabs of any other are leftovers of a deleted one.
    static let stored = Notification.Name("melonSpacesStored") }

/// A running/known agent run surfaced in the Activity panel (§13.1).
struct AgentRunInfo: Identifiable, Equatable {
    let id: String
    var title: String
    var state: String       // thinking | running | waiting | done | error
    var spaceId: String?
}

/// A selectable agent model (from `agents.models`): the UI picks a model, the Core routes it to the
/// right harness (Claude Code / Codex / Cursor / OpenCode).
struct AgentModelOption: Identifiable, Equatable {
    let id: String          // e.g. "claude-opus-4-8"
    var label: String
    var harness: String
    var available: Bool
}

/// One entry in an agent run's live conversation (a normalized AgentEvent rendered for the console).
struct AgentLogEntry: Identifiable, Equatable {
    let id = UUID()
    enum Kind: Equatable { case message, toolCall, toolResult, permission, usage, status, file, session }
    var kind: Kind
    var text: String
    var role: String?       // message: user/assistant/system
    var tool: String?       // toolCall / permission
    var requestId: String?  // permission: id to respond to
    var resolved: Bool = false   // permission answered
    var isError: Bool = false
    var state: String?      // status
}

/// Observable state backing the native chrome. Reads Spaces and
/// activity from the Core via MelonClient; the web content area renders the panes.
@MainActor
final class AppModel: ObservableObject {
    @Published var connected = false
    /// Supervised Core process state (drives the non-blocking "Core restarting" banner).
    @Published var coreStatus: CoreStatus = .starting
    /// Set by the AppDelegate; invoked by the banner's Retry button after the supervisor gave up.
    var retryCore: (() -> Void)?
    func refreshSoon() { Task { await refresh() } }
    @Published var spaces: [Space] = []
    /// The active Space. Persisted so reopening the app returns to the LAST active Space (not the first),
    /// and so the launch frame-color cache matches it (no neutral flash). See restore in `refresh()`.
    /// Sent once `activeSpaceId` holds the new Space, in the same turn (`$activeSpaceId` sends before it does).
    let activeSpaceDidChange = PassthroughSubject<Void, Never>()
    @Published var activeSpaceId: String? {
        willSet {
            if newValue != activeSpaceId { Diagnostics.shared.trail("space") }
            if let from = spaces.firstIndex(where: { $0.id == activeSpaceId }), let to = spaces.firstIndex(where: { $0.id == newValue }) {
                spaceSlideForward = to >= from
            }
        }
        didSet {
            guard let id = activeSpaceId else { return }
            AppDefaults.store.set(id, forKey: "melon.lastActiveSpaceId")
            // Switching to a remote space brings it online right away (unless you disconnected it).
            if id != oldValue {
                activeSpaceDidChange.send()
                if connected { connectIfRemote(id) } else { connectWhenUp = true }
            }
        }
    }
    private func connectIfRemote(_ id: String) {
        if let s = spaces.first(where: { $0.id == id }), s.folder?.ssh != nil || s.folder?.environmentId != nil,
           remoteConn[id]?.state != .disconnected { connectSpace(id) }
    }
    /// The Spaces as the Core last listed them, so the window opens on the right Space with its tabs, colour and profile
    /// before the Core answers; without them it opened on no Space and switched once the list arrived.
    private static let spacesCacheKey = "melon.spacesCache"
    private var connectWhenUp = false
    /// SSH hosts from ~/.ssh/config, for the remote-space picker (loaded lazily by the Space editor).
    @Published var sshHosts: [SshHost] = []
    /// Live connection state of each REMOTE space (from the Core's supervisor: environment link or SSH probe).
    @Published var remoteConn: [String: RemoteConn] = [:]
    /// Whether a remote space's host is reachable right now (the sidebar's green marker).
    var sshConnected: [String: Bool] { remoteConn.mapValues { $0.state == .connected } }
    /// Named, shareable web profiles (loaded for the Space editor's profile picker).
    @Published var profiles: [ProfileInfo] = []
    /// Live agent runs + terminal count from the Core's activity snapshot (drives the Activity panel, §13).
    @Published var agentRuns: [AgentRunInfo] = []
    @Published var terminalCount = 0

    /// Agent console state: selectable models + per-run live conversation logs, so you can
    /// START an agent and watch it stream from inside the running app (not just see status).
    @Published var agentModels: [AgentModelOption] = []
    /// Each run's console log. Kept in its own store, not published here: it changes on every streamed agent event, and
    /// everything that watches the app model (the sidebar in every window) would redraw with it.
    var agentLog: [String: [AgentLogEntry]] {
        get { AgentLogStore.shared.log }
        set { AgentLogStore.shared.log = newValue.mapValues { $0.count > AgentLogStore.cap ? Array($0.suffix(AgentLogStore.cap)) : $0 } }
    }
    /// The run currently shown in the agent console.
    @Published var activeRunId: String?

    let client = MelonClient()

    /// Before the window's first render: open on the Spaces the Core listed last time.
    func loadCachedSpaces() {
        if spaces.isEmpty, let data = AppDefaults.store.data(forKey: Self.spacesCacheKey),
           let list = try? JSONDecoder().decode([Space].self, from: data), !list.isEmpty {
            apply(list)
        }
    }

    func start() {
        client.onConnected = { [weak self] up in
            Task { @MainActor in
                self?.connected = up
                if up {
                    await self?.refresh()
                    await self?.showPendingSshPasswords()
                    await PairingApprovals.showPending()   // deduplicated by request id across windows
                    await McpPairingApprovals.showPending()
                }
            }
        }
        client.onEvent = { [weak self] event, payload in
            Task { @MainActor in self?.handleEvent(event, payload) }
        }
        client.connect()
    }

    func refresh() async {
        do {
            // Decode per-element (FailableDecodable): a single malformed space.json must never throw away
            // the WHOLE list — that's what was silently blanking the sidebar's space bar.
            let raw = try await client.callRaw("spaces.list")
            let list = (try JSONDecoder().decode([FailableDecodable<Space>].self, from: raw)).compactMap(\.value)
            apply(list)
            await dropLeftoverTabs()
            if let data = try? JSONEncoder().encode(list) { AppDefaults.store.set(data, forKey: Self.spacesCacheKey) }
            // A Space chosen before the Core was up (the one from the cache) couldn't be brought online then.
            if connectWhenUp, let id = activeSpaceId { connectWhenUp = false; connectIfRemote(id) }
        } catch {
            NSLog("%@", "[Melon] spaces.list failed: \(error.localizedDescription)")
        }
        // Seed the Activity panel with the current snapshot (events keep it live afterward).
        if let data = await client.tryRaw("activity.snapshot"),
           let snap = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { applySnapshot(snap) }
        checkRemoteConnections()
    }

    private var droppedLeftovers = false
    /// Older versions kept a deleted Space's tabs in the session. The ids are the stored folders, not `spaces`: a
    /// Space whose record can't be read is still there and keeps its tabs.
    private func dropLeftoverTabs() async {
        guard !droppedLeftovers, let ids = await client.tryCall("spaces.storedIds", as: [String].self) else { return }
        droppedLeftovers = true
        NotificationCenter.default.post(name: SpaceProfiles.stored, object: Set(ids))
    }

    private func apply(_ list: [Space]) {
        if spaces != list { spaces = list }
        // Refresh the space→profile map so engine tabs partition by the right (possibly shared) profile.
        let profiles = Dictionary(list.map { ($0.id, $0.profileId) }, uniquingKeysWith: { a, _ in a })
        if profiles != SpaceProfiles.map {
            SpaceProfiles.map = profiles
            NotificationCenter.default.post(name: SpaceProfiles.changed, object: nil)
        }
        if activeSpaceId == nil || !list.contains(where: { $0.id == activeSpaceId }) {
            // Return to the LAST active Space if it still exists, else the first.
            let saved = AppDefaults.store.string(forKey: "melon.lastActiveSpaceId")
            activeSpaceId = (saved != nil && list.contains { $0.id == saved }) ? saved : list.first?.id
        }
    }

    /// Load every remote space's connection state; the Core keeps it fresh afterwards with `remote.status` events
    /// (it reconnects dropped links by itself, with backoff).
    func checkRemoteConnections() {
        Task {
            if let list = await client.tryCall("remote.spaceStatus", params: [:], as: [RemoteConn].self) { applyRemote(list) }
        }
    }

    private func applyRemote(_ list: [RemoteConn]) {
        let next = Dictionary(list.map { ($0.spaceId, $0) }, uniquingKeysWith: { a, _ in a })
        if next != remoteConn { remoteConn = next }
    }

    /// Whether a space has been manually disconnected (drives the Connect/Disconnect menu item).
    func isDisconnected(_ id: String) -> Bool { remoteConn[id]?.state == .disconnected }

    /// Disconnect a remote space WITHOUT closing it: drop its live ssh terminals and its environment link (agents keep
    /// running on the host). The space stays in the sidebar until you connect it again.
    func disconnectSpace(_ id: String) {
        Task {
            _ = await client.tryCall("ssh.disconnect", params: ["spaceId": id], as: [String: Int]?.self)
            if let list = await client.tryCall("remote.disconnectSpace", params: ["spaceId": id], as: [RemoteConn].self) { applyRemote(list) }
        }
    }

    /// Connect (or reconnect right now) a remote space: starts its environment, bootstrapping one on first use.
    func connectSpace(_ id: String) {
        Task {
            if let list = await client.tryCall("remote.connectSpace", params: ["spaceId": id], as: [RemoteConn].self) { applyRemote(list) }
        }
    }

    /// Parse an activity snapshot dict (agent runs + terminals) into the published state.
    private func applySnapshot(_ snap: [String: Any]) {
        if let agents = snap["agents"] as? [[String: Any]] {
            for a in agents {
                if let id = a["id"] as? String { AgentBadges.shared.note(id, state: (a["state"] as? String) ?? "running", spaceId: a["spaceId"] as? String, unseen: a["unseen"] as? Bool, attended: a["attended"] as? Bool ?? false) }
            }
            let runs = agents.map { a in
                AgentRunInfo(id: (a["id"] as? String) ?? UUID().uuidString,
                             title: (a["title"] as? String) ?? (a["adapterId"] as? String) ?? t("Agent"),
                             state: (a["state"] as? String) ?? "running",
                             spaceId: a["spaceId"] as? String)
            }
            // Only a real change is published: snapshots come with every change to any run (while an agent streams,
            // many a second), and each publish redraws the sidebar of every window.
            if runs != agentRuns { agentRuns = runs }
        }
        if let terms = snap["terminals"] as? [[String: Any]], terms.count != terminalCount { terminalCount = terms.count }
    }

    /// Last ambient state we notified per run, so we ping once per transition (not per event).
    private var lastAgentState: [String: String] = [:]

    private var reloadQueued = false

    private func handleEvent(_ event: String, _ payload: Data) {
        switch event {
        case "space.updated", "space.removed":
            // Changes often come together (a reorder, a sync round): one reload covers them.
            guard !reloadQueued else { break }
            reloadQueued = true
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 50_000_000)
                self?.reloadQueued = false
                await self?.refresh()
            }
        case "activity.updated":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let snap = obj["snapshot"] as? [String: Any] {
                applySnapshot(snap)
            }
        case "agent.updated":
            // Native notification on the ambient transitions (§13.3): needs-you / finished.
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let run = obj["run"] as? [String: Any], let id = run["id"] as? String, let state = run["state"] as? String {
                AgentBadges.shared.note(id, state: state, spaceId: run["spaceId"] as? String,
                                        unseen: run["unseen"] as? Bool, attended: run["attended"] as? Bool ?? false)
            }
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let run = obj["run"] as? [String: Any],
               let id = run["id"] as? String,
               let state = run["state"] as? String, lastAgentState[id] != state {
                lastAgentState[id] = state
                let title = (run["title"] as? String) ?? t("Agent")
                // A device where someone is working in the session has it in front of them: no ping anywhere else.
                if run["attended"] as? Bool == true {
                } else if state == "waiting" || state == "error" {
                    Notifier.post(title: t("Agent needs you"), body: title)
                } else if state == "done" {
                    Notifier.post(title: t("Agent finished"), body: title)
                }
            }
        case "agent.event":
            // The live, normalized agent stream — append it to the run's console log.
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let runId = obj["runId"] as? String,
               let event = obj["event"] as? [String: Any] {
                appendAgentEvent(runId: runId, event)
            }
        case "remote.status":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let arr = obj["spaces"], let data = SafeJSON.data(arr),
               let list = try? JSONDecoder().decode([RemoteConn].self, from: data) {
                applyRemote(list)
            }
        case "pairing.request":
            // A new device used an invitation to this Mac and waits for approval (docs/REMOTE-PROTOCOL.md §6).
            if let r = try? JSONDecoder().decode(PairingRequestInfo.self, from: payload) { PairingApprovals.present(r) }
        case "pairing.resolved":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any], let id = obj["requestId"] as? String {
                PairingApprovals.resolved(id)
            }
        case "agentMcp.pairing":
            // A melon-mcp bridge's first run: ask which access to give it (docs/AGENT-SESSIONS.md §14.3).
            if let r = try? JSONDecoder().decode(McpPairingInfo.self, from: payload) { McpPairingApprovals.present(r) }
        case "agentMcp.pairingResolved":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any], let id = obj["pairingId"] as? String {
                McpPairingApprovals.resolved(id)
            }
        case "agentMcp.clientsChanged":
            NotificationCenter.default.post(name: .melonMcpClientsChanged, object: nil)
        case "remote.server":
            NotificationCenter.default.post(name: .melonRemoteServer, object: nil)
        case "ssh.passwordRequest":
            // A connection to a host was refused and a password would get in: ask for it, the way ssh would in Terminal.
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let id = obj["requestId"] as? String, let host = obj["host"] as? String {
                askSshPassword(id: id, host: host, attempt: (obj["attempt"] as? Int) ?? 1, reason: obj["reason"] as? String)
            }
        case "ssh.passwordSettled":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any], let id = obj["requestId"] as? String {
                SshPasswordPrompt.dismiss(id: id)
            }
        case "privacy.denied":
            // macOS refused a device's request on this Mac (a protected folder): the person may be away; tell them.
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] { RemoteAccessPrep.refused(obj) }
        case "notify":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let title = obj["title"] as? String {
                Notifier.post(title: title, body: (obj["body"] as? String) ?? "")
            }
        default:
            break
        }
    }

    func createSpace(id: String? = nil, name: String, folder: String?, icon: String? = nil, accent: String? = nil, accent2: String? = nil, background: String? = nil, ssh: String? = nil,
                     profileId: String? = nil, importExtensionsFromDefault: Bool = false, sync: SpaceSync? = nil,
                     folderBinding: [String: Any]? = nil, created: ((Space) -> Void)? = nil) {
        var params: [String: Any] = ["name": name]
        if let sync { params["sync"] = sync.dict }
        if let id { params["id"] = id }
        if let folder, !folder.isEmpty {
            var fb: [String: Any] = ["path": folder]
            if let ssh, !ssh.isEmpty { fb["ssh"] = ssh }
            params["folder"] = fb
        }
        // A whole binding (a synced copy that runs on its server through account access).
        if let folderBinding { params["folder"] = folderBinding }
        if let icon, !icon.isEmpty { params["icon"] = icon }
        if let accent, !accent.isEmpty { params["accent"] = accent }
        if let accent2, !accent2.isEmpty { params["accent2"] = accent2 }
        if let background, !background.isEmpty { params["background"] = background }
        if let profileId, !profileId.isEmpty { params["profileId"] = profileId }
        Telemetry.shared.track("space_create", ["folder": folder?.isEmpty == false, "remote": ssh?.isEmpty == false, "count": spaces.count + 1])
        Task {
            let createdCallback = created
            let created = await client.tryCall("spaces.create", params: params, as: Space.self)
            // The Core assigns the final profileId (an own profile == the new space's id). Import the
            // Default profile's extensions into it now that we know it.
            if importExtensionsFromDefault, let pid = created?.profileId {
                _ = EngineBridge.shared.engine?.importExtensions?(intoProfileId: pid)
            }
            await refresh()
            if let made = created, let done = createdCallback { done(made) }
        }
    }

    /// Load ~/.ssh/config hosts (for the remote-space picker).
    func loadSshHosts() {
        Task {
            if let hosts = await client.tryCall("ssh.hosts", params: [:], as: [SshHost].self) { sshHosts = hosts }
        }
    }

    /// Load named, shareable web profiles (for the Space editor's profile picker).
    func loadProfiles() {
        Task {
            if let ps = await client.tryCall("profiles.list", params: [:], as: [ProfileInfo].self) { profiles = ps }
        }
    }

    /// Create a named profile and return it (so the editor can immediately select it).
    func createProfile(_ name: String) async -> ProfileInfo? {
        let p = await client.tryCall("profiles.create", params: ["name": name], as: ProfileInfo.self)
        if let p { profiles.append(p) }
        return p
    }

    /// Connect to a host without prompting: its OS, or what went wrong and what to offer.
    func checkSsh(_ host: String) async -> SshCheckResult {
        (await client.tryCall("ssh.check", params: ["host": host], as: SshCheckResult.self))
            ?? SshCheckResult(ok: false, error: t("Melon's background service didn't answer."), kind: "ssh")
    }
    func resolveSsh(_ host: String) async -> SshResolved? {
        await client.tryCall("ssh.resolve", params: ["host": host], as: SshResolved?.self) ?? nil
    }
    func sshHostKeys(_ host: String) async -> [SshHostKey] {
        await client.tryCall("ssh.hostKeys", params: ["host": host], as: [SshHostKey].self) ?? []
    }
    /// Trust a host seen for the first time, after its fingerprint was shown.
    func trustSsh(_ host: String, fingerprints: [String]) async -> SshCheckResult {
        (await client.tryCall("ssh.trust", params: ["host": host, "fingerprints": fingerprints], as: SshCheckResult.self))
            ?? SshCheckResult(ok: false, error: t("Melon's background service didn't answer."), kind: "ssh")
    }
    /// Put this Mac's key on the host with the account password (used once, never kept).
    func setupSshKey(_ host: String, password: String) async -> SshCheckResult {
        (await client.tryCall("ssh.setupKey", params: ["host": host, "password": password], as: SshCheckResult.self))
            ?? SshCheckResult(ok: false, error: t("Melon's background service didn't answer."), kind: "ssh")
    }
    /// Sign in with the account password for this session: the Core keeps it in memory and uses it for every connection.
    func signInSsh(_ host: String, password: String) async -> SshCheckResult {
        (await client.tryCall("ssh.signIn", params: ["host": host, "password": password], as: SshCheckResult.self))
            ?? SshCheckResult(ok: false, error: t("Melon's background service didn't answer."), kind: "ssh")
    }
    func signOutSsh(_ host: String) async {
        _ = await client.tryCall("ssh.signOut", params: ["host": host], as: [String: Bool].self)
    }
    private func askSshPassword(id: String, host: String, attempt: Int, reason: String? = nil) {
        let client = client
        let reply: (String?) -> Void = { pw in
            Task { _ = await client.tryCall("ssh.answerPassword", params: ["requestId": id, "password": pw ?? NSNull()], as: [String: Bool].self) }
        }
        Task {
            // A remembered password answers the first ask. Asked again means it no longer works: forget it and ask.
            if SshPasswordStore.has(host) {
                if attempt == 1, let pw = await SshPasswordStore.load(host) { reply(pw); return }
                if attempt > 1 { SshPasswordStore.delete(host) }
            }
            SshPasswordPrompt.present(id: id, host: host, attempt: attempt, reason: reason, model: self) { pw, remember in
                if let pw {
                    if remember { SshPasswordStore.save(host, pw) } else { SshPasswordStore.delete(host) }
                }
                reply(pw)
            }
        }
    }
    /// A request made while the event stream was down would otherwise wait unseen until it timed out.
    private func showPendingSshPasswords() async {
        struct Req: Decodable { var requestId: String; var host: String; var attempt: Int; var reason: String? }
        for r in await client.tryCall("ssh.pendingPasswords", as: [Req].self) ?? [] {
            askSshPassword(id: r.requestId, host: r.host, attempt: r.attempt, reason: r.reason)
        }
    }
    func listRemoteDir(_ host: String, _ path: String) async -> RemoteDirListing? {
        await client.tryCall("ssh.listDir", params: ["host": host, "path": path], as: RemoteDirListing.self)
    }

    /// Update a Space's fields (name / accent / icon) — Arc-style space customization.
    func updateSpace(_ id: String, _ patch: [String: Any]) {
        Task {
            _ = await client.tryCall("spaces.update", params: ["id": id, "patch": patch], as: Space?.self)
            await refresh()
        }
    }
    func renameSpace(_ id: String, to name: String) { guard !name.isEmpty else { return }; updateSpace(id, ["name": name]) }
    func setSpaceAccent(_ id: String, _ hex: String) { updateSpace(id, ["accent": hex]) }
    func setSpaceIcon(_ id: String, _ icon: String) { updateSpace(id, ["icon": icon]) }
    /// Show a saved icon right away, so the editor's preview doesn't flick back to the old one until the Core answers.
    func showSavedIcon(_ id: String, _ icon: String) {
        if let i = spaces.firstIndex(where: { $0.id == id }), spaces[i].icon != icon { spaces[i].icon = icon }
    }

    /// Live, UNSAVED accent preview for the space being edited. Published separately (not by mutating
    /// `spaces`, which would animate the frame and lag behind a drag) so the window can repaint INSTANTLY
    /// on every wheel update. The window controller applies it non-animated; nil reverts to the saved colour.
    @Published var livePreviewAccent: LivePreview? = nil
    struct LivePreview: Equatable { var id: String; var hex: String?; var hex2: String?; var background: String? }
    func previewAccent(_ id: String, _ hex: String?, hex2: String? = nil, background: String? = nil) {
        livePreviewAccent = LivePreview(id: id, hex: hex, hex2: hex2, background: background)
    }
    /// Which way the sidebar's contents slide on a Space switch: toward the switcher's direction of travel.
    private(set) var spaceSlideForward = true
    func endLivePreview() { livePreviewAccent = nil; livePreviewIcon = nil }

    /// The icon picked in the Space editor, shown on the switcher and the sidebar header before it's saved.
    @Published var livePreviewIcon: (id: String, icon: String)? = nil
    func previewIcon(_ id: String, _ icon: String) { livePreviewIcon = (id, icon) }
    /// The icon to draw for a Space: the editor's unsaved pick while it's being edited, else the saved one.
    func shownIcon(_ space: Space) -> String? {
        if let p = livePreviewIcon, p.id == space.id { return p.icon }
        return space.icon
    }

    /// Reorder the spaces IN MEMORY only (live drag feedback) — no Core round-trip.
    func reorderSpacesLocal(_ orderedIds: [String]) {
        let rank = Dictionary(uniqueKeysWithValues: orderedIds.enumerated().map { ($0.element, $0.offset) })
        spaces.sort { (rank[$0.id] ?? .max) < (rank[$1.id] ?? .max) }
    }

    /// Persist the final spaces ORDER (on drop) so it survives relaunch.
    func reorderSpaces(_ orderedIds: [String]) {
        reorderSpacesLocal(orderedIds)
        Task { _ = await client.tryCall("spaces.reorder", params: ["order": orderedIds], as: Bool?.self) }
    }

    /// Delete a Space; switches the active Space if the deleted one was active.
    func deleteSpace(_ id: String) {
        NotificationCenter.default.post(name: SpaceProfiles.deleted, object: id)
        Task {
            _ = await client.tryCall("spaces.delete", params: ["id": id], as: Space?.self)
            await refresh()
            if !spaces.contains(where: { $0.id == activeSpaceId }) { activeSpaceId = spaces.first?.id }
        }
    }

    /// Arc-like accent palette for the Space color picker.
    static var accentPalette: [(name: String, hex: String)] { [
        (t("Green"), "7AC74F"), (t("Blue"), "4F8FF7"), (t("Purple"), "9B6DF3"), (t("Pink"), "F36DAE"),
        (t("Orange"), "F2994A"), (t("Red"), "EB5757"), (t("Teal"), "2FC4B2"), (t("Gray"), "8A8A92"),
    ] }
}

/// One remote space's connection, as the Core's supervisor reports it (`remote.spaceStatus` / `remote.status`).
struct RemoteConn: Decodable, Equatable {
    enum State: String, Decodable { case connected, connecting, reconnecting, offline, disconnected }
    let spaceId: String
    let host: String?
    let via: String
    let state: State
    let detail: String?
    /// ms since epoch.
    let since: Double
    let retryAt: Double?
    /// The Core stopped retrying by itself (a problem only the person can fix, or too many failures in a row);
    /// `detail` says why and Connect tries again.
    var stopped: Bool? = nil
    /// The failure's kind when stopped ("missing-library", "ssh-auth", "key-changed", "incompatible", …).
    var failure: String? = nil
    /// While connected: the route (tunnel, local network, Tailscale, …) and its latency.
    var route: ActiveRouteInfo? = nil
}

/// What an agent badge shows (see AgentBadgeView): the most urgent thing to look at, and whether anything still runs.
/// A Space's or the app's badge combines its runs' (`merge`).
struct AgentBadge: Equatable {
    enum Attention: Int, Comparable {
        case none = 0, done, failed, needsYou
        static func < (a: Attention, b: Attention) -> Bool { a.rawValue < b.rawValue }
    }
    var attention: Attention = .none
    var running = false
    var isEmpty: Bool { attention == .none && !running }

    mutating func merge(_ o: AgentBadge) {
        attention = max(attention, o.attention)
        running = running || o.running
    }

    /// Spoken form ("agent working, has updates").
    var label: String {
        var parts: [String] = []
        switch attention {
        case .needsYou: parts.append(t("an agent needs you"))
        case .failed: parts.append(t("an agent stopped with an error"))
        case .done: parts.append(t("agent has updates"))
        case .none: break
        }
        if running { parts.append(t("agent working")) }
        return parts.joined(separator: ", ")
    }
}

/// The agent console's log per run, apart from the app model so its constant updates redraw only the console.
@MainActor
final class AgentLogStore: ObservableObject {
    static let shared = AgentLogStore()
    /// Entries kept per run: the console shows the recent part; older ones are in the conversation itself.
    static let cap = 400
    @Published var log: [String: [AgentLogEntry]] = [:]
}

/// Agent activity for the badges on tab and Space icons, shared by every window: each run's last state and Space,
/// local (activity snapshots) and remote (relayed `agent.updated`).
@MainActor
final class AgentBadges: ObservableObject {
    static let shared = AgentBadges()
    @Published private(set) var runStates: [String: (state: String, spaceId: String?)] = [:]
    /// Runs whose turn ended while they weren't on screen: done → "has updates", error → "needs you". Cleared when
    /// the run's tab is shown or the run starts another turn.
    @Published private(set) var unseenRuns: [String: AgentBadge.Attention] = [:]
    /// Each window's agent runs on screen right now (registered by the window controllers).
    var visibleProviders: [ObjectIdentifier: () -> Set<String>] = [:]
    private func visibleRuns() -> Set<String> { visibleProviders.values.reduce(into: Set<String>()) { $0.formUnion($1()) } }

    private static let busyStates: Set<String> = ["thinking", "running", "waiting"]

    /// Record a run's state; a turn that ends off screen leaves the run unseen.
    /// `unseen`: what the Core says (a device that has the session open clears it for all; nil from an older Core).
    /// `attended`: a device is working in it now, so its ending isn't news.
    func note(_ id: String, state: String, spaceId: String?, unseen: Bool? = nil, attended: Bool = false) {
        let prev = runStates[id]?.state
        if prev != state || runStates[id]?.spaceId != spaceId { runStates[id] = (state, spaceId ?? runStates[id]?.spaceId) }
        if unseen == false, unseenRuns[id] != nil { unseenRuns[id] = nil }
        guard prev != state else { return }
        if Self.busyStates.contains(state) {
            if unseenRuns[id] != nil { unseenRuns[id] = nil }
        } else if let prev, Self.busyStates.contains(prev), state == "done" || state == "error", !visibleRuns().contains(id), !attended, unseen != false {
            unseenRuns[id] = state == "error" ? .failed : .done
        }
    }

    /// The runs now on screen have been seen.
    func markRunsSeen(_ ids: Set<String>) {
        for id in ids where unseenRuns[id] != nil { unseenRuns[id] = nil }
    }

    /// One run's badge: waiting on you (a permission or question), working, or finished with output not seen yet.
    func badge(run id: String) -> AgentBadge {
        guard let s = runStates[id]?.state else { return AgentBadge() }
        switch s {
        case "waiting": return AgentBadge(attention: .needsYou)
        case "thinking", "running": return AgentBadge(running: true)
        default: return AgentBadge(attention: unseenRuns[id] ?? .none)
        }
    }

    /// A Space's badge: all its runs combined.
    func badge(space id: String) -> AgentBadge {
        var b = AgentBadge()
        for (rid, r) in runStates where r.spaceId == id { b.merge(badge(run: rid)) }
        return b
    }

    /// The app's badge (the Dock icon): every run combined, and how many want a look (unseen results, waiting on you).
    func appBadge() -> (badge: AgentBadge, count: Int) {
        var b = AgentBadge(), n = 0
        for rid in runStates.keys {
            let one = badge(run: rid)
            b.merge(one)
            if one.attention != .none { n += 1 }
        }
        return (b, n)
    }

    /// The single-status form some callers still read.
    func status(run id: String) -> AmbientStatus {
        let b = badge(run: id)
        return b.attention == .needsYou || b.attention == .failed ? .needsYou : b.running ? .running : b.attention == .done ? .doneUnseen : .idle
    }

    /// A Space's badge rolls up its runs: needs you > working > has updates.
    func status(space id: String) -> AmbientStatus {
        var best = AmbientStatus.idle
        for (rid, r) in runStates where r.spaceId == id {
            switch status(run: rid) {
            case .needsYou: return .needsYou
            case .running: best = .running
            case .doneUnseen where best == .idle: best = .doneUnseen
            default: break
            }
        }
        return best
    }
}
