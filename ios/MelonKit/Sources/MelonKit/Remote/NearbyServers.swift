#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
#if canImport(Network)
import Network
#endif

/// Melon Servers on the local network (Bonjour `_melon._tcp`, advertised on the server's direct port). A server's TXT
/// record carries `v=1` and `sid` = the first 16 hex characters of SHA-256("melon-bonjour/1\n" + serverId): enough for a
/// phone that already knows the server to recognise it, without the advertisement naming it to everyone on the Wi-Fi.
/// A find is only ever a candidate address: the Noise handshake against the pinned key authenticates it, like any route.
enum NearbyServers {
    static let serviceType = "_melon._tcp"

    /// The advertised id of a server.
    static func sid(serverId: String) -> String {
        let digest = SHA256.hash(data: Data(("melon-bonjour/1\n" + serverId).utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// `ws://<address>:<port>` for a resolved endpoint; nil for one a URL can't carry (an IPv6 link-local with a zone).
    static func url(host: String, port: UInt16) -> String? {
        let h = host.split(separator: "%", maxSplits: 1).count > 1 ? nil : host
        guard let h, !h.isEmpty else { return nil }
        return h.contains(":") ? "ws://[\(h)]:\(port)" : "ws://\(h):\(port)"
    }
}

#if canImport(Network)
/// Browses `_melon._tcp` while running and resolves each advertised server it is looking for to an address and port.
/// `onChange` gets the routes found per advertised `sid`. Denied local-network access just finds nothing (the browser
/// waits; nothing retries in a loop).
@MainActor
final class NearbyBrowser {
    /// Advertised ids worth resolving (the paired servers'); others are ignored.
    var wanted: Set<String> = [] { didSet { if wanted != oldValue { refresh() } } }
    var onChange: (([String: [Route]]) -> Void)?

    private var browser: NWBrowser?
    /// Live results by endpoint, with their sid.
    private var results: [NWEndpoint: String] = [:]
    /// Resolved routes by endpoint.
    private var resolved: [NWEndpoint: Route] = [:]
    private var resolving: [NWEndpoint: NWConnection] = [:]
    private var published: [String: [Route]] = [:]

    var isRunning: Bool { browser != nil }

    func start() {
        guard browser == nil else { return }
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: NearbyServers.serviceType, domain: nil), using: .tcp)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            MainActor.assumeIsolated { self?.update(results) }
        }
        b.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated {
                // A browser that failed (Bonjour unavailable) stays off until the next start (the app coming back).
                if case .failed = state, let self, self.browser === b { self.stop() }
            }
        }
        browser = b
        b.start(queue: .main)
    }

    func stop() {
        browser?.cancel()
        browser = nil
        for c in resolving.values { c.cancel() }
        resolving = [:]
        results = [:]
        resolved = [:]
        publish()
    }

    private func update(_ all: Set<NWBrowser.Result>) {
        var next: [NWEndpoint: String] = [:]
        for r in all {
            guard case .bonjour(let txt) = r.metadata, txt["v"] == "1", let sid = txt["sid"]?.lowercased(), sid.count == 16 else { continue }
            next[r.endpoint] = sid
        }
        results = next
        refresh()
    }

    /// Resolve what is wanted and not resolved yet; forget what went away.
    private func refresh() {
        for (e, c) in resolving where results[e].map({ !wanted.contains($0) }) ?? true {
            c.cancel()
            resolving[e] = nil
        }
        resolved = resolved.filter { e, _ in results[e].map(wanted.contains) ?? false }
        for (e, sid) in results where wanted.contains(sid) && resolved[e] == nil && resolving[e] == nil {
            resolve(e, preferIPv4: true)
        }
        publish()
    }

    /// A short connection to the service gives its address and port (then it is cancelled): IPv4 first, any family if
    /// that fails (an IPv6-only network).
    private func resolve(_ endpoint: NWEndpoint, preferIPv4: Bool) {
        let params = NWParameters.tcp
        if preferIPv4, let ip = params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options { ip.version = .v4 }
        let c = NWConnection(to: endpoint, using: params)
        resolving[endpoint] = c
        let timeout = Task { @MainActor [weak self, weak c] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, let c, let self, self.resolving[endpoint] === c else { return }
            self.resolveFailed(endpoint, c, preferIPv4: preferIPv4)
        }
        c.stateUpdateHandler = { [weak self, weak c] state in
            MainActor.assumeIsolated {
                guard let self, let c, self.resolving[endpoint] === c else { return }
                switch state {
                case .ready:
                    timeout.cancel()
                    self.resolving[endpoint] = nil
                    if case .hostPort(let host, let port)? = c.currentPath?.remoteEndpoint,
                       let url = NearbyServers.url(host: Self.text(host), port: port.rawValue) {
                        self.resolved[endpoint] = Route(kind: .direct, url: url, source: .bonjour, via: .lan)
                        self.publish()
                    }
                    c.cancel()
                case .failed, .waiting:
                    timeout.cancel()
                    self.resolveFailed(endpoint, c, preferIPv4: preferIPv4)
                default:
                    break
                }
            }
        }
        c.start(queue: .main)
    }

    private func resolveFailed(_ endpoint: NWEndpoint, _ c: NWConnection, preferIPv4: Bool) {
        c.cancel()
        resolving[endpoint] = nil
        // Without IPv4, once more on any family; after that the find is left alone until the browser reports it again.
        if preferIPv4, results[endpoint] != nil { resolve(endpoint, preferIPv4: false) }
    }

    private static func text(_ host: NWEndpoint.Host) -> String {
        switch host {
        case .ipv4(let a): "\(a)"
        case .ipv6(let a): "\(a)"
        case .name(let n, _): n
        @unknown default: "\(host)"
        }
    }

    private func publish() {
        var out: [String: [Route]] = [:]
        for (e, route) in resolved.sorted(by: { $0.value.url < $1.value.url }) {
            guard let sid = results[e] else { continue }
            if !(out[sid]?.contains(route) ?? false) { out[sid, default: []].append(route) }
        }
        guard out != published else { return }
        published = out
        onChange?(out)
    }
}
#else
/// Over the platform's own search (`MelonPlatform.nearbySearch`, NsdManager on Android).
@MainActor
final class NearbyBrowser {
    var wanted: Set<String> = [] { didSet { if wanted != oldValue { publish() } } }
    var onChange: (([String: [Route]]) -> Void)?
    private(set) var isRunning = false
    private var found: [MelonNearbyService] = []
    private var published: [String: [Route]] = [:]

    func start() {
        guard !isRunning, let search = MelonPlatform.nearbySearch else { return }
        isRunning = true
        search.start { [weak self] services in
            guard let self, self.isRunning else { return }
            self.found = services
            self.publish()
        }
    }

    func stop() {
        if isRunning { MelonPlatform.nearbySearch?.stop() }
        isRunning = false
        found = []
        publish()
    }

    private func publish() {
        var out: [String: [Route]] = [:]
        for s in found where s.version == "1" {
            let sid = s.sid.lowercased()
            guard wanted.contains(sid), let url = NearbyServers.url(host: s.host, port: s.port) else { continue }
            let route = Route(kind: .direct, url: url, source: .bonjour, via: .lan)
            if !(out[sid]?.contains(route) ?? false) { out[sid, default: []].append(route) }
        }
        for sid in out.keys { out[sid]?.sort { $0.url < $1.url } }
        guard out != published else { return }
        published = out
        onChange?(out)
    }
}
#endif
