import AppKit
import Combine
import SwiftUI

/// Settings → Connections: remote servers (SSH / local network / Cloudflare tunnel), their ordered routes and identity,
/// this Mac as a Melon Server (remote access, pairing, authorized devices) and the background service. A separate window
/// from the basic Settings form because it is an operational surface (live state, logs), not a handful of preferences.
@MainActor
final class ConnectionsWindowController: NSWindowController {
    static let shared = ConnectionsWindowController()
    convenience init() {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 640),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        win.title = L10n.t("Connections"); win.center(); win.setFrameAutosaveName("MelonConnections")
        win.contentView = NSHostingView(rootView: ConnectionsView())
        self.init(window: win)
    }
    func present() { showWindow(nil); window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
}

struct ConnectionsView: View {
    @StateObject private var m: ConnectionsModel
    @State private var sshHost = ""
    @State private var installService = false
    @State private var pairLink = ""
    @State private var showLog: EnvironmentInfo?
    @State private var addressFor: EnvironmentInfo?
    @State private var renaming: DeviceRecord?
    @State private var revoking: DeviceRecord?
    /// Previews / screenshots pass a pre-filled model and skip polling the Core.
    private let live: Bool

    init(model: ConnectionsModel? = nil) {
        _m = StateObject(wrappedValue: model ?? ConnectionsModel())
        live = model == nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let e = m.error { banner(e, icon: "exclamationmark.triangle.fill", tint: .orange) { m.error = nil } }
                if let n = m.notice { banner(n, icon: "checkmark.circle.fill", tint: .green) { m.notice = nil } }
                if let w = m.waitingForApproval { waitingBanner(w) }
                environmentsSection
                if !m.pendingRevocations.isEmpty { pendingRevocationsSection }
                addSection
                thisComputerSection
                devicesSection
                serviceSection
            }
            .padding(22)
        }
        .frame(minWidth: 640, minHeight: 480)
        .onAppear { if live { m.startPolling() } }
        .onDisappear { if live { m.stopPolling() } }
        .sheet(item: $showLog) { env in DiagnosticsSheet(env: env, model: m) }
        .sheet(item: $addressFor) { env in UpdateAddressSheet(env: env, model: m) }
        .sheet(item: $renaming) { d in RenameDeviceSheet(device: d, model: m) }
        .confirmationDialog(L10n.t("Revoke {name}?", ["name": revoking?.name ?? L10n.t("this device")]), isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
                            presenting: revoking) { d in
            Button(L10n.t("Revoke Access"), role: .destructive) { Task { await m.revoke(d) } }
            Button(L10n.t("Cancel"), role: .cancel) {}
        } message: { d in
            Text(d.basis == "account"
                 ? L10n.t("Its open terminals and agent sessions on this Mac close at once. It is also signed out of your Melon account, so it can't come back on its own.")
                 : L10n.t("Its open terminals and agent sessions on this Mac close at once. Pairing it again needs a new invitation and your approval."))
        }
    }

    // MARK: Remote servers
    private var environmentsSection: some View {
        let used = m.environments.filter(\.inUse)
        let unused = m.environments.filter { !$0.inUse }
        return Group {
            header(L10n.t("Servers"), "server.rack", L10n.t("The computers your Spaces run on. Each keeps its own files, terminals and agents; Melon reaches it the fastest way it can."))
            if m.environments.isEmpty {
                Text(L10n.t("No servers yet. Add one over SSH below, or pair with a link from another device.")).font(.callout).foregroundStyle(.secondary)
            }
            ForEach(used) { env in
                EnvironmentCard(env: env, model: m, showLog: { showLog = env }, updateAddress: { addressFor = env })
            }
            if !unused.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("Not used by any Space")).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(.secondary)
                    Text(L10n.t("Their Space was deleted or moved, or they were added for a Space that isn't here. Melon doesn't connect to them until something needs them; remove the ones you don't need."))
                        .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }.padding(.top, 4)
                ForEach(unused) { env in
                    EnvironmentCard(env: env, model: m, showLog: { showLog = env }, updateAddress: { addressFor = env })
                }
            }
        }
    }

    private var pendingRevocationsSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
                Label(L10n.t("Revocations waiting for a server"), systemImage: "clock.badge.exclamationmark").font(.system(size: 12, weight: .semibold))
                Text(L10n.t("These servers were offline when access was revoked. Melon applies each revocation the next time it reaches the server."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                ForEach(m.pendingRevocations) { r in
                    HStack(spacing: 8) {
                        Image(systemName: "nosign").foregroundStyle(.orange)
                        Text(r.name).font(.system(size: 12, weight: .medium))
                        Text(r.edPub == nil ? L10n.t("every device given this Space") : L10n.t("one device")).font(.system(size: 11)).foregroundStyle(.secondary)
                        Text(L10n.t("Space {prefix}…", ["prefix": r.spaceId.prefix(8)])).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
                        Spacer()
                        Text(Date(timeIntervalSince1970: r.at / 1000).formatted(.relative(presentation: .named).locale(L10n.locale))).font(.system(size: 10.5)).foregroundStyle(.secondary)
                    }
                }
            }.padding(6).frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: Add
    private var addSection: some View {
        Group {
            header(L10n.t("Add a server"), "plus.circle", L10n.t("SSH needs only inbound SSH on the host: Melon installs or reuses Melon Server there and tunnels to it."))
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Menu {
                            ForEach(m.sshHosts, id: \.self) { h in Button(h) { sshHost = h } }
                        } label: { Label(sshHost.isEmpty ? L10n.t("Choose from ~/.ssh/config") : sshHost, systemImage: "terminal") }
                            .menuStyle(.borderlessButton).fixedSize()
                        TextField(L10n.t("alias or user@host"), text: $sshHost).textFieldStyle(.roundedBorder)
                        Button { Task { await m.addSsh(host: sshHost, installService: installService); sshHost = "" } } label: {
                            if m.busy.contains("addSsh") { ProgressView().controlSize(.small) } else { Text(L10n.t("Connect over SSH")) }
                        }.disabled(sshHost.isEmpty || m.busy.contains("addSsh"))
                    }
                    Toggle(L10n.t("Install as a background service (keeps agents and terminals running when you disconnect)"), isOn: $installService)
                        .font(.system(size: 12))
                    Divider()
                    Text(L10n.t("Pair with a link — for a server you set up yourself (no Melon account needed). Create the link on the server with “Pair a device”, or run `melon-service pair` there."))
                        .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        TextField(L10n.t("melon://pair?v=2&…"), text: $pairLink).textFieldStyle(.roundedBorder)
                            .font(.system(size: 12, design: .monospaced))
                        Button { let l = pairLink; pairLink = ""; Task { await m.pair(link: l) } } label: {
                            if m.busy.contains("pair") { ProgressView().controlSize(.small) } else { Text(L10n.t("Pair")) }
                        }.disabled(!pairLink.trimmingCharacters(in: .whitespaces).hasPrefix("melon://pair") || m.busy.contains("pair"))
                    }
                }.padding(6)
            }
        }
    }

    // MARK: This computer
    private var thisComputerSection: some View {
        Group {
            header(L10n.t("This computer"), "laptopcomputer", L10n.t("Let your other devices use this Mac as a Melon Server. Every connection is end-to-end encrypted and needs a device you approved; the route only carries it."))
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    if let l = m.local, let fp = l.fingerprint {
                        HStack(spacing: 6) {
                            Text(L10n.t("Server identity")).font(.system(size: 11)).foregroundStyle(.secondary)
                            Text(fp).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
                        }
                    }
                    Toggle(L10n.t("Reachable through a Cloudflare tunnel"), isOn: Binding(get: { m.access?.settings.tunnel ?? false }, set: { v in Task { await m.setTunnel(v) } }))
                        .disabled(m.busy.contains("access") || m.access == nil)
                    if let a = m.access, a.settings.tunnel { tunnelStatus(a.tunnel) }
                    Toggle(L10n.t("Direct access (local network, Tailscale, IPv6)"), isOn: Binding(get: { m.access?.settings.direct ?? false }, set: { v in Task { await m.setDirect(v) } }))
                        .disabled(m.busy.contains("access") || m.access == nil)
                    if m.access?.settings.directChoice == nil {
                        Text(L10n.t("On whenever the tunnel is: your devices on the same network (or tailnet) connect straight to this Mac, and the tunnel is the fallback. Connections are end-to-end encrypted and only your devices are let in."))
                            .font(.system(size: 10.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.leading, 20)
                    }
                    if let a = m.access, a.settings.direct {
                        let urls = a.endpoint?.urls.filter { $0.kind == "direct" } ?? []
                        if urls.isEmpty {
                            Text(a.listening ? L10n.t("Listening; no local address found yet.") : L10n.t("Starting…")).font(.system(size: 11)).foregroundStyle(.secondary)
                        }
                        ForEach(urls, id: \.url) { u in
                            HStack(spacing: 6) {
                                Text(RouteKindLabel.name("direct", via: u.via)).font(.system(size: 10.5)).foregroundStyle(.secondary).frame(width: 128, alignment: .leading)
                                Text(u.url).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
                            }
                            .padding(.leading, 20)
                        }
                        Toggle(L10n.t("Ask the router to forward a port (NAT-PMP / UPnP)"), isOn: Binding(get: { m.access?.settings.portMapping ?? false }, set: { v in Task { await m.setPortMapping(v) } }))
                            .disabled(m.busy.contains("access"))
                        portMappingStatus(a.portMapping)
                    }
                    if m.access == nil {
                        Text(L10n.t("Melon Server isn't available in this Core.")).font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                    Divider()
                    pairDevice
                }.padding(6)
            }
        }
    }

    /// What the router said: the public address it forwards, or why it can't (carrier NAT, no NAT-PMP/UPnP).
    @ViewBuilder private func portMappingStatus(_ p: PortMappingInfo?) -> some View {
        if let p, p.state != "off" {
            let text: String = {
                switch p.state {
                case "mapped": return p.mapping.map { L10n.t("Forwarded from {externalIp}:{externalPort} ({protocol})", ["externalIp": $0.externalIp, "externalPort": $0.externalPort, "protocol": $0.protocol == "upnp" ? "UPnP" : "NAT-PMP"]) } ?? L10n.t("Forwarded")
                case "mapping": return L10n.t("Asking the router…")
                default: return L10n.t("Not available: {reason}", ["reason": p.reason ?? L10n.t("the router didn't answer")])
                }
            }()
            Text(text).font(.system(size: 10.5)).foregroundStyle(p.state == "failed" ? Color.orange : Color.secondary)
                .fixedSize(horizontal: false, vertical: true).padding(.leading, 20)
        } else {
            Text(L10n.t("Works on many home routers, not behind carrier NAT. Off unless you turn it on.")).font(.system(size: 10.5)).foregroundStyle(.secondary).padding(.leading, 20)
        }
    }

    private func tunnelStatus(_ t: TunnelStatus) -> some View {
        HStack(spacing: 6) {
            Circle().fill(t.state == "running" ? Color.green : (t.state == "error" ? Color.red : Color.orange)).frame(width: 7, height: 7)
            switch t.state {
            case "running": Text(t.url ?? "running").font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
            case "error": Text(t.error ?? L10n.t("The tunnel failed")).font(.system(size: 11)).foregroundStyle(.red).lineLimit(2)
            case "restarting": Text(L10n.t("Restarting the tunnel…{restarts}", ["restarts": t.restarts > 0 ? " (" + L10n.tn(t.restarts, "{count} restart", "{count} restarts") + ")" : ""])).font(.system(size: 11)).foregroundStyle(.secondary)
            case "starting": Text(L10n.t("Starting the tunnel…")).font(.system(size: 11)).foregroundStyle(.secondary)
            default: Text(L10n.t("Stopped")).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            if t.state == "running", let u = t.url {
                Button { NSPasteboard.general.copyURL(u) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.borderless).help(L10n.t("Copy the tunnel address"))
            }
        }.padding(.leading, 20)
    }

    private var pairDevice: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button(L10n.t("Pair a device…")) { Task { await m.createInvitation() } }.disabled(m.busy.contains("invite"))
                Text(L10n.t("A one-time invitation, valid for 10 minutes. You approve the new device here before it gets access."))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let inv = m.invitation {
                HStack(alignment: .top, spacing: 14) {
                    if let img = Self.qr(inv) {
                        Image(nsImage: img).interpolation(.none).resizable().frame(width: 150, height: 150).background(.white).cornerRadius(6)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("Scan this with Melon on the new device, or paste the link into its Connections window."))
                            .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Text(inv.link).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled).lineLimit(5)
                        HStack {
                            Button(L10n.t("Copy link")) { NSPasteboard.general.copyURL(inv.link) }
                            Text(L10n.t("expires {relative}", ["relative": Date(timeIntervalSince1970: inv.expiresAt / 1000).formatted(.relative(presentation: .named).locale(L10n.locale))]))
                                .font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Button(L10n.t("Done")) { m.invitation = nil }.buttonStyle(.link)
                        }
                        if m.access.map({ !($0.settings.tunnel || $0.settings.direct) }) ?? true {
                            Text(L10n.t("Turn on the tunnel or direct access so the new device can reach this Mac.")).font(.caption).foregroundStyle(.orange)
                        }
                    }
                }
            }
            ForEach(m.pendingRequests) { r in PendingRequestRow(request: r, model: m) }
        }
    }

    /// The Core's QR (SVG) when this macOS can draw it, else a native one for the same link.
    private static func qr(_ inv: InvitationInfo) -> NSImage? {
        if let svg = inv.qrSvg, let img = NSImage(data: Data(svg.utf8)), img.isValid, img.size.width > 0 { return img }
        return QRImage.make(inv.link)
    }

    // MARK: Devices
    private var devicesSection: some View {
        Group {
            header(L10n.t("Authorized devices"), "checkmark.shield", L10n.t("Devices that can use this Mac as a server. Revoking cuts their connection immediately. A device with Terminal or Agents can reach everything on this Mac, even if only some Spaces are shared with it."))
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    let list = m.devices.sorted { ($0.revokedAt == nil ? 0 : 1, -$0.lastSeenAt) < ($1.revokedAt == nil ? 0 : 1, -$1.lastSeenAt) }
                    if list.isEmpty { Text(L10n.t("No devices have paired with this Mac.")).font(.callout).foregroundStyle(.secondary) }
                    ForEach(list) { d in
                        DeviceRow(device: d, model: m, rename: { renaming = d }, revoke: { revoking = d })
                        if d.id != list.last?.id { Divider() }
                    }
                }.padding(6).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    // MARK: Service
    private var serviceSection: some View {
        Group {
            header(L10n.t("Background service on this computer"), "gearshape.arrow.triangle.2.circlepath", L10n.t("Runs Melon Server outside the app so your devices can reach this Mac while Melon is closed."))
            GroupBox {
                HStack {
                    if let s = m.service {
                        Circle().fill(s.running ? Color.green : (s.installed ? Color.orange : Color.gray)).frame(width: 8, height: 8)
                        Text("\(s.manager) · \(s.installed ? (s.running ? L10n.t("running") : L10n.t("installed, stopped")) : L10n.t("not installed"))").font(.system(size: 12))
                    } else { ProgressView().controlSize(.small) }
                    Spacer()
                    if m.service?.installed == true {
                        Button(L10n.t("Restart")) { Task { await m.service("restart") } }
                        Button(m.service?.running == true ? L10n.t("Stop") : L10n.t("Start")) { Task { await m.service(m.service?.running == true ? "stop" : "start") } }
                        Button(L10n.t("Uninstall"), role: .destructive) { Task { await m.service("uninstall") } }
                    } else { Button(L10n.t("Install")) { Task { await m.service("install") } } }
                }.padding(6).disabled(m.busy.contains("service"))
                if let d = m.service?.detail { Text(d).font(.system(size: 10.5)).foregroundStyle(.secondary).padding([.horizontal, .bottom], 6) }
            }
        }
    }

    private func header(_ t: String, _ icon: String, _ sub: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(t, systemImage: icon).font(.system(size: 15, weight: .semibold))
            Text(sub).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
    private func banner(_ e: String, icon: String, tint: Color, close: @escaping () -> Void) -> some View {
        HStack(alignment: .top) {
            Image(systemName: icon).foregroundStyle(tint)
            Text(e).font(.system(size: 12)).textSelection(.enabled)
            Spacer()
            Button(action: close) { Image(systemName: "xmark") }.buttonStyle(.plain)
        }.padding(10).background(tint.opacity(0.12)).cornerRadius(8)
    }
    private func waitingBanner(_ server: String) -> some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("Waiting for approval on {server}…", ["server": server])).font(.system(size: 12.5, weight: .medium))
                Text(L10n.t("Approve this Mac on a device that already uses that server. It can take up to 10 minutes."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                if let w = m.myWords {
                    HStack(spacing: 6) {
                        Text(L10n.t("The approving device should show")).font(.system(size: 11)).foregroundStyle(.secondary)
                        Text(w).font(.system(size: 12.5, weight: .semibold, design: .monospaced)).textSelection(.enabled)
                    }
                }
            }
            Spacer()
        }.padding(10).background(Color.accentColor.opacity(0.1)).cornerRadius(8)
    }
}

