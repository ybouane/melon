import Foundation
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
        let task: URLSessionWebSocketTask
        let session: URLSession
        let route: Route

        init(task: URLSessionWebSocketTask, session: URLSession, route: Route) {
            self.task = task
            self.session = session
            self.route = route
        }

        func discard() {
            task.cancel(with: .goingAway, reason: nil)
            session.finishTasksAndInvalidate()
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
        guard let url = connectURL(route.url) else { throw MelonKitError.protocolError("Not a server address: \(route.url)") }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = Double(timeout.components.seconds) + 1
        config.httpShouldSetCookies = false
        config.waitsForConnectivity = false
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

    /// When each route is tried: direct routes at once (the last good one first), tunnels a little later so a reachable
    /// LAN address wins without waiting on the internet; with no direct route, tunnels start at once.
    static func schedule(_ routes: [Route], lastGood: String?) -> [(route: Route, delay: Duration)] {
        let rank = { (r: Route) in r.url == lastGood ? 0 : r.source == .manual ? 1 : 2 }
        let direct = routes.filter { $0.kind == .direct }.sorted { rank($0) < rank($1) }
        let tunnels = routes.filter { $0.kind == .tunnel }.sorted { rank($0) < rank($1) }
        var out: [(Route, Duration)] = []
        for (i, r) in direct.enumerated() { out.append((r, .milliseconds(100 * i))) }
        let lastWasTunnel = tunnels.contains { $0.url == lastGood }
        let tunnelStart = direct.isEmpty || lastWasTunnel ? 0 : 700
        for (i, r) in tunnels.enumerated() { out.append((r, .milliseconds(tunnelStart + 250 * i))) }
        return out
    }

    struct RaceFailure: Error, Sendable { var errors: [(url: String, error: Error)] }

    /// Open the first route that answers. Routes start staggered (`schedule`); a tunnel whose name doesn't resolve yet
    /// is retried quickly (1 s, 2 s, 4 s) since new Quick Tunnel names take a few seconds to appear in DNS.
    static func race(_ routes: [Route], lastGood: String?, directTimeout: Duration = .seconds(3),
                     tunnelTimeout: Duration = .seconds(10), dnsRetries: [Duration] = [.seconds(1), .seconds(2), .seconds(4)]) async throws -> Socket {
        let plan = schedule(routes, lastGood: lastGood)
        guard !plan.isEmpty else { throw RaceFailure(errors: []) }
        return try await withThrowingTaskGroup(of: Socket?.self) { group in
            let errors = Mutex<[(url: String, error: Error)]>([])
            for (route, delay) in plan {
                group.addTask {
                    if delay > .zero { try await Task.sleep(for: delay) }
                    var retries = route.kind == .tunnel ? dnsRetries[...] : []
                    while true {
                        do {
                            return try await open(route, timeout: route.kind == .direct ? directTimeout : tunnelTimeout)
                        } catch is CancellationError {
                            throw CancellationError()
                        } catch {
                            if isDNSFailure(error), let wait = retries.popFirst() {
                                try await Task.sleep(for: wait)
                                continue
                            }
                            errors.withLock { $0.append((route.url, error)) }
                            return nil
                        }
                    }
                }
            }
            var winner: Socket?
            while true {
                let next: Socket??
                do { next = try await group.next() } catch { continue } // a child cancelled after the winner
                guard let result = next else { break }                  // every route answered
                guard let s = result else { continue }
                if winner == nil {
                    winner = s
                    group.cancelAll()
                } else {
                    s.discard() // opened in the same instant as the winner
                }
            }
            if let winner { return winner }
            throw RaceFailure(errors: errors.withLock { $0 })
        }
    }
}
