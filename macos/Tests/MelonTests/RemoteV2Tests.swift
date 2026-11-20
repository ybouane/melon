import AppKit
import SwiftUI
import XCTest
@testable import Melon

/// The shell's side of Melon Remote protocol v2: wire decoding, the comparison words, scope narrowing, and (with
/// `MELON_RENDER_DIR` set) PNG renders of the Connections window and the approval cards for visual review.
@MainActor
final class RemoteV2Tests: XCTestCase {
    func testPairWordsMatchTheCore() {
        // core/src/secure/session.ts displayFingerprint(32 × 0x07) = "joyg-7dso-hj3r-…"; the Core shows its first 3 groups, upper case.
        let key = Data(repeating: 7, count: 32).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        XCTAssertEqual(PairWords.of(publicKey: key), "JOYG 7DSO HJ3R")
    }

    func testNarrowingScopes() {
        let offered = ["spaces", "fs", "pty", "agents", "git"]
        XCTAssertEqual(PairingScopes.narrow(offered, terminal: false, agents: true), ["spaces", "fs", "agents", "git"])
        XCTAssertEqual(PairingScopes.narrow(offered, terminal: true, agents: false), ["spaces", "fs", "pty", "git"])
    }

    func testRouteLabels() {
        XCTAssertEqual(RouteKindLabel.name("direct"), "Local network")
        XCTAssertEqual(RouteKindLabel.name("lan"), "Local network")
        XCTAssertEqual(RouteKindLabel.name("tunnel"), "Cloudflare tunnel")
        XCTAssertEqual(RouteKindLabel.name("ssh"), "SSH")
    }

    func testPairLinkServerName() {
        XCTAssertEqual(ConnectionsModel.serverName(inPairLink: "melon://pair?v=2&s=ms2_x&k=a&i=b&c=c&u=wss%3A%2F%2Fa.trycloudflare.com&n=Build%20Box"), "Build Box")
        XCTAssertNil(ConnectionsModel.serverName(inPairLink: "melon://pair?v=2&s=ms2_x"))
    }

    func testDecodesV2Summaries() throws {
        let env = """
        {"environmentId":"ms2_abc","name":"devbox","fingerprint":"joyg-7dso-hj3r-luqb-2vz5-bksc-g5ro-kxnl","state":"error",
         "activeRoute":"tunnel","routes":[{"id":"pair-0","kind":"tunnel","priority":20.01,"enabled":true,"url":"wss://x.trycloudflare.com",
         "source":"pairing","state":"denied"}],"serverId":"ms2_abc","edPub":"AAAA",
         "keyChanged":{"presented":"BBBB","presentedFingerprint":"aaaa-bbbb","at":1700000000000},"pendingRevocations":2,"addressSource":"pairing"}
        """
        let e = try JSONDecoder().decode(EnvironmentInfo.self, from: Data(env.utf8))
        XCTAssertEqual(e.keyChanged?.presented, "BBBB")
        XCTAssertEqual(e.routes.first?.priority, 20.01)
        let access = """
        {"settings":{"tunnel":true,"direct":false,"publish":false},"tunnel":{"state":"running","url":"https://a.trycloudflare.com","restarts":0},
         "endpoint":{"v":1,"serverId":"ms2_abc","generation":3,"issuedAt":1,"expiresAt":2,"urls":[{"kind":"tunnel","url":"wss://a.trycloudflare.com"}],"sig":"x"},
         "listening":true}
        """
        XCTAssertEqual(try JSONDecoder().decode(AccessInfo.self, from: Data(access.utf8)).tunnel.state, "running")
        let req = """
        {"requestId":"r1","name":"iPhone","platform":"ios","publicKey":"k","fingerprint":"f","words":"JOYG 7DSO HJ3R",
         "scopes":["spaces","pty","agents"],"expiresAt":1700000000000}
        """
        XCTAssertEqual(try JSONDecoder().decode(PairingRequestInfo.self, from: Data(req.utf8)).words, "JOYG 7DSO HJ3R")
    }

    // MARK: Renders (opt-in)