// MARK: - A device waiting for approval (also prompted in a floating panel, RemoteApprovals.swift)

private struct PendingRequestRow: View {
    let request: PairingRequestInfo
    @ObservedObject var model: ConnectionsModel
    @State private var terminal = true
    @State private var agents = true

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: DeviceIcon.symbol(request.platform)).foregroundStyle(.orange)
                Text(L10n.t("{name} wants to use this Mac", ["name": request.name])).font(.system(size: 12.5, weight: .semibold))
                Text(DeviceIcon.platformName(request.platform)).font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer()
            }
            Text(request.words).font(.system(size: 13, weight: .medium, design: .monospaced)).textSelection(.enabled)
            Text(L10n.t("Approve only if the new device shows these same words.")).font(.system(size: 11)).foregroundStyle(.secondary)
            HStack {
                if request.scopes.contains("pty") { Toggle(L10n.t("Terminal"), isOn: $terminal).toggleStyle(.checkbox) }
                if request.scopes.contains("agents") { Toggle(L10n.t("Agents"), isOn: $agents).toggleStyle(.checkbox) }
                Spacer()
                Button(L10n.t("Decline")) { Task { await model.deny(request) } }
                Button(L10n.t("Approve")) { Task { await model.approve(request, scopes: PairingScopes.narrow(request.scopes, terminal: terminal, agents: agents)) } }
                    .keyboardShortcut(.defaultAction)
            }.disabled(model.busy.contains("req:\(request.id)"))
        }
        .padding(10).background(Color.orange.opacity(0.08)).cornerRadius(8)
    }
}

