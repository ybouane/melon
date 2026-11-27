import Foundation
import MelonVault

/// A lease as Melon Cloud serves it, with the server's lease key when this phone holds the account keyring (a sealed
/// lease's addresses are in `box`, docs/SYNC-E2E.md §6).
struct CloudLease: Sendable {
    var lease: JSON
    var leaseKey: Data?
}

/// The newest lease a client has accepted for a server: leases older than this are refused (no rollback).
struct LeaseMark: Codable, Equatable, Sendable {
    var generation: Int
    var issuedAt: Double
}

/// Signed endpoint leases (docs/REMOTE-PROTOCOL.md §7), the Swift twin of core/src/remote/endpoint.ts `checkLease`.
/// A lease says where a server can be reached now. It is accepted only if it is signed by the PINNED key, names that
/// key's server, is unexpired, and is not older than the newest one seen, so a discovery provider (Melon Cloud, a cache, a
/// pasted link) can withhold an address but can't redirect the phone to an impostor or roll it back.
enum EndpointLease {
    enum Rejection: String, Error, Equatable, Sendable { case malformed, wrongServer = "wrong-server", badSignature = "bad-signature", expired, stale }

    struct Accepted: Equatable, Sendable {
        var mark: LeaseMark
        var expiresAt: Double
        var urls: [(kind: Route.Kind, url: String, via: Route.Via?)]

        static func == (a: Accepted, b: Accepted) -> Bool {
            a.mark == b.mark && a.expiresAt == b.expiresAt && a.urls.map(\.url) == b.urls.map(\.url)
                && a.urls.map(\.kind) == b.urls.map(\.kind) && a.urls.map(\.via) == b.urls.map(\.via)
        }

        /// The lease's addresses as routes.
        var routes: [Route] { urls.map { Route(kind: $0.kind, url: $0.url, source: .lease, via: $0.via) } }
    }

    static func message(_ bodyWithoutSig: JSON) -> String { "melon-endpoint/1\n" + MelonSecure.canonicalJSON(bodyWithoutSig) }

    /// The server's display name sealed in a lease's box (docs/SYNC-E2E.md §6), or nil: no box, the wrong key, or a server
    /// that doesn't seal its name. Melon Cloud can neither read nor forge it (AEAD bound to the server id and generation,
    /// and the server's signature covers the box), so this is the only place a phone takes a server's name from the cloud.
    static func sealedName(_ lease: JSON, leaseKey: Data?) -> String? {
        guard let leaseKey, let serverId = lease["serverId"]?.string, let gen = lease["generation"]?.number,
              gen.rounded() == gen, abs(gen) <= 9_007_199_254_740_991,
              let b = lease["box"], let box = SealedBox(json: b.vaultValue),
              let content = Vault.openLeaseUrls(key: leaseKey, serverId: serverId, generation: Int(gen), box: box),
              let raw = JSON(content)["name"]?.string else { return nil }
        let clean = String(raw.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f })
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? nil : String(clean.prefix(80))
    }

    /// Verifies `lease` against the pinned `edPub` and the newest accepted mark. `now` in Unix milliseconds.
    /// A sealed lease (`box` instead of `urls`, from Melon Cloud) is signed over its box; its addresses are what the box
    /// opens to with `leaseKey` (any `urls` next to it must be exactly those).
    static func check(_ lease: JSON, edPub: String, newest: LeaseMark?, now: Double = Date().timeIntervalSince1970 * 1000,
                      leaseKey: Data? = nil) -> Result<Accepted, Rejection> {
        guard case .object(var body) = lease, body["v"]?.number == 1, let serverId = body["serverId"]?.string,
              let gen = body["generation"]?.number, gen.rounded() == gen, abs(gen) <= 9_007_199_254_740_991,
              let issuedAt = body["issuedAt"]?.number, let expiresAt = body["expiresAt"]?.number,
              let sig = body["sig"]?.string else { return .failure(.malformed) }
        var opened: JSON?
        if let b = body["box"] {
            guard let box = SealedBox(json: b.vaultValue) else { return .failure(.malformed) }
            guard let leaseKey, let content = Vault.openLeaseUrls(key: leaseKey, serverId: serverId, generation: Int(gen), box: box)
            else { return .failure(.badSignature) }
            // The box holds `{urls, name}` (older servers: the bare address list; builds of 2026-11-21 `{urls, spaces}`).
            let c = JSON(content)
            let urls = c.array != nil ? c : (c["urls"] ?? .null)
            opened = urls
            if let given = body["urls"], given.vaultValue.canonical != urls.vaultValue.canonical { return .failure(.badSignature) }
            body["urls"] = nil
        }
        guard let urls = (opened ?? body["urls"])?.array else { return .failure(.malformed) }
        var parsed: [(kind: Route.Kind, url: String, via: Route.Via?)] = []
        for u in urls {
            guard let k = u["kind"]?.string, let kind = Route.Kind(rawValue: k), let url = u["url"]?.string,
                  url.hasPrefix("ws://") || url.hasPrefix("wss://") else { return .failure(.malformed) }
            // `via` (and any other field a newer server adds) is part of what was signed and stays in `body`; a `via`
            // this phone doesn't know just leaves the route unlabelled (a direct one then counts as the local network).
            let via = kind == .direct ? u["via"]?.string.flatMap(Route.Via.init(rawValue:)) : nil
            parsed.append((kind, url, via))
        }
        guard MelonSecure.serverId(of: edPub) == serverId else { return .failure(.wrongServer) }
        body["sig"] = nil
        guard Ed25519.verify(publicKey: edPub, message: message(.object(body)), signature: sig) else { return .failure(.badSignature) }
        if expiresAt <= now || issuedAt > now + 5 * 60_000 { return .failure(.expired) }
        let generation = Int(gen)
        if let newest, generation < newest.generation || (generation == newest.generation && issuedAt < newest.issuedAt) {
            return .failure(.stale)
        }
        return .success(Accepted(mark: LeaseMark(generation: generation, issuedAt: issuedAt), expiresAt: expiresAt, urls: parsed))
    }
}
