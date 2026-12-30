import AppKit
import SwiftUI

// Settings ▸ Agents: Melon's MCP server (docs/AGENT-SESSIONS.md §14). How to connect Claude Code / Codex to it, the
// MCP clients that may manage Melon's agents (and at what access), and the card a new `melon-mcp` bridge raises the
// first time it runs (`agentMcp.pairing`). Approvals are never answered over MCP: they stay with the person.

struct McpClientInfo: Codable, Identifiable, Hashable {
    var clientId: String
    var label: String
    var kind: String
    var access: String
    var threadId: String?
    var createdAt: Double
    var lastUsedAt: Double?
    var revokedAt: Double?
    var id: String { clientId }
}

struct McpPairingInfo: Codable, Identifiable, Hashable {
    var pairingId: String
    var label: String
    var cwd: String?
    var pid: Int?
    var requestedAt: Double
    var expiresAt: Double
    var id: String { pairingId }
}

struct McpConnectInfo: Codable, Hashable {
    var command: [String]?
    var claudeCode: String?
    var codexToml: String?
    var socket: String?
}

/// The access levels, lowest first (core/src/capabilities.ts MCP_ACCESS_LEVELS).
enum McpAccessLevel: String, CaseIterable, Identifiable {
    case readOnly = "read-only", ask = "approval-required", edits = "auto-accept-edits", auto, full = "full-access"
    var id: String { rawValue }
    var title: String {
        switch self {
        case .readOnly: return t("Read only")
        case .ask: return t("Ask first")
        case .edits: return t("Accept edits")
        case .auto: return t("Auto")
        case .full: return t("Full access")
        }
    }
    var detail: String {
        switch self {
        case .readOnly: return t("Lists, reads and waits on sessions. Changes nothing.")
        case .ask: return t("Also starts and messages sessions that ask you before they act.")
        case .edits: return t("Also sessions that edit files without asking.")
        case .auto: return t("Also sessions in Auto mode.")
        case .full: return t("Any session, including Full access ones.")
        }
    }
    static func title(_ raw: String) -> String { McpAccessLevel(rawValue: raw)?.title ?? raw }
}

extension Notification.Name {
    static let melonMcpClientsChanged = Notification.Name("melon.mcp.clients.changed")
}

struct AgentsSettingsPane: View {
    private let client = MelonClient()
    @State private var info: McpConnectInfo?
    @State private var clients: [McpClientInfo] = []
    @State private var newLabel = ""
    @State private var newAccess: McpAccessLevel = .ask
    @State private var issued: (label: String, token: String)?
    @State private var error: String?
    @State private var copied: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            Text(t("Agents can manage Melon's agent sessions over MCP: list and read them, start one, send it a message, wait for it. Melon's own agents can already; connect Claude Code or Codex in a terminal with the command below."))
                .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)

            DialogSection(title: t("Connect Claude Code or Codex"),
                          footer: t("The first time it runs, Melon asks you which access to give it. Codex: add the block to ~/.codex/config.toml.")) {
                DialogCard {
                    commandRow("Claude Code", icon: "terminal", text: info?.claudeCode)
                    commandRow("Codex", icon: "chevron.left.forwardslash.chevron.right", text: info?.codexToml)
                }
            }

            DialogSection(title: t("MCP clients"),
                          footer: t("Any program running as you can reach Melon's socket: an access level says what a client may do, it isn't a wall against your own programs. Approvals are never answered over MCP; they always wait for you.")) {
                DialogCard {
                    let external = clients.filter { $0.kind == "external" }
                    if external.isEmpty {
                        DialogRow(icon: "person.badge.key", title: t("No clients yet"), detail: t("Clients you allow or add appear here."))
                    }
                    ForEach(external) { c in clientRow(c) }
                    addRow
                }
                if let issued { tokenBox(issued.label, issued.token) }
                if let error {
                    Text(error).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFF8A80)).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .task { await refresh() }
        .onReceive(NotificationCenter.default.publisher(for: .melonMcpClientsChanged)) { _ in Task { await refresh() } }
    }

    private func refresh() async {
        if let i = await client.tryCall("agentMcp.connectInfo", as: McpConnectInfo.self) { info = i }
        if let list = await client.tryCall("agentMcp.clients", as: [McpClientInfo].self) { clients = list }
    }

    private func copy(_ text: String, _ key: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = key
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { if copied == key { copied = nil } }
    }

    @ViewBuilder private func commandRow(_ title: String, icon: String, text: String?) -> some View {
        DialogRow(icon: icon, title: title, detail: text ?? t("Melon couldn't find its MCP bridge in this build.")) {
            if let text {
                Button(copied == title ? t("Copied") : t("Copy")) { copy(text, title) }
                    .buttonStyle(SoftButton(prominent: false))
                    .help(t("Copy the command"))
            }
        }
        .textSelection(.enabled)
    }

    private func clientRow(_ c: McpClientInfo) -> some View {
        let used = c.lastUsedAt.map { t("last used ") + Date(timeIntervalSince1970: $0 / 1000).formatted(.relative(presentation: .numeric).locale(L10n.locale)) } ?? t("not used yet")
        return DialogRow(icon: "person.badge.key", title: c.label, detail: "\(McpAccessLevel.title(c.access)) · \(used)") {
            Button(t("Remove")) {
                Task {
                    do {
                        _ = try await client.callRaw("agentMcp.revoke", params: ["clientId": c.clientId])
                        await refresh()
                    } catch { self.error = error.localizedDescription }
                }
            }
            .buttonStyle(SoftButton(prominent: false, destructive: true))
            .help(t("It can't use Melon's agents any more"))
        }
    }

    private var addRow: some View {
        DialogRow(icon: "plus", title: t("Add a client"), detail: newAccess.detail) {
            HStack(spacing: 8) {
                TextField(t("Name"), text: $newLabel).textFieldStyle(.roundedBorder).frame(width: 140).onSubmit(add)
                DialogMenu(title: newAccess.title) {
                    ForEach(McpAccessLevel.allCases) { l in Button(l.title) { newAccess = l } }
                }
                .fixedSize()
                // Never squeezed by the longer words of other languages.
                Button(t("Add"), action: add).fixedSize().buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                    .disabled(newLabel.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
    }

    private func add() {
        let label = newLabel.trimmingCharacters(in: .whitespaces)
        guard !label.isEmpty else { return }
        Task {
            do {
                let data = try await client.callRaw("agentMcp.addClient", params: ["label": label, "access": newAccess.rawValue])
                struct Added: Decodable { var client: McpClientInfo; var token: String }
                let r = try JSONDecoder().decode(Added.self, from: data)
                issued = (r.client.label, r.token)
                newLabel = ""
                error = nil
                await refresh()
            } catch { self.error = error.localizedDescription }
        }
    }

    /// The token, shown once: the client reads it from MELON_MCP_TOKEN.
    private func tokenBox(_ label: String, _ token: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(t("Token for {label}", ["label": label])).font(.system(size: 12, weight: .semibold)).foregroundStyle(DialogTheme.text)
                Spacer()
                Button(copied == "token" ? t("Copied") : t("Copy")) { copy(token, "token") }.buttonStyle(SoftButton(prominent: false))
                Button(t("Done")) { issued = nil }.buttonStyle(SoftButton(prominent: false))
            }
            Text(token).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(DialogTheme.text).textSelection(.enabled)
                .lineLimit(2)
            Text(t("Shown once. Give it to the client as MELON_MCP_TOKEN in the environment of melon-mcp."))
                .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(DialogTheme.stroke))
    }
}

