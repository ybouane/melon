import Foundation
import SwiftUI
import CoreImage.CIFilterBuiltins

// Melon Remote — view model + wire types for Settings → Connections. Everything executes in the local Core
// (`remote.*` RPC); this layer only renders state and issues commands. No credentials live in the shell.

struct RouteStatusInfo: Codable, Identifiable, Hashable {
    var id: String
    var kind: String
    var priority: Int
    var enabled: Bool
    var url: String?
    var sshHost: String?
    var tlsFingerprint: String?
    var allowInsecure: Bool?
    var state: String
    var latencyMs: Int?
    var error: String?
}

struct EnvironmentInfo: Codable, Identifiable, Hashable {
    var environmentId: String
    var name: String
    var fingerprint: String
    var state: String
    var activeRoute: String?
    var routes: [RouteStatusInfo]
    var coreVersion: String?
    var platform: String?
    var managedBy: String?
    var lastError: String?
    var sshHost: String?
    var id: String { environmentId }
}

struct DeviceRecord: Codable, Identifiable, Hashable {
    var deviceId: String
    var name: String
    var scopes: [String]
    var createdAt: Double
    var lastSeenAt: Double
    var revokedAt: Double?
    var id: String { deviceId }
}

struct ServiceInfo: Codable, Hashable {
    var manager: String
    var installed: Bool
    var running: Bool
    var detail: String?
}

struct ConnectInfo: Codable, Hashable {
    var signedIn: Bool
    var account: String?
    var userCode: String?
    var verificationUri: String?
    var registered: Bool
    var hostname: String?
    var tunnel: String?
    var error: String?
}

struct ConnectEnvInfo: Codable, Identifiable, Hashable {
    var environmentId: String
    var name: String
    var online: Bool
    var hostname: String
    var id: String { environmentId }
}

struct PairingInfo: Codable, Hashable { var url: String; var token: String; var expiresAt: Double; var qrSvg: String }
struct ExposureInfo: Codable, Hashable { var enabled: Bool; var host: String; var port: Int; var urls: [String]; var tlsFingerprint: String? }
struct DiagLine: Codable, Identifiable, Hashable { var at: Double; var level: String; var message: String; var id: Double { at } }

@MainActor
final class ConnectionsModel: ObservableObject {
    @Published var environments: [EnvironmentInfo] = []
    @Published var devices: [DeviceRecord] = []
    @Published var service: ServiceInfo?
    @Published var connect: ConnectInfo?
    @Published var connectEnvs: [ConnectEnvInfo] = []
    @Published var exposure: ExposureInfo?
    @Published var pairing: PairingInfo?
    @Published var sshHosts: [String] = []
    @Published var busy: Set<String> = []
    @Published var error: String?
    @Published var diagnostics: [DiagLine] = []

    private let client = MelonClient()
    private var timer: Timer?

    func startPolling() {
        stopPolling()
        Task { await refreshAll() }
        timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refreshLive() }
        }
    }
    func stopPolling() { timer?.invalidate(); timer = nil }

    private func rpc<T: Decodable>(_ method: String, _ params: [String: Any] = [:], as: T.Type) async -> T? {
        do { return try await client.call(method, params: params, as: T.self) }
        catch { self.error = error.localizedDescription; return nil }
    }
    private func quiet<T: Decodable>(_ method: String, _ params: [String: Any] = [:], as: T.Type) async -> T? {
        try? await client.call(method, params: params, as: T.self)
    }

    /// Cheap, frequent: connection state + Melon Connect progress.
    func refreshLive() async {
        if let e = await quiet("remote.environments", as: [EnvironmentInfo].self) { environments = e }
        if let c = await quiet("remote.connectStatus", as: ConnectInfo.self) { connect = c }
    }

    func refreshAll() async {
        await refreshLive()
        if let d = await quiet("remote.devices", as: [DeviceRecord].self) { devices = d }
        if let s = await quiet("remote.service", ["action": "status"], as: ServiceInfo.self) { service = s }
        if let h = await quiet("ssh.hosts", as: [SshHostLite].self) { sshHosts = h.map(\.host) }
        if let x = await quiet("remote.exposure", as: ExposureInfo.self) { exposure = x }
        if connect?.signedIn == true, let l = await quiet("remote.connectEnvironments", as: [ConnectEnvInfo].self) { connectEnvs = l }
    }

    private func run(_ key: String, _ work: () async -> Void) async {
        busy.insert(key); error = nil
        await work()
        busy.remove(key)
        await refreshAll()
    }

    func addSsh(host: String, installService: Bool) async {
        await run("addSsh") { _ = await rpc("remote.addSsh", ["host": host, "install": true, "service": installService], as: EnvironmentInfo.self) }
    }
    func pair(url: String) async { await run("pair") { _ = await rpc("remote.pair", ["url": url], as: EnvironmentInfo.self) } }
    func connectEnv(_ id: String) async { await run("c:\(id)") { _ = await rpc("remote.connect", ["environmentId": id], as: EnvironmentInfo.self) } }
    func disconnectEnv(_ id: String) async { await run("c:\(id)") { _ = await rpc("remote.disconnect", ["environmentId": id], as: EnvironmentInfo.self) } }
    func removeEnv(_ id: String) async {
        await run("c:\(id)") { _ = try? await client.callRaw("remote.remove", params: ["environmentId": id]) }
    }
    func loadDiagnostics(_ id: String) async {
        if let d = await rpc("remote.diagnostics", ["environmentId": id], as: [DiagLine].self) { diagnostics = d }
    }

    /// Persist a new route order / enabled set (priority = array index; lower is preferred).
    func setRoutes(_ env: EnvironmentInfo, _ routes: [RouteStatusInfo]) async {
        let list: [[String: Any]] = routes.enumerated().map { i, r in
            var d: [String: Any] = ["id": r.id, "kind": r.kind, "priority": i * 10, "enabled": r.enabled]
            if let u = r.url { d["url"] = u }
            if let s = r.sshHost { d["sshHost"] = s }
            if let t = r.tlsFingerprint { d["tlsFingerprint"] = t }
            if let a = r.allowInsecure { d["allowInsecure"] = a }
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

    func setExposure(_ on: Bool) async {
        await run("exposure") { if let x = await rpc("remote.exposure", ["enable": on], as: ExposureInfo.self) { exposure = x } }
        if !on { pairing = nil }
    }
    func createPairing() async { await run("pairing") { pairing = await rpc("remote.pairingCreate", ["ttlSec": 300], as: PairingInfo.self) } }
    func revoke(_ id: String) async { await run("dev:\(id)") { _ = try? await client.callRaw("remote.revokeDevice", params: ["deviceId": id]) } }
    func rotateKeys() async { await run("rotate") { _ = await rpc("remote.rotateKeys", as: [String: String].self) } }

    func connectSignIn() async { await run("signin") { if let c = await rpc("remote.connectSignIn", as: ConnectInfo.self) { connect = c } } }
    func connectSignOut() async { await run("signout") { if let c = await rpc("remote.connectSignOut", as: ConnectInfo.self) { connect = c } } }
    func connectRegister() async { await run("register") { if let c = await rpc("remote.connectRegister", as: ConnectInfo.self) { connect = c } } }
    func connectAdd(_ id: String) async { await run("ca:\(id)") { _ = await rpc("remote.connectAdd", ["environmentId": id], as: EnvironmentInfo.self) } }
}

struct SshHostLite: Codable { var host: String }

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
