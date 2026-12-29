import Foundation
import SwiftUI
import CoreImage.CIFilterBuiltins
import CryptoKit

// Melon Remote — view model + wire types for Settings → Connections (protocol v2, docs/REMOTE-PROTOCOL.md). Everything
// executes in the local Core (`remote.*`, `devices.*`, `pairing.*` RPC); this layer only renders state and issues
// commands. No credentials live in the shell.

struct RouteStatusInfo: Codable, Identifiable, Hashable {
    var id: String
    var kind: String
    var priority: Double
    var enabled: Bool
    var url: String?
    var sshHost: String?
    /// Where the address came from: `pairing`, `lease`, `manual` or `ssh`.
    var source: String?
    var state: String
    var latencyMs: Int?
    var error: String?
    /// A direct route's network: `lan`, `tailnet`, `ipv6` or `mapped`.
    var via: String?
}

/// The route a live session uses: its kind and network, the address, the latency (session pings, else the probe).
struct ActiveRouteInfo: Codable, Hashable {
    var kind: String
    var via: String?
    var host: String?
    var latencyMs: Int?
    var source: String?
}

/// The server's identity key changed: the link is stopped until the person verifies the new one.
struct KeyChangeInfo: Codable, Hashable {
    var presented: String?
    var presentedFingerprint: String?
    var at: Double
}

struct EnvironmentInfo: Codable, Identifiable, Hashable {
    var environmentId: String
    var name: String
    var fingerprint: String
    var state: String
    var activeRoute: String?
    var active: ActiveRouteInfo?
    var routes: [RouteStatusInfo]
    var coreVersion: String?
    var platform: String?
    var managedBy: String?
    var lastError: String?
    var sshHost: String?
    var serverId: String?
    var edPub: String?
    var keyChanged: KeyChangeInfo?
    var pendingRevocations: Int?
    var addressSource: String?
    /// An older Melon Server that couldn't be updated in the background: offered as "Update…" (may ask for the SSH password).
    var serverUpdate: ServerUpdateInfo?
    /// The Spaces here that live on this server (empty: no Space uses it).
    var spaces: [ServerSpaceInfo]?
    /// Not connected because no Space uses it.
    var idle: Bool?
    var id: String { environmentId }
    var inUse: Bool { !(spaces ?? []).isEmpty }
}

struct ServerSpaceInfo: Codable, Hashable, Identifiable {
    var spaceId: String
    var name: String
    var icon: String?
    var accent: String?
    var id: String { spaceId }
}

struct ServerUpdateInfo: Codable, Hashable {
    var from: String?
    var to: String
    var needsSignIn: Bool
    var reason: String?
}

/// A device this Mac (as a Melon Server) has authorized (`devices.list`).
struct DeviceRecord: Codable, Identifiable, Hashable {
    var deviceId: String
    var clientId: String?
    var name: String
    var platform: String?
    var publicKey: String?
    var fingerprint: String?
    var scopes: [String]
    var spaces: [String]?
    var createdAt: Double
    var lastSeenAt: Double
    var revokedAt: Double?
    var approvedBy: String?
    var online: Int?
    /// How it was let in (`account`: through the Melon account).
    var basis: String?
    var id: String { deviceId }
}

/// A new device waiting for approval (`pairing.request` event / `pairing.pending`).
struct PairingRequestInfo: Codable, Identifiable, Hashable {
    var requestId: String
    var name: String
    var platform: String
    var fingerprint: String
    var words: String
    var scopes: [String]
    var spaces: [String]?
    var expiresAt: Double
    var id: String { requestId }
}

struct ServiceInfo: Codable, Hashable {
    var manager: String
    var installed: Bool
    var running: Bool
    var detail: String?
}

/// `pairing.invite`: a single-use invitation (QR + `melon://pair?v=2&…` link).
struct InvitationInfo: Codable, Hashable {
    var id: String
    var link: String
    var expiresAt: Double
    var scopes: [String]
    var spaces: [String]?
    var preApproved: Bool
    var qrSvg: String?
}