// MARK: - The pairing card (a bridge's first run)

@MainActor
enum McpPairingApprovals {
    private static let client = MelonClient()
    private static var expiry: [String: DispatchWorkItem] = [:]
    private static var deferred = Set<String>()

    /// An `agentMcp.pairing` event (or one found pending at launch).
    static func present(_ r: McpPairingInfo) {
        let remaining = r.expiresAt / 1000 - Date().timeIntervalSince1970
        guard remaining > 1, !deferred.contains(r.pairingId), !ApprovalPanels.isShowing(r.pairingId) else { return }
        let id = r.pairingId
        let view = McpPairingApprovalView(request: r,
                                          approve: { access in
                                              _ = try await client.callRaw("agentMcp.answerPairing", params: ["pairingId": id, "approve": true, "access": access.rawValue])
                                              resolved(id)
                                          },
                                          decline: {
                                              _ = try await client.callRaw("agentMcp.answerPairing", params: ["pairingId": id, "approve": false])
                                              resolved(id)
                                          },
                                          close: { ApprovalPanels.dismiss(id: id, byUser: true) })
        ApprovalPanels.show(id: id, view) { deferred.insert(id) }
        let work = DispatchWorkItem { resolved(id) }
        expiry[id] = work
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
    }

    static func resolved(_ pairingId: String) {
        expiry.removeValue(forKey: pairingId)?.cancel()
        ApprovalPanels.dismiss(id: pairingId)
        NotificationCenter.default.post(name: .melonMcpClientsChanged, object: nil)
    }

    static func showPending() async {
        guard let list = await client.tryCall("agentMcp.pairings", as: [McpPairingInfo].self) else { return }
        for r in list { present(r) }
    }
}

struct McpPairingApprovalView: View {
    let request: McpPairingInfo
    let approve: (McpAccessLevel) async throws -> Void
    let decline: () async throws -> Void
    let close: () -> Void
    @State private var access: McpAccessLevel = .ask

    var body: some View {
        ApprovalCard(icon: "sparkles",
                     title: t("{label} wants to manage Melon's agents", ["label": request.label]),
                     subtitle: t("An MCP client on this Mac{map}", ["map": request.cwd.map { " · \(($0 as NSString).abbreviatingWithTildeInPath)" } ?? ""]),
                     approveTitle: t("Allow"),
                     approve: { try await approve(access) },
                     decline: decline, close: close) {
            VStack(alignment: .leading, spacing: 8) {
                DialogMenu(title: access.title) {
                    ForEach(McpAccessLevel.allCases) { l in Button(l.title) { access = l } }
                }
                Text(access.detail + t(" Approvals always wait for you."))
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
                Text(t("If you didn't just start an agent that uses Melon, decline."))
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
