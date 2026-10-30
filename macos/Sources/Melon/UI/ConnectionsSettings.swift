import AppKit
import SwiftUI

/// Settings → Connections: environments (SSH / LAN / VPN / Melon Connect), their ordered routes, background service,
/// device pairing/revocation, and the optional Melon Connect account. A separate window from the basic Settings form
/// because it is an operational surface (live state, logs), not a handful of preferences.
@MainActor
final class ConnectionsWindowController: NSWindowController {
    static let shared = ConnectionsWindowController()
    convenience init() {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 640),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        win.title = "Connections"; win.center(); win.setFrameAutosaveName("MelonConnections")
        win.contentView = NSHostingView(rootView: ConnectionsView())
        self.init(window: win)
    }
    func present() { showWindow(nil); window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
}

private struct ConnectionsView: View {
    @StateObject private var m = ConnectionsModel()
    @State private var sshHost = ""
    @State private var installService = false
    @State private var pairURL = ""
    @State private var showLog: EnvironmentInfo?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let e = m.error { errorBanner(e) }
                environmentsSection
                addSection
                thisComputerSection
                devicesSection
                serviceSection
                // Melon Connect (cloud control plane) is built but not shipping yet: opt in with MELON_ENABLE_CONNECT=1.
                if ProcessInfo.processInfo.environment["MELON_ENABLE_CONNECT"] == "1" { connectSection }
            }
            .padding(22)
        }
        .frame(minWidth: 640, minHeight: 480)
        .onAppear { m.startPolling() }
        .onDisappear { m.stopPolling() }
        .sheet(item: $showLog) { env in DiagnosticsSheet(env: env, model: m) }
    }

    // MARK: Environments
    private var environmentsSection: some View {
        Group {
            header("Environments", "server.rack", "Each environment owns its files, terminals and agents. Routes are only how Melon reaches it.")
            if m.environments.isEmpty {
                Text("No remote environments yet. Add an SSH host below, or pair with a code.").font(.callout).foregroundStyle(.secondary)
            }
            ForEach(m.environments) { env in EnvironmentCard(env: env, model: m, showLog: { showLog = env }) }
        }
    }

    // MARK: Add
    private var addSection: some View {
        Group {
            header("Add an environment", "plus.circle", "SSH needs only inbound SSH on the host: Melon installs or reuses a background Core and tunnels to it.")
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Menu {
                            ForEach(m.sshHosts, id: \.self) { h in Button(h) { sshHost = h } }
                        } label: { Label(sshHost.isEmpty ? "Choose from ~/.ssh/config" : sshHost, systemImage: "terminal") }
                            .menuStyle(.borderlessButton).fixedSize()
                        TextField("alias or user@host", text: $sshHost).textFieldStyle(.roundedBorder)
                        Button { Task { await m.addSsh(host: sshHost, installService: installService); sshHost = "" } } label: {
                            if m.busy.contains("addSsh") { ProgressView().controlSize(.small) } else { Text("Connect over SSH") }
                        }.disabled(sshHost.isEmpty || m.busy.contains("addSsh"))
                    }
                    Toggle("Install as a background service (keeps agents and terminals running when you disconnect)", isOn: $installService)
                        .font(.system(size: 12))
                    Divider()
                    HStack {
                        TextField("melon-pair://… (from another device's QR / link)", text: $pairURL).textFieldStyle(.roundedBorder)
                        Button { Task { await m.pair(url: pairURL); pairURL = "" } } label: {
                            if m.busy.contains("pair") { ProgressView().controlSize(.small) } else { Text("Pair") }
                        }.disabled(pairURL.isEmpty || m.busy.contains("pair"))
                    }
                }.padding(6)
            }
        }
    }

    // MARK: This computer
    private var thisComputerSection: some View {
        Group {
            header("This computer", "laptopcomputer", "Let your other devices reach this Core directly over your LAN or Tailscale. Off by default; always TLS with a pinned certificate.")
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    Toggle("Allow direct access from other devices", isOn: Binding(get: { m.exposure?.enabled ?? false }, set: { v in Task { await m.setExposure(v) } }))
                        .disabled(m.busy.contains("exposure"))
                    if let x = m.exposure, x.enabled {
                        ForEach(x.urls, id: \.self) { Text($0).font(.system(size: 11, design: .monospaced)).textSelection(.enabled) }
                        if let fp = x.tlsFingerprint { Text("Certificate fingerprint  \(fp.prefix(32))…").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary) }
                        HStack {
                            Button("Create pairing code") { Task { await m.createPairing() } }.disabled(m.busy.contains("pairing"))
                            Text("one-time, expires in 5 minutes").font(.caption).foregroundStyle(.secondary)
                        }
                        if let p = m.pairing {
                            HStack(alignment: .top, spacing: 14) {
                                if let img = QRImage.make(p.url) { Image(nsImage: img).interpolation(.none).resizable().frame(width: 150, height: 150).background(.white).cornerRadius(6) }
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(p.url).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled).lineLimit(5)
                                    Button("Copy link") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(p.url, forType: .string) }
                                }
                            }
                        }
                    }
                }.padding(6)
            }
        }
    }

    // MARK: Devices
    private var devicesSection: some View {
        Group {
            header("Authorized devices", "checkmark.shield", "Devices that can use this Core. Revoking cuts the connection immediately.")
            GroupBox {
                VStack(alignment: .leading, spacing: 8) {
                    if m.devices.isEmpty { Text("No devices have paired with this Core.").font(.callout).foregroundStyle(.secondary) }
                    ForEach(m.devices) { d in
                        HStack {
                            Image(systemName: d.revokedAt == nil ? "laptopcomputer" : "nosign").foregroundStyle(d.revokedAt == nil ? Color.primary : Color.red)
                            VStack(alignment: .leading) {
                                Text(d.name).font(.system(size: 12.5, weight: .medium))
                                Text("last seen \(Date(timeIntervalSince1970: d.lastSeenAt / 1000).formatted(.relative(presentation: .named))) · \(d.scopes.joined(separator: ", "))")
                                    .font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer()
                            if d.revokedAt == nil { Button("Revoke", role: .destructive) { Task { await m.revoke(d.deviceId) } }.disabled(m.busy.contains("dev:\(d.deviceId)")) }
                            else { Text("Revoked").font(.caption).foregroundStyle(.red) }
                        }
                    }
                    Divider()
                    HStack {
                        Button("Rotate environment key…") { Task { await m.rotateKeys() } }.disabled(m.busy.contains("rotate"))
                        Text("Signs out every session; paired devices re-authenticate automatically.").font(.caption).foregroundStyle(.secondary)
                    }
                }.padding(6)
            }
        }
    }

    // MARK: Service
    private var serviceSection: some View {
        Group {
            header("Background service on this computer", "gearshape.arrow.triangle.2.circlepath", "Runs the Core outside Melon so remote devices can reach it while Melon is closed.")
            GroupBox {
                HStack {
                    if let s = m.service {
                        Circle().fill(s.running ? Color.green : (s.installed ? Color.orange : Color.gray)).frame(width: 8, height: 8)
                        Text("\(s.manager) · \(s.installed ? (s.running ? "running" : "installed, stopped") : "not installed")").font(.system(size: 12))
                    } else { ProgressView().controlSize(.small) }
                    Spacer()
                    if m.service?.installed == true {
                        Button("Restart") { Task { await m.service("restart") } }
                        Button(m.service?.running == true ? "Stop" : "Start") { Task { await m.service(m.service?.running == true ? "stop" : "start") } }
                        Button("Uninstall", role: .destructive) { Task { await m.service("uninstall") } }
                    } else { Button("Install") { Task { await m.service("install") } } }
                }.padding(6).disabled(m.busy.contains("service"))
                if let d = m.service?.detail { Text(d).font(.system(size: 10.5)).foregroundStyle(.secondary).padding([.horizontal, .bottom], 6) }
            }
        }
    }

    // MARK: Melon Connect
    private var connectSection: some View {
        Group {
            header("Melon Connect (optional)", "cloud", "Reach your environments from anywhere with only outbound connections on the host. Not required for SSH, LAN or Tailscale.")
            GroupBox {
                VStack(alignment: .leading, spacing: 10) {
                    if let c = m.connect, c.signedIn {
                        HStack {
                            Label("Signed in as \(c.account ?? "account")", systemImage: "person.crop.circle.badge.checkmark")
                            Spacer()
                            Button("Sign out") { Task { await m.connectSignOut() } }
                        }
                        HStack {
                            if c.registered {
                                Circle().fill(c.tunnel == "running" ? Color.green : Color.orange).frame(width: 8, height: 8)
                                Text("This computer is online as \(c.hostname ?? "—") (\(c.tunnel ?? "stopped"))").font(.system(size: 12))
                            } else {
                                Text("This computer is not registered.").font(.system(size: 12)).foregroundStyle(.secondary)
                                Button("Register this computer") { Task { await m.connectRegister() } }.disabled(m.busy.contains("register"))
                            }
                        }
                        Divider()
                        Text("Your environments").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                        ForEach(m.connectEnvs) { e in
                            HStack {
                                Circle().fill(e.online ? Color.green : Color.gray).frame(width: 8, height: 8)
                                Text(e.name); Text(e.hostname).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
                                Spacer()
                                Button("Add to this device") { Task { await m.connectAdd(e.environmentId) } }.disabled(!e.online || m.busy.contains("ca:\(e.environmentId)"))
                            }
                        }
                    } else {
                        HStack {
                            Text("Sign in to register hosts and reach them without opening any inbound port.").font(.system(size: 12)).foregroundStyle(.secondary)
                            Spacer()
                            Button("Sign in…") { Task { await m.connectSignIn() } }.disabled(m.busy.contains("signin"))
                        }
                        if let c = m.connect, let u = c.verificationUri {
                            VStack(alignment: .leading, spacing: 4) {
                                if let code = c.userCode, !code.isEmpty { Text("Enter code  \(code)").font(.system(size: 18, weight: .semibold, design: .monospaced)) }
                                Text(u).font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled).lineLimit(2)
                                Text("Waiting for you to finish signing in…").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let err = m.connect?.error { Text(err).font(.caption).foregroundStyle(.red) }
                }.padding(6)
            }
        }
    }

    private func header(_ t: String, _ icon: String, _ sub: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(t, systemImage: icon).font(.system(size: 15, weight: .semibold))
            Text(sub).font(.system(size: 11)).foregroundStyle(.secondary)
        }
    }
    private func errorBanner(_ e: String) -> some View {
        HStack(alignment: .top) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(e).font(.system(size: 12)).textSelection(.enabled)
            Spacer()
            Button { m.error = nil } label: { Image(systemName: "xmark") }.buttonStyle(.plain)
        }.padding(10).background(Color.orange.opacity(0.12)).cornerRadius(8)
    }
}