struct TunnelStatus: Codable, Hashable {
    var state: String
    var url: String?
    var since: Double?
    var restarts: Int
    var error: String?
}

struct EndpointURL: Codable, Hashable { var kind: String; var url: String; var via: String? }
struct SignedEndpoint: Codable, Hashable {
    var serverId: String
    var generation: Int
    var issuedAt: Double
    var expiresAt: Double
    var urls: [EndpointURL]
}
struct RemoteSettings: Codable, Hashable {
    var tunnel: Bool; var direct: Bool; var directPort: Int?; var publish: Bool
    /// The person chose direct on or off (else it follows the tunnel).
    var directChoice: Bool?
    var portMapping: Bool?
}
/// Router port mapping (NAT-PMP / UPnP) on this Mac.
struct PortMappingInfo: Codable, Hashable {
    struct Mapping: Codable, Hashable { var externalIp: String; var externalPort: Int; var `protocol`: String }
    var state: String
    var mapping: Mapping?
    var reason: String?
}
/// `remote.access`: this Mac's remote-access settings + live tunnel status + signed endpoint.
struct AccessInfo: Codable, Hashable {
    var settings: RemoteSettings
    var tunnel: TunnelStatus
    var endpoint: SignedEndpoint?
    var listening: Bool
    var portMapping: PortMappingInfo?
}

struct PendingRevocation: Codable, Identifiable, Hashable {
    var environmentId: String
    var name: String
    var spaceId: String
    var edPub: String?
    var at: Double
    var id: String { "\(environmentId)|\(spaceId)|\(edPub ?? "*")|\(at)" }
}

/// This Mac's own identity as a Melon Server (from `remote.info`).
struct LocalServerInfo: Codable, Hashable { var serverId: String?; var fingerprint: String?; var hostname: String? }

struct DiagLine: Codable, Identifiable, Hashable { var at: Double; var level: String; var message: String; var id: Double { at } }

/// Display names for route kinds (v1 kinds still decode: `lan`/`vpn` are direct routes).
enum RouteKindLabel {
    /// A route's name with its network: "Local network", "Tailscale", "IPv6", "Router port mapping", "Cloudflare tunnel".
    static func name(_ kind: String?, via: String?) -> String {
        guard kind == "direct" || kind == "lan" || kind == "vpn" else { return name(kind) }
        switch via {
        case "tailnet": return "Tailscale"
        case "ipv6": return "IPv6"
        case "mapped": return t("Router port mapping")
        default: return t("Local network")
        }
    }

    /// The live route in a few words: "Directly, on the local network · 4 ms" / "Through the Cloudflare tunnel · 85 ms".
    static func describe(_ a: ActiveRouteInfo) -> String {
        let how: String
        switch a.kind {
        case "tunnel": how = t("Through the Cloudflare tunnel")
        case "ssh": how = t("Through an SSH connection")
        case "local": how = t("On this computer")
        default:
            switch a.via {
            case "tailnet": how = t("Directly, over Tailscale")
            case "ipv6": how = t("Directly, over IPv6")
            case "mapped": how = t("Directly, through your router's port mapping")
            default: how = a.source == "bonjour" ? t("Directly, on the local network (found nearby)") : t("Directly, on the local network")
            }
        }
        return a.latencyMs.map { t("{how} · {value} ms", ["how": how, "value": $0]) } ?? how
    }

    static func name(_ kind: String?) -> String {
        switch kind {
        case "direct", "lan", "vpn": return t("Local network")
        case "tunnel": return t("Cloudflare tunnel")
        case "ssh": return "SSH"
        case "relay": return t("Relay (retired)")
        case "local": return t("This computer")
        case nil: return "—"
        default: return kind!
        }
    }
    static func source(_ s: String?) -> String? {
        switch s {
        case "lease": return t("signed address lease")
        case "pairing": return t("pairing link")
        case "manual": return t("entered by hand")
        case "ssh": return "SSH"
        case "bonjour": return t("found on the local network")
        default: return nil
        }
    }
}