// MARK: - Authorized device row

private struct DeviceRow: View {
    let device: DeviceRecord
    @ObservedObject var model: ConnectionsModel
    let rename: () -> Void
    let revoke: () -> Void

    private var revoked: Bool { device.revokedAt != nil }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: revoked ? "nosign" : DeviceIcon.symbol(device.platform))
                .foregroundStyle(revoked ? Color.red : Color.primary).frame(width: 18)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(device.name).font(.system(size: 12.5, weight: .medium))
                    if let p = device.platform { Text(DeviceIcon.platformName(p)).font(.system(size: 10.5)).foregroundStyle(.secondary) }
                    if let n = device.online, n > 0, !revoked {
                        Text(n == 1 ? L10n.t("online") : L10n.tn(n, "online · {count} session", "online · {count} sessions")).font(.system(size: 9.5, weight: .semibold)).foregroundStyle(.green)
                    }
                }
                Text(detail).font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(2)
                if let fp = device.fingerprint { Text(fp).font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary).textSelection(.enabled) }
                if !revoked {
                    HStack(spacing: 12) {
                        ForEach(DeviceScopeToggle.allCases) { s in
                            Toggle(s.label, isOn: Binding(get: { device.scopes.contains(s.rawValue) || device.scopes.contains("*") },
                                                          set: { v in Task { await model.setScope(device, s, v) } }))
                                .toggleStyle(.checkbox).font(.system(size: 11))
                                .disabled(device.scopes.contains("*") || model.busy.contains("dev:\(device.id)"))
                        }
                    }.padding(.top, 2)
                }
            }
            Spacer()
            if revoked {
                Text(L10n.t("Revoked")).font(.caption).foregroundStyle(.red)
            } else {
                Button(L10n.t("Rename…"), action: rename).disabled(model.busy.contains("dev:\(device.id)"))
                Button(L10n.t("Revoke…"), role: .destructive, action: revoke).disabled(model.busy.contains("dev:\(device.id)"))
            }
        }
    }

    private var detail: String {
        var parts: [String] = []
        if device.lastSeenAt > 0 { parts.append(L10n.t("last seen {relative}", ["relative": Date(timeIntervalSince1970: device.lastSeenAt / 1000).formatted(.relative(presentation: .named).locale(L10n.locale))])) }
        if let by = device.approvedBy { parts.append("approved \(Self.approver(by, model.devices))") }
        if let s = device.spaces { parts.append(L10n.tn(s.count, "{count} Space only", "{count} Spaces only")) }
        return parts.joined(separator: " · ")
    }

    /// `approvedBy` is a device row id or a marker (`ssh-bootstrap`, `admin-cli`, `legacy`, `local`).
    static func approver(_ by: String, _ devices: [DeviceRecord]) -> String {
        switch by {
        case "ssh-bootstrap": return L10n.t("over SSH")
        case "admin-cli": return L10n.t("from the command line")
        case "legacy": return L10n.t("before approvals existed")
        case "local": return L10n.t("on this Mac")
        default: return devices.first(where: { $0.deviceId == by }).map { "by \($0.name)" } ?? L10n.t("by another device")
        }
    }
}