    func testRenderViews() throws {
        guard let dir = ProcessInfo.processInfo.environment["MELON_RENDER_DIR"] else { throw XCTSkip("set MELON_RENDER_DIR to render") }
        let now = Date().timeIntervalSince1970 * 1000
        let m = ConnectionsModel()
        m.local = LocalServerInfo(serverId: "ms2_local", fingerprint: "q3xk-p9mz-rt4v-a2bd-77hn-wd3e-ks2f-mm4p", hostname: "studio")
        m.access = AccessInfo(settings: RemoteSettings(tunnel: true, direct: true, directPort: 7461, publish: true),
                              tunnel: TunnelStatus(state: "running", url: "https://quiet-river-melon.trycloudflare.com", since: now, restarts: 0, error: nil),
                              endpoint: SignedEndpoint(serverId: "ms2_local", generation: 4, issuedAt: now, expiresAt: now + 7_200_000,
                                                       urls: [EndpointURL(kind: "tunnel", url: "wss://quiet-river-melon.trycloudflare.com"),
                                                              EndpointURL(kind: "direct", url: "ws://192.168.1.20:7461")]),
                              listening: true)
        m.environments = [
            EnvironmentInfo(environmentId: "ms2_a", name: "devbox", fingerprint: "joyg-7dso-hj3r-luqb-2vz5-bksc-g5ro-kxnl", state: "connected",
                            activeRoute: "tunnel",
                            routes: [RouteStatusInfo(id: "ssh", kind: "ssh", priority: 0, enabled: true, url: nil, sshHost: "devbox", source: "ssh", state: "unhealthy", latencyMs: nil, error: "timed out"),
                                     RouteStatusInfo(id: "lease-0", kind: "tunnel", priority: 10, enabled: true, url: "wss://bold-ant.trycloudflare.com", sshHost: nil, source: "lease", state: "healthy", latencyMs: 42, error: nil)],
                            coreVersion: "156.0.1", platform: "linux", managedBy: "service", lastError: nil, sshHost: "devbox",
                            serverId: "ms2_a", edPub: "AAAA", keyChanged: nil, pendingRevocations: 1, addressSource: "lease"),
            EnvironmentInfo(environmentId: "ms2_b", name: "Office Mac", fingerprint: "b7ka-22mf-xx3p-qq4r-hh2n-8kd3-ppa2-ws4d", state: "error",
                            activeRoute: nil,
                            routes: [RouteStatusInfo(id: "pair-0", kind: "direct", priority: 10, enabled: true, url: "ws://10.0.0.5:7461", sshHost: nil, source: "pairing", state: "denied", latencyMs: nil, error: nil)],
                            coreVersion: "156.0.1", platform: "darwin", managedBy: "foreground", lastError: "identity changed", sshHost: nil,
                            serverId: "ms2_b", edPub: "BBBB",
                            keyChanged: KeyChangeInfo(presented: "CCCC", presentedFingerprint: "zz9q-m2kd-44xa-p0lr-ee3w-vv7c-ab2k-n8ds", at: now - 600_000),
                            pendingRevocations: nil, addressSource: "pairing"),
        ]
        m.devices = [
            DeviceRecord(deviceId: "d1", clientId: "c1", name: "Youssef's iPhone", platform: "ios", publicKey: "k", fingerprint: "mm2k-a8pq-0dd3-zz7x-q2re-hh4k-w9ax-bb2c",
                         scopes: ["spaces", "fs", "agents", "git"], spaces: ["s1"], createdAt: now - 86_400_000, lastSeenAt: now - 120_000, revokedAt: nil, approvedBy: "local", online: 1),
            DeviceRecord(deviceId: "d2", clientId: "c2", name: "MacBook Air", platform: "darwin", publicKey: "k2", fingerprint: nil,
                         scopes: ["spaces", "fs", "pty", "agents", "git"], spaces: nil, createdAt: now - 9_000_000_000, lastSeenAt: now - 7_200_000, revokedAt: nil, approvedBy: "ssh-bootstrap", online: 0),
        ]
        m.pendingRequests = [PairingRequestInfo(requestId: "r1", name: "iPad", platform: "ipados", fingerprint: "f", words: "joyg 7dso hj3r",
                                                scopes: ["spaces", "fs", "pty", "agents"], spaces: nil, expiresAt: now + 500_000)]
        m.pendingRevocations = [PendingRevocation(environmentId: "ms2_b", name: "Office Mac", spaceId: "3f0c9a1e-aaaa", edPub: nil, at: now - 3_600_000)]
        m.invitation = InvitationInfo(id: "i", link: "melon://pair?v=2&s=ms2_local&k=AAAA&i=BBBB&c=CCCC&u=wss%3A%2F%2Fquiet-river-melon.trycloudflare.com&n=studio",
                                      expiresAt: now + 590_000, scopes: [], spaces: nil, preApproved: false, qrSvg: nil)
        m.service = ServiceInfo(manager: "launchd", installed: true, running: true, detail: nil)
        m.waitingForApproval = "Build Box"
        m.myWords = "joyg 7dso hj3r"

        try render(ConnectionsView(model: m).frame(width: 760, height: 2300), to: "\(dir)/connections.png", dark: false)
        try render(ConnectionsView(model: m).frame(width: 760, height: 2300), to: "\(dir)/connections-dark.png", dark: true)
        let req = m.pendingRequests[0]
        try render(PairingApprovalView(request: req, approve: { _ in }, decline: {}, close: {}).frame(width: ApprovalPanels.width), to: "\(dir)/pairing-prompt.png", dark: true)
        try render(SpaceGrantApprovalView(request: SpaceGrantRequest(grantId: "g", spaceId: "s", spaceName: "melon", deviceName: "Youssef's iPhone", platform: "ios"),
                                          approve: {}, decline: {}, close: {}).frame(width: ApprovalPanels.width), to: "\(dir)/grant-prompt.png", dark: true)
    }

    private func render(_ view: some View, to path: String, dark: Bool) throws {
        let host = NSHostingView(rootView: view.environment(\.colorScheme, dark ? .dark : .light))
        host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = host.appearance
        window.backgroundColor = dark ? .black : .windowBackgroundColor
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { throw XCTSkip("no bitmap") }
        host.cacheDisplay(in: host.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
    }
}