/// The scopes a person can switch per device in the UI (the rest of a device's scopes are kept as they are).
enum DeviceScopeToggle: String, CaseIterable, Identifiable {
    case terminal = "pty", agents = "agents", files = "fs"
    var id: String { rawValue }
    var label: String {
        switch self { case .terminal: return t("Terminal"); case .agents: return t("Agents"); case .files: return t("Files") }
    }
}

extension Notification.Name {
    /// The Core's `remote.server` event (tunnel status / endpoint changed), re-posted by AppModel.
    static let melonRemoteServer = Notification.Name("melon.remote.server")
    /// `pairing.request` / `pairing.resolved`: the pending-request list changed.
    static let melonPairingChanged = Notification.Name("melon.pairing.changed")
}

@MainActor
final class ConnectionsModel: ObservableObject {
    @Published var environments: [EnvironmentInfo] = []
    @Published var devices: [DeviceRecord] = []
    @Published var service: ServiceInfo?
    @Published var access: AccessInfo?
    @Published var invitation: InvitationInfo?
    @Published var pendingRequests: [PairingRequestInfo] = []
    @Published var pendingRevocations: [PendingRevocation] = []
    @Published var local: LocalServerInfo?
    @Published var sshHosts: [String] = []
    @Published var busy: Set<String> = []
    @Published var error: String?
    @Published var notice: String?
    @Published var diagnostics: [DiagLine] = []
    /// `remote.pair` is waiting for another device to approve this one.
    @Published var waitingForApproval: String?
    /// The words the server's approver sees for this Mac while `remote.pair` waits (to compare both screens).
    @Published var myWords: String?

    private let client = MelonClient()
    private var timer: Timer?
    private var observers: [Any] = []