enum DeviceIcon {
    static func symbol(_ platform: String?) -> String {
        switch platform?.lowercased() {
        case "ios", "iphone", "android": return "iphone"
        case "ipados", "ipad": return "ipad"
        case "linux": return "server.rack"
        case "win32", "windows": return "pc"
        default: return "laptopcomputer"
        }
    }
    static func platformName(_ platform: String?) -> String {
        switch platform?.lowercased() {
        case "darwin", "macos", "mac": return "Mac"
        case "ios", "iphone": return "iPhone"
        case "ipados", "ipad": return "iPad"
        case "android": return "Android"
        case "linux": return "Linux"
        case "win32", "windows": return "Windows"
        case nil, "": return L10n.t("Unknown device")
        default: return platform!
        }
    }
}

/// The approver may narrow what an invitation offered: terminal (`pty`) and agents (`agents`) can be switched off.
enum PairingScopes {
    static func narrow(_ offered: [String], terminal: Bool, agents: Bool) -> [String] {
        offered.filter { s in
            if s == "pty" { return terminal }
            if s == "agents" { return agents }
            return true
        }
    }
}

// MARK: - Environment card + ordered routes

private struct EnvironmentCard: View {
    let env: EnvironmentInfo
    @ObservedObject var model: ConnectionsModel
    let showLog: () -> Void
    let updateAddress: () -> Void
    @State private var confirmTrust = false

