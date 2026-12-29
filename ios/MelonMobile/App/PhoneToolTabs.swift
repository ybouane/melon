import Foundation
import Observation
import MelonKit

/// Tool tabs the phone opened in a computer's Space (a terminal, an agent, Files…) from the address field. In a synced
/// Space they are synced records like the desktop's own tool tabs (its owner computer opens them too, on the same live
/// session); only when that isn't possible (sync off, a kept copy) do they stay here, on the phone, listed with the
/// Space's synced tabs ("Opened on this phone"). The tools themselves run on the computer as usual. A terminal keeps a
/// stable `phone-…` sid, so the same shell is still there when the tab is reopened.
@Observable @MainActor
final class PhoneToolDirectory: SpaceDirectory {
    let base: any SpaceDirectory
    private(set) var local: [SyncedTab] = [] { didSet { save() } }
    private static let key = "melon.phoneToolTabs"
    static let idPrefix = "phone-"

    init(base: any SpaceDirectory) {
        self.base = base
        if let data = UserDefaults.standard.data(forKey: Self.key), let tabs = try? JSONDecoder().decode([SyncedTab].self, from: data) {
            local = tabs
        }
    }

    private func save() {
        if let data = try? JSONEncoder().encode(local) { UserDefaults.standard.set(data, forKey: Self.key) }
    }

    func add(_ tab: SyncedTab) { local.append(tab) }

    // Synced Spaces, with the phone's own tool tabs added to their lists.
    var spaces: [SyncedSpace] { base.spaces }
    var syncStatus: SyncStatus { base.syncStatus }
    func tabs(in spaceId: String) -> [SyncedTab] {
        let mine = local.filter { $0.spaceId == spaceId && base.space(id: spaceId) != nil }
        return base.tabs(in: spaceId) + mine
    }
    func folders(in spaceId: String) -> [SyncedFolder] { base.folders(in: spaceId) }
    func split(of tab: SyncedTab) -> SplitLayout? { base.split(of: tab) }
    func leaves(of split: SplitLayout) -> [SyncedTab] { base.leaves(of: split) }
    func ownerName(of space: SyncedSpace) -> String? { base.ownerName(of: space) }
    func place(of space: SyncedSpace) -> SpacePlace { base.place(of: space) }
    func tab(id: String) -> SyncedTab? { local.first { $0.id == id } ?? base.tab(id: id) }

    func openWebTab(spaceId: String, url: String, title: String, listPinned: Bool) -> SyncedTab? {
        base.openWebTab(spaceId: spaceId, url: url, title: title, listPinned: listPinned)
    }
    /// The phone's own tool tabs keep their place here; everything else is the synced Space's.
    func reorder(spaceId: String, _ changes: [SidebarMove.Change]) {
        var synced: [SidebarMove.Change] = []
        for c in changes {
            if let i = local.firstIndex(where: { $0.id == c.id }) { local[i].order = c.order } else { synced.append(c) }
        }
        if !synced.isEmpty { base.reorder(spaceId: spaceId, synced) }
    }
    func updateWebTab(id: String, url: String, title: String) { base.updateWebTab(id: id, url: url, title: title) }
    func openToolTab(spaceId: String, kind: ToolKind, sid: String?, runId: String?, title: String) -> SyncedTab? {
        base.openToolTab(spaceId: spaceId, kind: kind, sid: sid, runId: runId, title: title)
    }
    func closeTab(id: String) {
        if local.contains(where: { $0.id == id }) { local.removeAll { $0.id == id } } else { base.closeTab(id: id) }
    }
    func setEverywhere(id: String, _ on: Bool) { base.setEverywhere(id: id, on) }
    func setPlacement(id: String, _ placement: SidebarPlacement) { base.setPlacement(id: id, placement) }
    func refresh() async { await base.refresh() }
    func setAvailableOnAllDevices(spaceId: String, _ on: Bool) { base.setAvailableOnAllDevices(spaceId: spaceId, on) }

    func status(for spaceId: String) -> EnvironmentStatus { base.status(for: spaceId) }
    func linkRoutes(for spaceId: String) -> LinkRoutes? { base.linkRoutes(for: spaceId) }
    func session(for spaceId: String) async throws -> RemoteSession { try await base.session(for: spaceId) }
    func reconnectAll() async { await base.reconnectAll() }
}