    func startPolling() {
        stopPolling()
        Task { await refreshAll() }
        timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refreshLive() }
        }
        observers.append(NotificationCenter.default.addObserver(forName: .melonRemoteServer, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.refreshAccess() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: .melonPairingChanged, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.refreshDevices() }
        })
    }
    func stopPolling() {
        timer?.invalidate(); timer = nil
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
    }

    private func rpc<T: Decodable>(_ method: String, _ params: [String: Any] = [:], timeout: TimeInterval? = nil, as: T.Type) async -> T? {
        do { return try await client.call(method, params: params, timeout: timeout, as: T.self) }
        catch { self.error = error.localizedDescription; return nil }
    }
    @discardableResult
    private func rpcVoid(_ method: String, _ params: [String: Any] = [:]) async -> Bool {
        do { _ = try await client.callRaw(method, params: params); return true }
        catch { self.error = error.localizedDescription; return false }
    }
    private func quiet<T: Decodable>(_ method: String, _ params: [String: Any] = [:], as: T.Type) async -> T? {
        await client.tryCall(method, params: params, as: T.self)
    }

    /// Cheap, frequent: connection state.
    func refreshLive() async {
        if let e = await quiet("remote.environments", as: [EnvironmentInfo].self) { environments = e }
    }

    func refreshAccess() async {
        if let a = await quiet("remote.access", as: AccessInfo.self) { access = a }
    }

    func refreshDevices() async {
        if let d = await quiet("devices.list", as: [DeviceRecord].self) { devices = d }
        if let p = await quiet("pairing.pending", as: [PairingRequestInfo].self) { pendingRequests = p }
    }

    func refreshAll() async {
        await refreshLive()
        await refreshDevices()
        await refreshAccess()
        if let r = await quiet("remote.pendingRevocations", as: [PendingRevocation].self) { pendingRevocations = r }
        if let s = await quiet("remote.service", ["action": "status"], as: ServiceInfo.self) { service = s }
        if let h = await quiet("ssh.hosts", as: [SshHostLite].self) { sshHosts = h.map(\.host) }
        if local == nil, let l = await quiet("remote.info", as: LocalServerInfo.self) { local = l }
    }

    private func run(_ key: String, _ work: () async -> Void) async {
        busy.insert(key); error = nil
        await work()
        busy.remove(key)
        await refreshAll()
    }

    // MARK: Remote servers

    func addSsh(host: String, installService: Bool) async {
        await run("addSsh") { _ = await rpc("remote.addSsh", ["host": host, "install": true, "service": installService], as: EnvironmentInfo.self) }
    }

    /// Pair with a `melon://pair?v=2&…` link. The server's owner approves this device on one of their devices, which can
    /// take a while: the call waits up to ~10 minutes.
    func pair(link: String) async {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        waitingForApproval = Self.serverName(inPairLink: trimmed) ?? t("the server")
        if let me = await quiet("remote.deviceIdentity", as: DeviceIdentityInfo.self) { myWords = PairWords.of(publicKey: me.publicKey) }
        await run("pair") {
            if let env = await rpc("remote.pair", ["url": trimmed], timeout: 11 * 60, as: EnvironmentInfo.self) {
                notice = t("Paired with {name}.", ["name": env.name])
            }
        }
        waitingForApproval = nil
        myWords = nil
    }

    /// The server name (`n=`) carried by a pairing link, for "Waiting for approval on <server>…".
    static func serverName(inPairLink link: String) -> String? {
        guard let c = URLComponents(string: link) else { return nil }
        return c.queryItems?.first(where: { $0.name == "n" })?.value.flatMap { $0.isEmpty ? nil : $0 }
    }

    func connectEnv(_ id: String) async { await run("c:\(id)") { _ = await rpc("remote.connect", ["environmentId": id], as: EnvironmentInfo.self) } }
    func disconnectEnv(_ id: String) async { await run("c:\(id)") { _ = await rpc("remote.disconnect", ["environmentId": id], as: EnvironmentInfo.self) } }
    /// The person asked to update a server's Melon Server: over its session when it can update itself, else over SSH
    /// (which may ask for the SSH password, saying why).
    func updateEnv(_ id: String) async {
        await run("u:\(id)") { _ = await rpc("remote.updateEnvironment", ["environmentId": id], timeout: 20 * 60, as: EnvironmentInfo.self) }
    }
    func removeEnv(_ id: String) async { await run("c:\(id)") { await rpcVoid("remote.remove", ["environmentId": id]) } }
    func loadDiagnostics(_ id: String) async {
        if let d = await rpc("remote.diagnostics", ["environmentId": id], as: [DiagLine].self) { diagnostics = d }
    }

    /// Re-point a paired server at a new address (a `melon://pair` link or a `wss://…` URL); its identity stays pinned.
    func updateAddress(_ env: EnvironmentInfo, link: String) async -> Bool {
        var ok = false
        await run("addr:\(env.id)") {
            ok = await rpc("remote.updateAddress", ["environmentId": env.id, "link": link.trimmingCharacters(in: .whitespacesAndNewlines)],
                           as: EnvironmentInfo.self) != nil
        }
        return ok
    }

    /// The person verified (out of band) that the server's new identity is legitimate. Never called automatically.
    func acceptIdentity(_ env: EnvironmentInfo) async {
        guard let presented = env.keyChanged?.presented else { return }
        await run("key:\(env.id)") { _ = await rpc("remote.acceptIdentity", ["environmentId": env.id, "edPub": presented], as: EnvironmentInfo.self) }
    }

    /// Persist a new route order / enabled set (priority = array index; lower is preferred).
    func setRoutes(_ env: EnvironmentInfo, _ routes: [RouteStatusInfo]) async {
        let list: [[String: Any]] = routes.enumerated().map { i, r in
            var d: [String: Any] = ["id": r.id, "kind": r.kind, "priority": i * 10, "enabled": r.enabled]
            if let u = r.url { d["url"] = u }
            if let s = r.sshHost { d["sshHost"] = s }
            if let s = r.source { d["source"] = s }
            return d
        }
        await run("routes:\(env.id)") { _ = await rpc("remote.setRoutes", ["environmentId": env.id, "routes": list], as: EnvironmentInfo.self) }
    }

    func service(_ action: String, environmentId: String? = nil) async {
        await run("service") {
            var p: [String: Any] = ["action": action]
            if let e = environmentId { p["environmentId"] = e }
            if let s = await rpc("remote.service", p, as: ServiceInfo.self) { service = s }
        }
    }

    // MARK: This Mac as a server

    func setTunnel(_ on: Bool) async {
        await setAccess(["tunnel": on])
        if on { RemoteAccessPrep.offer(.reachable) }
    }
    func setDirect(_ on: Bool) async {
        await setAccess(["direct": on])
        if on { RemoteAccessPrep.offer(.reachable) }
    }
    func setPortMapping(_ on: Bool) async { await setAccess(["portMapping": on]) }
    private func setAccess(_ p: [String: Any]) async {
        await run("access") { if let a = await rpc("remote.access", p, as: AccessInfo.self) { access = a } }
    }

    func createInvitation() async {
        await run("invite") { invitation = await rpc("pairing.invite", ["ttlSec": 600], as: InvitationInfo.self) }
    }

    func approve(_ r: PairingRequestInfo, scopes: [String]) async {
        await run("req:\(r.id)") { await rpcVoid("pairing.approve", ["requestId": r.requestId, "scopes": scopes]) }
        if invitation != nil { invitation = nil }   // single use: it was just consumed
        if error == nil { RemoteAccessPrep.offer(.deviceApproved) }
    }
    func deny(_ r: PairingRequestInfo) async {
        await run("req:\(r.id)") { await rpcVoid("pairing.deny", ["requestId": r.requestId]) }
    }

    func rename(_ d: DeviceRecord, to name: String) async {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !n.isEmpty, n != d.name else { return }
        await run("dev:\(d.id)") { await rpcVoid("devices.rename", ["deviceId": d.deviceId, "name": n]) }
    }

    /// Switch one of the person-facing scopes (terminal / agents / files) on a device, keeping everything else.
    func setScope(_ d: DeviceRecord, _ scope: DeviceScopeToggle, _ on: Bool) async {
        var scopes = d.scopes.filter { $0 != scope.rawValue }
        if on { scopes.append(scope.rawValue) }
        var p: [String: Any] = ["deviceId": d.deviceId, "scopes": scopes]
        // Omitting `spaces` would make a Space-restricted device unrestricted: always carry its list over.
        if let s = d.spaces { p["spaces"] = s }
        await run("dev:\(d.id)") { await rpcVoid("devices.setPermissions", p) }
    }

    func revoke(_ d: DeviceRecord) async {
        await run("dev:\(d.id)") { await rpcVoid("devices.revoke", ["deviceId": d.deviceId]) }
        if d.basis == "account", let key = d.publicKey { await CloudAccount.shared.signOutDevice(publicKey: key) }
    }
}