    private var dot: Color {
        if env.keyChanged != nil { return .red }
        if env.idle == true { return .gray }
        switch env.state { case "connected": return .green; case "connecting", "reconnecting": return .orange; case "error": return .red; default: return .gray }
    }

    @State private var details = false
    @State private var confirmRemove = false

    /// The name to show: a server found through the account before its name was known says where it is instead.
    private var title: String {
        if env.name == "Melon Server", let h = env.active?.host ?? env.routes.compactMap({ $0.url.flatMap { URL(string: $0)?.host } }).first {
            return L10n.t("Melon Server at {CharacterSet}", ["CharacterSet": h.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))])
        }
        return env.name
    }

    private var statusText: String {
        if env.keyChanged != nil { return L10n.t("Stopped: different identity") }
        if env.idle == true { return L10n.t("Not connected") }
        switch env.state {
        case "connected": return env.active.map(RouteKindLabel.describe) ?? L10n.t("Connected")
        case "connecting": return L10n.t("Connecting…")
        case "reconnecting": return L10n.t("Reconnecting…")
        case "error": return L10n.t("Can't reach it")
        default: return L10n.t("Not connected")
        }
    }

    /// How the server stays running, in plain words, and whether that needs attention.
    private var lifetime: (symbol: String, text: String, warn: Bool)? {
        switch env.managedBy {
        case "service":
            return ("bolt.fill", L10n.t("Always on: installed as a background service, it keeps running after restarts."), false)
        case "ephemeral" where env.sshHost != nil:
            return ("clock", L10n.t("Runs while in use: this Mac starts it over SSH and it stops after an hour unused. Melon starts it again when needed."), false)
        case "ephemeral":
            return ("exclamationmark.triangle.fill", L10n.t("Started by another device: it stops after an hour unused, and this Mac can't start it again (no SSH access from here)."), true)
        case "foreground":
            return ("macwindow", L10n.t("Runs inside Melon on {name}: reachable while Melon is open there.", ["name": env.name]), false)
        default: return nil
        }
    }

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 11) {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 8, style: .continuous).fill(dot.opacity(0.15))
                        Image(systemName: DeviceIcon.symbol(env.platform?.components(separatedBy: "/").first))
                            .font(.system(size: 14, weight: .medium)).foregroundStyle(dot == .gray ? Color.secondary : dot)
                    }.frame(width: 34, height: 34)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title).font(.system(size: 13.5, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                        HStack(spacing: 5) {
                            Circle().fill(dot).frame(width: 6, height: 6)
                            Text(statusText).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer()
                    if env.state == "connected" || env.state == "connecting" || env.state == "reconnecting" {
                        Button(L10n.t("Disconnect")) { Task { await model.disconnectEnv(env.id) } }
                    } else {
                        Button(L10n.t("Connect")) { Task { await model.connectEnv(env.id) } }.disabled(env.keyChanged != nil)
                    }
                    Menu {
                        Button(L10n.t("Connection Log…"), action: showLog)
                        Button(L10n.t("Update Server Address…"), action: updateAddress).disabled(env.serverId == nil)
                        Divider()
                        Button(L10n.t("Remove Server…"), role: .destructive) { confirmRemove = true }
                    } label: { Image(systemName: "ellipsis.circle") }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                }
                usedBy
                if let l = lifetime {
                    Label { Text(l.text).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: l.symbol).foregroundStyle(l.warn ? Color.orange : Color.secondary) }
                        .font(.system(size: 11)).foregroundStyle(l.warn ? Color.primary : Color.secondary)
                }
                if let k = env.keyChanged { keyChangedWarning(k) }
                if let e = env.lastError, env.state != "connected", env.keyChanged == nil, env.idle != true {
                    Label { Text(e).lineLimit(3) } icon: { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red) }.font(.system(size: 11))
                }
                if let n = env.pendingRevocations, n > 0 {
                    Label(L10n.tn(n, "{count} access removal waiting to reach this server", "{count} access removals waiting to reach this server"), systemImage: "clock.badge.exclamationmark")
                        .font(.system(size: 11)).foregroundStyle(.orange)
                }
                if let u = env.serverUpdate { updateRow(u) }
                DisclosureGroup(isExpanded: $details) { detailsBody.padding(.top, 6) } label: {
                    Text(L10n.t("Details")).font(.system(size: 11.5, weight: .medium)).foregroundStyle(.secondary)
                }
            }.padding(8)
        }
        .confirmationDialog(L10n.t("Remove {title}?", ["title": title]), isPresented: $confirmRemove) {
            Button(L10n.t("Remove Server"), role: .destructive) { Task { await model.removeEnv(env.id) } }
            Button(L10n.t("Cancel"), role: .cancel) {}
        } message: {
            Text(env.inUse ? L10n.t("{spaces} won't reach it until you add it again. Nothing on the server is deleted.", ["spaces": (env.spaces ?? []).map(\.name).joined(separator: ", ")]) : L10n.t("Melon forgets this server. Nothing on the server is deleted."))
        }
        .confirmationDialog(L10n.t("Trust the new identity of {name}?", ["name": env.name]), isPresented: $confirmTrust) {
            Button(L10n.t("Trust the New Identity"), role: .destructive) { Task { await model.acceptIdentity(env) } }
            Button(L10n.t("Cancel"), role: .cancel) {}
        } message: {
            Text(L10n.t("Only continue if you checked, on the server itself, that its identity is now {presentedFingerprint} (for example after reinstalling it). If you didn't change anything, someone may be impersonating it.", ["presentedFingerprint": env.keyChanged?.presentedFingerprint ?? L10n.t("the new one")]))
        }
    }

    /// The Spaces on this server, as chips that open them; or that none uses it.
    @ViewBuilder private var usedBy: some View {
        let spaces = env.spaces ?? []
        if spaces.isEmpty {
            HStack(spacing: 6) {
                Label(L10n.t("Not used by any Space"), systemImage: "circle.dashed").font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Capsule().fill(Color.primary.opacity(0.06)))
                    .foregroundStyle(.secondary)
                Button(L10n.t("Remove…")) { confirmRemove = true }.buttonStyle(.link).font(.system(size: 11))
            }
        } else {
            HStack(alignment: .top, spacing: 8) {
                Text(L10n.t("Used by")).font(.system(size: 11)).foregroundStyle(.secondary).padding(.top, 4)
                WrapChips(spacing: 6) {
                    ForEach(spaces) { sp in SpaceChip(space: sp) }
                }
            }
        }
    }

    private func updateRow(_ u: ServerUpdateInfo) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.down.circle").foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 1) {
                Text(L10n.t("An update is available: Melon Server {map}{to}", ["map": u.from.map { "\($0) → " } ?? "", "to": u.to])).font(.system(size: 11))
                Text(u.reason ?? (u.needsSignIn ? L10n.t("Updating it signs in over SSH (Melon asks for the password).") : L10n.t("It keeps working until then.")))
                    .font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer()
            Button(L10n.t("Update…")) { Task { await model.updateEnv(env.id) } }.disabled(model.busy.contains("u:\(env.id)"))
        }
    }

    /// The technical side: version, identity, where its address comes from, and the ways Melon can reach it.
    @ViewBuilder private var detailsBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                if let v = env.coreVersion { GridRow { Text(L10n.t("Version")).foregroundStyle(.secondary); Text(L10n.t("Melon Server {v}", ["v": v])) } }
                if let p = env.platform { GridRow { Text(L10n.t("System")).foregroundStyle(.secondary); Text(DeviceIcon.platformName(p.components(separatedBy: "/").first)) } }
                if let h = env.sshHost { GridRow { Text(L10n.t("SSH host")).foregroundStyle(.secondary); Text(h).font(.system(size: 11, design: .monospaced)) } }
                if let src = RouteKindLabel.source(env.addressSource) { GridRow { Text(L10n.t("Address")).foregroundStyle(.secondary); Text(L10n.t("from {src}", ["src": src])) } }
                if !env.fingerprint.isEmpty {
                    GridRow {
                        Text(L10n.t("Identity")).foregroundStyle(.secondary)
                        Text(env.fingerprint).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
                    }
                }
            }.font(.system(size: 11))
            Text(L10n.t("Ways to reach it — tried in this order; Melon goes back to a better one when it recovers"))
                .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.secondary)
            ForEach(Array(env.routes.enumerated()), id: \.element.id) { idx, r in
                RouteRow(route: r, isActive: Self.isActive(r, env),
                         canUp: idx > 0, canDown: idx < env.routes.count - 1,
                         move: { dir in var l = env.routes; l.swapAt(idx, idx + dir); Task { await model.setRoutes(env, l) } },
                         toggle: { var l = env.routes; l[idx].enabled.toggle(); Task { await model.setRoutes(env, l) } })
            }
            if let host = env.sshHost {
                HStack {
                    Text(L10n.t("Background service on {host}", ["host": host])).font(.system(size: 11)).foregroundStyle(.secondary)
                    Spacer()
                    Button(L10n.t("Install")) { Task { await model.service("install", environmentId: env.id) } }
                    Button(L10n.t("Status")) { Task { await model.service("status", environmentId: env.id) } }
                }
            }
        }
    }

    /// v1 summaries report `lan`/`vpn` where routes now say `direct`; match on the normalized kind.
    private static func isActive(_ r: RouteStatusInfo, _ env: EnvironmentInfo) -> Bool {
        guard env.state == "connected", let a = env.activeRoute else { return false }
        // Several direct addresses: the one in use is the one whose host the session connects to.
        if let h = env.active?.host, let u = r.url, let rh = URL(string: u)?.host {
            return rh.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) == h && r.kind == env.active?.kind
        }
        let norm: (String) -> String = { ["lan", "vpn"].contains($0) ? "direct" : $0 }
        return norm(a) == norm(r.kind)
    }

    private func keyChangedWarning(_ k: KeyChangeInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(L10n.t("This server presented a different identity"), systemImage: "exclamationmark.shield.fill")
                .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(.red)
            Text(L10n.t("Melon stopped connecting to {name} because the key it answered with isn't the one you paired with. That happens when the server was reset or reinstalled — or when something is impersonating it. Check the identity on the server (Connections → This computer, or `melon-service auth identity`) before trusting it.", ["name": env.name]))
                .font(.system(size: 11)).fixedSize(horizontal: false, vertical: true)
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 3) {
                GridRow {
                    Text(L10n.t("Paired identity")).foregroundStyle(.secondary)
                    Text(env.fingerprint).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
                }
                GridRow {
                    Text(L10n.t("Presented now")).foregroundStyle(.secondary)
                    Text(k.presentedFingerprint ?? "unknown").font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
                }
            }.font(.system(size: 11))
            HStack {
                Text(L10n.t("Seen {relative}", ["relative": Date(timeIntervalSince1970: k.at / 1000).formatted(.relative(presentation: .named).locale(L10n.locale))])).font(.system(size: 10.5)).foregroundStyle(.secondary)
                Spacer()
                Button(L10n.t("Trust the new identity…")) { confirmTrust = true }
                    .disabled(k.presented == nil || model.busy.contains("key:\(env.id)"))
            }
        }
        .padding(10).background(Color.red.opacity(0.1)).cornerRadius(8)
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.red.opacity(0.35)))
    }
}

