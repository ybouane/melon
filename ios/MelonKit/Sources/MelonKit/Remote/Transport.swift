import Foundation
import Security

/// Accepts exactly one server certificate: the leaf whose DER SHA-256 (lowercase hex) is the pin. Hostnames are
/// ignored (a Core's self-signed certificate names no LAN address, and a relay bridge connects to 127.0.0.1).
final class PinnedTrustDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, Sendable {
    let pin: String?

    init(pin: String?) { self.pin = pin?.lowercased() }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
        -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        evaluate(challenge)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async
        -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        evaluate(challenge)
    }

    private func evaluate(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
        guard let pin, !pin.isEmpty else { return (.cancelAuthenticationChallenge, nil) }   // never trust an unpinned route
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else {
            return (.cancelAuthenticationChallenge, nil)
        }
        let der = SecCertificateCopyData(leaf) as Data
        guard sha256hex(der) == pin else { return (.cancelAuthenticationChallenge, nil) }
        return (.useCredential, URLCredential(trust: trust))
    }
}

/// One reachable base URL of a Core (direct, or the loopback end of a relay bridge) with its TLS pin.
struct Endpoint: Sendable {
    let base: URL
    let pin: String?
    let route: Route
    let session: URLSession
    /// Keeps a relay bridge alive as long as the endpoint is used.
    let bridge: RelayBridge?

    init(base: URL, pin: String?, route: Route, bridge: RelayBridge? = nil) throws {
        let loop = Endpoint.isLoopback(base)
        if base.scheme == "http", !loop || bridge != nil {
            throw MelonKitError.noAccess("Refusing plain http to \(base.host() ?? "?"): only loopback may skip TLS.")
        }
        if base.scheme == "https", (pin ?? "").isEmpty {
            throw MelonKitError.noAccess("The route to \(base.host() ?? "?") has no pinned certificate.")
        }
        self.base = base
        self.pin = pin
        self.route = route
        self.bridge = bridge
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 15
        c.httpShouldSetCookies = false
        c.waitsForConnectivity = false
        c.urlCache = nil
        session = URLSession(configuration: c, delegate: PinnedTrustDelegate(pin: pin), delegateQueue: nil)
    }

    static func isLoopback(_ u: URL) -> Bool {
        ["127.0.0.1", "localhost", "::1", "[::1]"].contains(u.host(percentEncoded: false) ?? "")
    }

    func url(_ path: String) -> URL { base.appending(path: path) }

    func wsURL(_ path: String) -> URL {
        var c = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        c.scheme = c.scheme == "https" ? "wss" : "ws"
        c.path = path
        return c.url!
    }

    /// GET/POST JSON. Core answers `{ok, result | error}` for auth calls; `/v1/identity` is a bare document.
    func json(_ method: String, _ path: String, body: JSON? = nil, bearer: String? = nil, timeout: TimeInterval = 15) async throws -> (Int, JSON) {
        var req = URLRequest(url: url(path), timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.httpBody = body.data()
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        let data: Data, resp: URLResponse
        do { (data, resp) = try await session.data(for: req) } catch {
            throw MelonKitError.offline("Can't reach \(route.kind.rawValue) route: \(error.localizedDescription)")
        }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        return (status, data.isEmpty ? .null : ((try? JSON.parse(data)) ?? .null))
    }

    /// The `result` of an `{ok:true, result}` answer, or the Core's error.
    func call(_ path: String, body: JSON, bearer: String? = nil, timeout: TimeInterval = 15) async throws -> JSON {
        let (status, j) = try await json("POST", path, body: body, bearer: bearer, timeout: timeout)
        if j["ok"]?.bool == true { return j["result"] ?? .null }
        if let e = j["error"], let code = e["code"]?.string { throw MelonKitError.server(code: code, message: e["message"]?.string ?? code) }
        throw MelonKitError.server(code: status == 401 ? "unauthenticated" : "unavailable", message: "HTTP \(status)")
    }

    func invalidate() {
        session.invalidateAndCancel()
        bridge?.stop()
    }
}

/// What a Core announces at `/v1/identity`.
struct IdentityDoc: Sendable {
    var environmentId: String
    var publicKey: String
    var fingerprint: String
    var name: String
    var tlsFingerprint: String?
    var capabilities: [String]
    var protocolVersion: Int
    var protocolMin: Int
    var rotation: (previousPublicKey: String, signature: String)?

    init?(_ j: JSON) {
        guard let e = j["environmentId"]?.string, let pk = j["publicKey"]?.string, let fp = j["fingerprint"]?.string else { return nil }
        environmentId = e; publicKey = pk; fingerprint = fp
        name = j["name"]?.string ?? ""
        tlsFingerprint = j["tlsFingerprint"]?.string
        capabilities = (j["capabilities"]?.array ?? []).compactMap(\.string)
        protocolVersion = j["protocol"]?["version"]?.int ?? 1
        protocolMin = j["protocol"]?["min"]?.int ?? 1
        if let r = j["rotation"], let p = r["previousPublicKey"]?.string, let s = r["signature"]?.string { rotation = (p, s) }
    }

    static let clientProtocol = 1

    /// Verify against a pin (environment id + key fingerprint, following a signed rotation). Returns the fingerprint to store.
    func check(environmentId want: String, fingerprint pinned: String) throws -> String {
        guard environmentId == want else { throw MelonKitError.identityMismatch }
        guard let actual = Proofs.fingerprint(publicKey: publicKey), actual == fingerprint else { throw MelonKitError.identityMismatch }
        if actual != pinned.lowercased() {
            guard let r = rotation, Proofs.fingerprint(publicKey: r.previousPublicKey) == pinned.lowercased(),
                  Proofs.verify(publicKey: r.previousPublicKey, message: Proofs.rotation(environmentId: environmentId, newPublicKey: publicKey),
                                signature: r.signature) else { throw MelonKitError.identityMismatch }
        }
        guard Self.clientProtocol >= protocolMin, protocolVersion >= 1 else {
            throw MelonKitError.protocolError("This computer runs an incompatible Melon (protocol \(protocolVersion)). Update Melon.")
        }
        return actual
    }
}

extension Endpoint {
    func identity(timeout: TimeInterval) async throws -> IdentityDoc {
        let (status, j) = try await json("GET", "/v1/identity", timeout: timeout)
        guard status == 200, let doc = IdentityDoc(j) else { throw MelonKitError.offline("Not a Melon computer (HTTP \(status)).") }
        if let pin, let t = doc.tlsFingerprint, t.lowercased() != pin { throw MelonKitError.identityMismatch }
        return doc
    }
}