// MARK: - Environment card + ordered routes

private struct EnvironmentCard: View {
    let env: EnvironmentInfo
    @ObservedObject var model: ConnectionsModel
    let showLog: () -> Void

    private var dot: Color {
        switch env.state { case "connected": return .green; case "connecting", "reconnecting": return .orange; case "error": return .red; default: return .gray }
    }

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Circle().fill(dot).frame(width: 9, height: 9)
                    Text(env.name).font(.system(size: 13.5, weight: .semibold))
                    Text(env.state + (env.activeRoute.map { " · \($0)" } ?? "")).font(.system(size: 11)).foregroundStyle(.secondary)
                    if let m = env.managedBy { Text(m == "service" ? "service" : (m == "ephemeral" ? "temporary" : m)).font(.system(size: 10)).padding(.horizontal, 6).padding(.vertical, 1).background(Color.primary.opacity(0.08)).cornerRadius(4) }
                    Spacer()
                    Button("Log", action: showLog)
                    if env.state == "connected" || env.state == "connecting" || env.state == "reconnecting" {
                        Button("Disconnect") { Task { await model.disconnectEnv(env.id) } }
                    } else { Button("Connect") { Task { await model.connectEnv(env.id) } } }
                    Menu { Button("Remove environment", role: .destructive) { Task { await model.removeEnv(env.id) } } } label: { Image(systemName: "ellipsis") }.menuStyle(.borderlessButton).fixedSize()
                }
                HStack(spacing: 10) {
                    if let v = env.coreVersion { Text("Core \(v)") }
                    if let p = env.platform { Text(p) }
                    Text("key \(env.fingerprint.prefix(12))…").font(.system(size: 10.5, design: .monospaced))
                }.font(.system(size: 10.5)).foregroundStyle(.secondary)
                if let e = env.lastError, env.state != "connected" { Text(e).font(.system(size: 11)).foregroundStyle(.red).lineLimit(3) }
                Divider()
                Text("Routes — tried in this order; Melon returns to a preferred route when it recovers").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.secondary)
                ForEach(Array(env.routes.enumerated()), id: \.element.id) { idx, r in
                    RouteRow(route: r, isActive: env.activeRoute == r.kind && env.state == "connected",
                             canUp: idx > 0, canDown: idx < env.routes.count - 1,
                             move: { dir in var l = env.routes; l.swapAt(idx, idx + dir); Task { await model.setRoutes(env, l) } },
                             toggle: { var l = env.routes; l[idx].enabled.toggle(); Task { await model.setRoutes(env, l) } })
                }
                if env.sshHost != nil {
                    Divider()
                    HStack {
                        Text("Background service on \(env.sshHost!)").font(.system(size: 11)).foregroundStyle(.secondary)
                        Spacer()
                        Button("Install") { Task { await model.service("install", environmentId: env.id) } }
                        Button("Status") { Task { await model.service("status", environmentId: env.id) } }
                    }
                }
            }.padding(6)
        }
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
    private var label: String {
        switch route.kind { case "lan": return "LAN"; case "vpn": return "Tailscale / VPN"; case "ssh": return "SSH"; case "relay": return "Melon Connect"; default: return "Local" }
    }

    var body: some View {
        HStack(spacing: 8) {
            Toggle("", isOn: Binding(get: { route.enabled }, set: { _ in toggle() })).labelsHidden().toggleStyle(.switch).controlSize(.mini)
            Circle().fill(stateColor).frame(width: 7, height: 7)
            Text(label).font(.system(size: 12, weight: isActive ? .semibold : .regular))
            Text(route.url ?? route.sshHost ?? "").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1)
            if isActive { Text("in use").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(.green) }
            if route.state == "denied" { Text("different environment — refused").font(.system(size: 10)).foregroundStyle(.red) }
            else if let ms = route.latencyMs, route.state == "healthy" { Text("\(ms) ms").font(.system(size: 10)).foregroundStyle(.secondary) }
            else if let e = route.error, route.state == "unhealthy" { Text(e).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1) }
            Spacer()
            Button { move(-1) } label: { Image(systemName: "chevron.up") }.buttonStyle(.borderless).disabled(!canUp)
            Button { move(1) } label: { Image(systemName: "chevron.down") }.buttonStyle(.borderless).disabled(!canDown)
        }
    }
}