private struct RouteRow: View {
    let route: RouteStatusInfo
    let isActive: Bool
    let canUp: Bool, canDown: Bool
    let move: (Int) -> Void
    let toggle: () -> Void

    private var stateColor: Color {
        switch route.state { case "healthy": return .green; case "probing": return .orange; case "denied": return .red; case "unhealthy": return .gray; default: return .secondary }
    }

    var body: some View {
        HStack(spacing: 8) {
            Toggle("", isOn: Binding(get: { route.enabled }, set: { _ in toggle() })).labelsHidden().toggleStyle(.switch).controlSize(.mini)
            Circle().fill(stateColor).frame(width: 7, height: 7)
            Text(RouteKindLabel.name(route.kind, via: route.via)).font(.system(size: 12, weight: isActive ? .semibold : .regular))
            Text(route.url ?? route.sshHost ?? "").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            if let s = RouteKindLabel.source(route.source), route.kind != "ssh" { Text(s).font(.system(size: 9.5)).foregroundStyle(.secondary) }
            if isActive { Text(L10n.t("in use")).font(.system(size: 9.5, weight: .semibold)).foregroundStyle(.green) }
            if route.state == "denied" { Text(L10n.t("different server — refused")).font(.system(size: 10)).foregroundStyle(.red) }
            else if let ms = route.latencyMs, route.state == "healthy" { Text(L10n.t("{ms} ms", ["ms": ms])).font(.system(size: 10)).foregroundStyle(.secondary) }
            else if let e = route.error, route.state == "unhealthy" { Text(e).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1) }
            Spacer()
            Button { move(-1) } label: { Image(systemName: "chevron.up") }.buttonStyle(.borderless).disabled(!canUp)
            Button { move(1) } label: { Image(systemName: "chevron.down") }.buttonStyle(.borderless).disabled(!canDown)
        }
    }
}

