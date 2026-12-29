import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Synchronization

// The v2 transport (docs/REMOTE-PROTOCOL.md §2): one WebSocket to `<base>/v2/connect`, subprotocol `melon.v2`, over
// whatever route reaches the server (direct LAN/Tailscale, a Cloudflare Quick Tunnel). The transport is never trusted:
// the Noise handshake authenticates the server against its pinned key on every connection, so plain `ws://` is fine.

enum Transport {
    /// `wss://x.trycloudflare.com` → `wss://x.trycloudflare.com/v2/connect` (http(s) map to ws(s); query dropped).
    static func connectURL(_ base: String) -> URL? {
        guard var c = URLComponents(string: base), let scheme = c.scheme?.lowercased(), c.host?.isEmpty == false else { return nil }
        switch scheme {
        case "https": c.scheme = "wss"
        case "http": c.scheme = "ws"
        case "ws", "wss": break
        default: return nil
        }
        c.path = MelonSecure.wsPath
        c.query = nil
        c.fragment = nil
        return c.url
    }

    /// An open WebSocket and the URLSession that owns it (invalidate the session when the socket is done).
    final class Socket: @unchecked Sendable {
        let task: any MelonSocket
        /// Nil for a platform's own socket (`MelonPlatform.socketOpener`).
        let session: URLSession?
        let route: Route

        init(task: any MelonSocket, session: URLSession?, route: Route) {
            self.task = task
            self.session = session
            self.route = route
        }

        func discard() {
            task.shut(code: 1001, reason: nil)
            session?.finishTasksAndInvalidate()
        }
    }

    /// Resolves once the upgrade completed (or failed): URLSession only reports it to a delegate.
    private final class OpenDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
        private let cont = Mutex<CheckedContinuation<Void, Error>?>(nil)

        func arm(_ c: CheckedContinuation<Void, Error>) { cont.withLock { $0 = c } }

        private func resolve(_ error: Error?) {
            guard let c = cont.withLock({ c in defer { c = nil }; return c }) else { return }
            if let error { c.resume(throwing: error) } else { c.resume() }
        }

        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
            resolve(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            resolve(error ?? URLError(.networkConnectionLost))
        }