private struct DiagnosticsSheet: View {
    let env: EnvironmentInfo
    @ObservedObject var model: ConnectionsModel
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack { Text("\(env.name) — connection log").font(.headline); Spacer(); Button("Done") { dismiss() } }
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(model.diagnostics) { l in
                        Text("\(Date(timeIntervalSince1970: l.at / 1000).formatted(date: .omitted, time: .standard))  \(l.level.uppercased())  \(l.message)")
                            .font(.system(size: 11, design: .monospaced)).foregroundStyle(l.level == "warn" ? Color.orange : Color.primary).textSelection(.enabled)
                    }
                    if model.diagnostics.isEmpty { Text("No events yet.").foregroundStyle(.secondary) }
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
                Circle().fill(e.state == "connected" ? Color.green : (e.state == "error" ? Color.red : Color.orange)).frame(width: 7, height: 7)
                Text(e.state == "connected" ? "Connected via \(e.activeRoute ?? "route")" : e.state.capitalized)
                if e.state == "connected", let m = e.managedBy, m == "ephemeral" { Text("· temporary Core").foregroundStyle(.secondary) }
                Button("Connections…") { ConnectionsWindowController.shared.present() }.buttonStyle(.link)
            } else {
                Image(systemName: "bolt.horizontal.circle").foregroundStyle(.secondary)
                Text("Melon will install a background Core on first use").foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 11))
        .task(id: sshHost) { await load() }
        .onReceive(timer) { _ in Task { await load() } }
    }

    private func load() async {
        guard !sshHost.isEmpty, let all = try? await client.call("remote.environments", as: [EnvironmentInfo].self) else { return }
        env = all.first { $0.sshHost == sshHost }
    }
}