// MARK: - Sheets

private struct UpdateAddressSheet: View {
    let env: EnvironmentInfo
    @ObservedObject var model: ConnectionsModel
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""

    private var valid: Bool {
        let t = link.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.hasPrefix("melon://pair") || t.hasPrefix("wss://") || t.hasPrefix("ws://") || t.hasPrefix("https://") || t.hasPrefix("{")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n.t("Update the address of {name}", ["name": env.name])).font(.headline)
            Text(L10n.t("Paste a Melon pairing link from the server, or its tunnel address (wss://….trycloudflare.com). Melon keeps the identity you paired with: an address for a different server is refused."))
                .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            TextField(L10n.t("melon://pair?… or wss://….trycloudflare.com"), text: $link).textFieldStyle(.roundedBorder)
                .font(.system(size: 12, design: .monospaced))
            if let e = model.error { Text(e).font(.system(size: 11)).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button(L10n.t("Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button {
                    Task { if await model.updateAddress(env, link: link) { dismiss() } }
                } label: {
                    if model.busy.contains("addr:\(env.id)") { ProgressView().controlSize(.small) } else { Text(L10n.t("Update")) }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(!valid || model.busy.contains("addr:\(env.id)"))
            }
        }
        .padding(18).frame(width: 480)
    }
}

private struct RenameDeviceSheet: View {
    let device: DeviceRecord
    @ObservedObject var model: ConnectionsModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n.t("Rename device")).font(.headline)
            TextField(L10n.t("Name"), text: $name).textFieldStyle(.roundedBorder).onSubmit(save)
            HStack {
                Spacer()
                Button(L10n.t("Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(L10n.t("Rename"), action: save).keyboardShortcut(.defaultAction)
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(18).frame(width: 340)
        .onAppear { name = device.name }
    }

    private func save() {
        let n = name
        Task { await model.rename(device, to: n); dismiss() }
    }
}

private struct DiagnosticsSheet: View {
    let env: EnvironmentInfo
    @ObservedObject var model: ConnectionsModel
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack { Text(L10n.t("{name} — connection log", ["name": env.name])).font(.headline); Spacer(); Button(L10n.t("Done")) { dismiss() } }
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(model.diagnostics) { l in
                        Text("\(Date(timeIntervalSince1970: l.at / 1000).formatted(date: .omitted, time: .standard))  \(l.level.uppercased())  \(l.message)")
                            .font(.system(size: 11, design: .monospaced)).foregroundStyle(l.level == "warn" ? Color.orange : Color.primary).textSelection(.enabled)
                    }
                    if model.diagnostics.isEmpty { Text(L10n.t("No events yet.")).foregroundStyle(.secondary) }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(18).frame(width: 640, height: 380)
        .task { await model.loadDiagnostics(env.id) }
    }
}