        func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
                        reason: Data?) {
            resolve(URLError(.networkConnectionLost))
        }
    }

    /// Open one route's WebSocket within `timeout` (cancellable).
    static func open(_ route: Route, timeout: Duration) async throws -> Socket {
        guard let url = connectURL(route.url) else { throw MelonKitError.protocolError(L("Not a server address: {url}", ["url": route.url])) }
        if let opener = MelonPlatform.socketOpener {
            return Socket(task: try await opener(url, [MelonSecure.wsSubprotocol], timeout), session: nil, route: route)
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = Double(timeout.components.seconds) + 1
        config.httpShouldSetCookies = false
        #if canImport(Darwin)
        config.waitsForConnectivity = false
        #endif
        config.urlCache = nil
        let delegate = OpenDelegate()
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        let task = session.webSocketTask(with: url, protocols: [MelonSecure.wsSubprotocol])
        task.maximumMessageSize = 1 << 20
        let timer = Task {
            try await Task.sleep(for: timeout)
            task.cancel(with: .goingAway, reason: nil)
        }
        defer { timer.cancel() }
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    delegate.arm(c)
                    task.resume()
                }
            } onCancel: {
                task.cancel(with: .goingAway, reason: nil)
            }
            return Socket(task: task, session: session, route: route)
        } catch {
            session.invalidateAndCancel()
            if Task.isCancelled { throw CancellationError() }
            throw error
        }
    }

    /// A name that doesn't resolve (yet): brand-new `*.trycloudflare.com` names take a few seconds to exist.
    static func isDNSFailure(_ error: Error) -> Bool {
        guard let u = error as? URLError else { return false }
        return u.code == .cannotFindHost || u.code == .dnsLookupFailed
    }

    /// When each route is tried: direct routes at once, best first (local network, tailnet, IPv6, a router-mapped port;
    /// within one kind the last good one, then manual ones), tunnels a little later so a reachable direct address wins
    /// without waiting on the internet; with no direct route, or when the tunnel was the last good route, tunnels start
    /// at once.
    static func schedule(_ routes: [Route], lastGood: String?) -> [(route: Route, delay: Duration)] {
        let rank = { (r: Route) in r.url == lastGood ? 0 : r.source == .manual ? 1 : 2 }
        let order = { (a: Route, b: Route) in (a.preference, rank(a)) < (b.preference, rank(b)) }
        let direct = routes.filter { $0.kind == .direct }.sorted(by: order)
        let tunnels = routes.filter { $0.kind == .tunnel }.sorted(by: order)
        var out: [(Route, Duration)] = []
        for (i, r) in direct.enumerated() { out.append((r, .milliseconds(100 * i))) }
        let lastWasTunnel = tunnels.contains { $0.url == lastGood }
        let tunnelStart = direct.isEmpty || lastWasTunnel ? 0 : 700
        for (i, r) in tunnels.enumerated() { out.append((r, .milliseconds(tunnelStart + 250 * i))) }
        return out
    }

    struct RaceFailure: Error, Sendable { var errors: [(url: String, error: Error)] }

    /// How long an opened route waits for a better one still being tried before it is taken (a LAN address answering
    /// 100 ms after the tunnel still wins).
    static let betterRouteGrace: Duration = .milliseconds(300)

    private enum Outcome: Sendable {
        case opened(Socket)
        case failed(url: String)
        case cancelled(url: String)
        case graceOver
    }

    /// Open the best route that answers. Routes start staggered (`schedule`); once one opens, a better one still being
    /// tried gets `grace` to open too (then the best opened wins). A tunnel whose name doesn't resolve yet is retried
    /// quickly (1 s, 2 s, 4 s) since new Quick Tunnel names take a few seconds to appear in DNS.
    static func race(_ routes: [Route], lastGood: String?, directTimeout: Duration = .seconds(3),
                     tunnelTimeout: Duration = .seconds(10), grace: Duration = betterRouteGrace,
                     dnsRetries: [Duration] = [.seconds(1), .seconds(2), .seconds(4)]) async throws -> Socket {
        let plan = schedule(routes, lastGood: lastGood)
        guard !plan.isEmpty else { throw RaceFailure(errors: []) }
        // Not a task group: an interface switch fails every route in the same instant, and a group torn down while
        // its children were completing crashed the app (see Concurrently).
        let group = Concurrently<Outcome>()
        let errors = Mutex<[(url: String, error: Error)]>([])
        for (route, delay) in plan {
            group.add {
                do {
                    if delay > .zero { try await Task.sleep(for: delay) }
                    var retries = route.kind == .tunnel ? dnsRetries[...] : []
                    while true {
                        do {
                            return .opened(try await open(route, timeout: route.kind == .direct ? directTimeout : tunnelTimeout))
                        } catch is CancellationError {
                            return .cancelled(url: route.url)
                        } catch {
                            if isDNSFailure(error), let wait = retries.popFirst() {
                                try await Task.sleep(for: wait)
                                continue
                            }
                            errors.withLock { $0.append((route.url, error)) }
                            return .failed(url: route.url)
                        }
                    }
                } catch {
                    return .cancelled(url: route.url)   // a sleep cut short
                }
            }
        }
        return try await withTaskCancellationHandler {
            // Routes still being tried, by url → preference (a finished route leaves; a socket names its route).
            var running = Dictionary(plan.map { ($0.route.url, $0.route.preference) }, uniquingKeysWith: min)
            var best: Socket?
            var graceArmed = false
            var done = false
            func betterStillRunning() -> Bool {
                guard let best else { return true }
                return running.values.contains { $0 < best.route.preference }
            }
            while let outcome = await group.next() {                    // nil: every route answered
                switch outcome {
                case .opened(let s):
                    running[s.route.url] = nil
                    if done { s.discard(); continue }                   // opened in the same instant as the winner
                    if let b = best, b.route.preference <= s.route.preference { s.discard() }
                    else {
                        best?.discard()
                        best = s
                    }
                case .failed(let url), .cancelled(let url):
                    running[url] = nil
                case .graceOver:
                    if !done, best != nil { done = true }
                }
                if !done, best != nil {
                    if !betterStillRunning() { done = true }
                    else if !graceArmed {
                        graceArmed = true
                        group.add {
                            do { try await Task.sleep(for: grace) } catch {}
                            return .graceOver
                        }
                    }
                }
                if done { group.cancelAll() }
            }
            if Task.isCancelled { best?.discard(); throw CancellationError() }
            if let best { return best }
            throw RaceFailure(errors: errors.withLock { $0 })
        } onCancel: {
            group.cancelAll()
        }
    }

    /// The cheap check before moving a live session to another route: `GET <base>/v2/hello` (ws → http, wss → https)
    /// must answer `{melon: true, serverId}` with this server's id, within `timeout`. Returns how long it took. Proves
    /// nothing about identity (the Noise handshake on the new route does); it only says the address answers now.
    static func probeHello(_ route: Route, serverId: String, timeout: Duration = .milliseconds(2500)) async throws -> Duration {
        guard var c = URLComponents(string: route.url), let scheme = c.scheme?.lowercased() else {
            throw MelonKitError.protocolError(L("Not a server address: {url}", ["url": route.url]))
        }
        c.scheme = scheme == "wss" || scheme == "https" ? "https" : "http"
        c.path = "/v2/hello"
        c.query = nil
        c.fragment = nil
        guard let url = c.url else { throw MelonKitError.protocolError(L("Not a server address: {url}", ["url": route.url])) }
        let config = URLSessionConfiguration.ephemeral
        let seconds = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
        config.timeoutIntervalForRequest = seconds
        config.timeoutIntervalForResource = seconds
        #if canImport(Darwin)
        config.waitsForConnectivity = false
        #endif
        config.httpShouldSetCookies = false
        config.urlCache = nil
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: seconds)
        req.setValue("application/json", forHTTPHeaderField: "accept")
        let clock = ContinuousClock()
        let t0 = clock.now
        let (data, response): (Data, URLResponse)
        if let send = MelonPlatform.httpSender {
            (data, response) = try await send(req)
        } else {
            (data, response) = try await session.data(for: req)
        }
        let took = clock.now - t0
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count < 64 * 1024, let j = try? JSON.parse(data),
              j["melon"]?.bool == true else {
            throw MelonKitError.offline(L("{host} is not a Melon Server.", ["host": route.host]))
        }
        guard j["serverId"]?.string == serverId else { throw MelonKitError.offline(L("{host} is a different Melon Server.", ["host": route.host])) }
        return took
    }
}