struct SshHostLite: Codable { var host: String }

/// `remote.deviceIdentity`: this installation's device identity (public parts only).
struct DeviceIdentityInfo: Codable, Hashable {
    var clientId: String
    var publicKey: String
    var encPublicKey: String
    var name: String
}

/// The short phrase both screens show while a device waits for approval — the same derivation as the Core's
/// (`authority.ts`: the first three groups of the identity key's display fingerprint, base32(SHA-256(edPub))).
enum PairWords {
    static func of(publicKey b64u: String) -> String? {
        var s = b64u.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        guard let raw = Data(base64Encoded: s) else { return nil }
        let digest = Array(SHA256.hash(data: raw))
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
        var out = "", bits = 0, value = 0
        for b in digest {
            value = (value << 8) | Int(b); bits += 8
            while bits >= 5 { out.append(alphabet[(value >> (bits - 5)) & 31]); bits -= 5 }
            value &= (1 << bits) - 1
        }
        let fp = String(out.prefix(12))
        return stride(from: 0, to: fp.count, by: 4).map { i -> String in
            let a = fp.index(fp.startIndex, offsetBy: i)
            return String(fp[a..<fp.index(a, offsetBy: 4)])
        }.joined(separator: " ").uppercased()   // upper case on every device, like the Core's and the phone's
    }
}

/// A native QR code (CoreImage) for a pairing URL — no web view, no SVG decoding.
enum QRImage {
    static func make(_ text: String, scale: CGFloat = 6) -> NSImage? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) else { return nil }
        let rep = NSCIImageRep(ciImage: out)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }
}