extension SyncedTab {
    /// A tool tab this phone opened itself (kept on the phone, never synced to the Space's other devices).
    var isPhoneOnly: Bool { id.hasPrefix(PhoneToolDirectory.idPrefix) }
}

/// The agents the address field can start a conversation with.
enum OmniAgent: String, CaseIterable, Hashable {
    case claude, codex
    var title: String { self == .claude ? "Claude" : "Codex" }
    var model: String { self == .claude ? "claude-opus-4-8" : "gpt-5-codex" }
}

extension AppModel {
    /// The selected Space runs on a computer whose tools the phone can open.
    var selectedSpaceHasTools: Bool { spaceHasTools(selectedSpaceId) }

    /// The Space has a server whose tools the phone can open: a remote server, a folder on another of the account's
    /// devices, or a folder of its owner computer — from the record's location when someone chose one, else its older
    /// fields (`SyncedSpace.hasServer`). Whether that server is online is the tool tab's business: it shows the
    /// connecting / offline state itself, so the tools are offered either way.
    func spaceHasTools(_ spaceId: String) -> Bool {
        guard spaceId != Self.privateSpaceId, let s = directory.space(id: spaceId) else { return false }
        return Self.offersTools(s) && directory is PhoneToolDirectory
    }

    /// The gate itself, for one Space.
    nonisolated static func offersTools(_ s: SyncedSpace) -> Bool { s.hasServer }

    /// The Space has notes on the phone: any Space synced here (not a kept copy), whether or not it has a folder or a
    /// computer online. Notes sync through Melon Cloud (docs/NOTES.md §7), never through the Space's server.
    func spaceHasNotes(_ spaceId: String) -> Bool {
        guard spaceId != Self.phoneSpaceId, spaceId != Self.privateSpaceId, let s = directory.space(id: spaceId) else { return false }
        return !s.isDetached
    }

    /// Opens a new tool tab in a Space: a fresh terminal, Files, Git, Notes, or an agent run that has started.
    func openNewTool(_ kind: ToolKind, in spaceId: String, sid: String? = nil, runId: String? = nil, title: String? = nil) {
        guard let dir = directory as? PhoneToolDirectory else { return }
        let sid = kind == .terminal ? (sid ?? "\(phoneTerminalSidPrefix)\(UUID().uuidString)") : nil
        let title = title ?? kind.recordTitle
        // Mobile is just another device: in a synced Space the tab syncs, and the Space's computer opens it as well.
        if let tab = dir.openToolTab(spaceId: spaceId, kind: kind, sid: sid, runId: runId, title: title) {
            open(synced: tab)
            return
        }
        let order = (dir.tabs(in: spaceId).map(\.order).max() ?? 0) + 1
        let id = "\(PhoneToolDirectory.idPrefix)\(UUID().uuidString)"
        let tab = SyncedTab(id: id, spaceId: spaceId, content: .tool(kind: kind, sid: sid, runId: runId, path: nil), title: title, order: order)
        dir.add(tab)
        open(synced: tab)
    }

    /// Starts an agent on the Space's computer with the typed request, then opens its conversation.
    func startAgent(_ agent: OmniAgent, prompt: String, in spaceId: String) async throws {
        let session = try await directory.session(for: spaceId)
        let run = try await session.call("agents.start", [
            "spaceId": .string(spaceId),
            "model": .string(agent.model),
            "request": ["cwd": ".", "prompt": .string(prompt), "extra": ["permissionMode": "auto"]],
        ])
        guard let runId = run["id"]?.string else { throw MelonKitError.server(code: "agent", message: L("The agent didn't start.")) }
        openNewTool(.agents, in: spaceId, runId: runId, title: String(prompt.prefix(60)))
    }

    /// Opens a new terminal in the Space and runs a command in it.
    func runInNewTerminal(_ command: String, in spaceId: String) async throws {
        let sid = "\(phoneTerminalSidPrefix)\(UUID().uuidString)"
        let session = try await directory.session(for: spaceId)
        // Start the shell first and type the command; the terminal tab then attaches to the same shell by its sid.
        let pty = try await session.terminal(spaceId: spaceId, sid: sid, cols: 48, rows: 30, resize: true)
        pty.send(command + "\r")
        try? await Task.sleep(for: .milliseconds(150))
        pty.close()
        openNewTool(.terminal, in: spaceId, sid: sid, title: command)
    }
}