// MARK: - Space connection status (shown in the Space editor for remote Spaces)

/// "Connected via SSH" / "Reconnecting…" for the environment behind a remote Space's SSH host.
struct SpaceConnectionStatus: View {
    let sshHost: String
    @State private var env: EnvironmentInfo?
    private let client = MelonClient()
    private let timer = Timer.publish(every: 2, on: .main, in: .common).autoconnect()

    var body: some View {
        HStack(spacing: 6) {
            if let e = env {
                if e.keyChanged != nil {
                    Image(systemName: "exclamationmark.shield.fill").foregroundStyle(.red)
                    Text(L10n.t("The server presented a different identity"))
                } else {
                    Circle().fill(e.state == "connected" ? Color.green : (e.state == "error" ? Color.red : Color.orange)).frame(width: 7, height: 7)
                    Text(e.state == "connected" ? (e.active.map(RouteKindLabel.describe) ?? L10n.t("Connected via {name}", ["name": RouteKindLabel.name(e.activeRoute)])) : Self.stateName(e.state))
                    if e.state == "connected", let m = e.managedBy, m == "ephemeral" { Text(L10n.t("· runs while in use")).foregroundStyle(.secondary) }
                }
                Button(L10n.t("Connections…")) { ConnectionsWindowController.shared.present() }.buttonStyle(.link)
            } else {
                Image(systemName: "bolt.horizontal.circle").foregroundStyle(.secondary)
                Text(L10n.t("Melon will install Melon Server there on first use")).foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 11))
        .task(id: sshHost) { await load() }
        .onReceive(timer) { _ in Task { await load() } }
    }

    private static func stateName(_ state: String) -> String {
        switch state {
        case "connecting": return L10n.t("Connecting…")
        case "reconnecting": return L10n.t("Reconnecting…")
        case "error": return L10n.t("Error")
        default: return L10n.t("Disconnected")
        }
    }

    private func load() async {
        guard !sshHost.isEmpty, let all = await client.tryCall("remote.environments", as: [EnvironmentInfo].self) else { return }
        env = all.first { $0.sshHost == sshHost }
    }
}

/// Chips that wrap onto more lines.
struct WrapChips: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, maxX: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(.unspecified)
            if x > 0 && x + s.width > width { x = 0; y += row + spacing; row = 0 }
            x += s.width + spacing; row = max(row, s.height); maxX = max(maxX, x - spacing)
        }
        return CGSize(width: maxX, height: y + row)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(.unspecified)
            if x > bounds.minX && x + s.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            v.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(s))
            x += s.width + spacing; row = max(row, s.height)
        }
    }
}

/// A Space a server is used by: its icon and name, tinted by its colour; a click opens it.
private struct SpaceChip: View {
    let space: ServerSpaceInfo
    var body: some View {
        let tint = Theme.accent(space.accent)
        Button { MainWindowController.frontmost?.showSpace(space.spaceId) } label: {
            HStack(spacing: 5) {
                SpaceIconView(icon: space.icon, size: 11)
                Text(space.name).font(.system(size: 11.5, weight: .medium)).lineLimit(1)
            }
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(Capsule().fill(tint.opacity(0.16)))
            .overlay(Capsule().strokeBorder(tint.opacity(0.35), lineWidth: 0.5))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(L10n.t("Open {name}", ["name": space.name]))
    }
}
