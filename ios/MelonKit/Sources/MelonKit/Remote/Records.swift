import Foundation

/// What the phone keeps about one Melon Server (Keychain `environments`): its pinned identity, how to reach it, the
/// newest lease accepted, and where its event stream was left (for `resumeFromSeq`). Decoding is lenient: an unknown
/// route kind, a missing field or a v1 record never drops the others, and a record without a pinned identity (paired by
/// an older Melon) is kept as "needs pairing again".
struct ServerRecord: Codable, Equatable, Sendable {
    /// `ms2_…`, derived from `edPub`. For a migrated v1 record without an identity, its old environment id.
    var serverId: String
    /// The pinned Ed25519 identity key (raw, b64u). Nil = needs pairing again.
    var edPub: String?
    var name: String?
    var routes: [Route]
    /// The newest lease accepted (its signature verified against `edPub`); its URLs are among `routes` (source lease).
    var lease: JSON?
    var leaseMark: LeaseMark?
    var lastGoodRoute: String?
    var lastSeq: Int?
    var epoch: String?
    var spaceIds: [String]
    /// The server presented a different identity key: the record is stopped until it is verified (paired) again.
    var keyChanged: Bool?
    /// The legacy environment id the server announces as an alias (`welcome.environmentId`).
    var environmentId: String?
    /// Synced Space id → its id on this server (from grants); absent entries map to themselves.
    var spaceMap: [String: String] = [:]
    /// Admitted through account access (docs/ACCOUNT-ACCESS.md §3): every handshake carries the account proof, so the
    /// server can refresh the row's epoch (a row of an older epoch isn't admitted by key alone).
    var accountAdmitted: Bool?
    /// How this phone came to know the server, which says what signing out does to it: a server paired by its code is
    /// trusted by this phone itself and stays; one reached through the account (account access or a share) is
    /// forgotten with the account. Nil in records written before it existed: see `knownThrough`.
    var origin: Origin?

    enum Origin: String, Codable, Sendable {
        /// Paired by scanning or pasting the server's pairing code.
        case paired
        /// Reached through a Space shared with the account (a grant).
        case share
        /// Reached through account access ("Available on all my devices").
        case account
    }

    /// `origin`, or for an older record what its addresses say: a pairing code's addresses mean it was paired here.
    var knownThrough: Origin {
        if let origin { return origin }
        if routes.contains(where: { $0.source == .pairing }) { return .paired }
        return accountAdmitted == true ? .account : .share
    }

    /// Mark how the server became known; pairing by code wins over the account's ways (it outlives signing out).
    mutating func knownThrough(_ o: Origin) {
        if o == .paired || knownThrough != .paired { origin = o }
    }

    init(serverId: String, edPub: String?, name: String?, routes: [Route] = [], lease: JSON? = nil, leaseMark: LeaseMark? = nil,
         lastGoodRoute: String? = nil, lastSeq: Int? = nil, epoch: String? = nil, spaceIds: [String] = [], keyChanged: Bool? = nil,
         environmentId: String? = nil) {
        self.serverId = serverId
        self.edPub = edPub
        self.name = name
        self.routes = routes
        self.lease = lease
        self.leaseMark = leaseMark
        self.lastGoodRoute = lastGoodRoute
        self.lastSeq = lastSeq
        self.epoch = epoch
        self.spaceIds = spaceIds
        self.keyChanged = keyChanged
        self.environmentId = environmentId
    }

    /// A pinned identity whose id derives from its key.
    var isPinned: Bool { edPub.flatMap(MelonSecure.serverId(of:)) == serverId }
    var needsPairing: Bool { !isPinned }

    /// Merge routes in, newest first, one per URL; a lease replaces the routes an older lease brought.
    mutating func merge(_ new: [Route], replacingSource source: Route.Source? = nil) {
        var kept = routes
        if let source { kept.removeAll { $0.source == source } }
        var seen = Set<String>()
        routes = (new + kept).filter { seen.insert($0.url).inserted }
    }

    // MARK: Lenient coding

    private enum K: String, CodingKey {
        case serverId, edPub, name, routes, lease, leaseMark, lastGoodRoute, lastSeq, epoch, spaceIds, keyChanged, environmentId, spaceMap
        case accountAdmitted, origin
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        let env = (try? c.decodeIfPresent(String.self, forKey: .environmentId)) ?? nil
        let sid = (try? c.decodeIfPresent(String.self, forKey: .serverId)) ?? nil
        guard let id = sid ?? env, !id.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .serverId, in: c, debugDescription: "no id")
        }
        serverId = id
        edPub = (try? c.decodeIfPresent(String.self, forKey: .edPub)) ?? nil
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? nil
        routes = ((try? c.decodeIfPresent([LossyRoute].self, forKey: .routes)) ?? nil)?.compactMap(\.route) ?? []
        lease = (try? c.decodeIfPresent(JSON.self, forKey: .lease)) ?? nil
        leaseMark = (try? c.decodeIfPresent(LeaseMark.self, forKey: .leaseMark)) ?? nil
        lastGoodRoute = (try? c.decodeIfPresent(String.self, forKey: .lastGoodRoute)) ?? nil
        lastSeq = (try? c.decodeIfPresent(Int.self, forKey: .lastSeq)) ?? nil
        epoch = (try? c.decodeIfPresent(String.self, forKey: .epoch)) ?? nil
        spaceIds = (try? c.decodeIfPresent([String].self, forKey: .spaceIds)) ?? []
        keyChanged = (try? c.decodeIfPresent(Bool.self, forKey: .keyChanged)) ?? nil
        spaceMap = (try? c.decodeIfPresent([String: String].self, forKey: .spaceMap)) ?? [:]
        accountAdmitted = (try? c.decodeIfPresent(Bool.self, forKey: .accountAdmitted)) ?? nil
        origin = ((try? c.decodeIfPresent(String.self, forKey: .origin)) ?? nil).flatMap(Origin.init(rawValue:))
        environmentId = sid != nil ? env : nil
        if !isPinned {
            // A v1 record (environment id + key fingerprint + TLS pin): its resume state belongs to the old protocol.
            lastSeq = nil
            epoch = nil
            lease = nil
            leaseMark = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: K.self)
        try c.encode(serverId, forKey: .serverId)
        try c.encodeIfPresent(edPub, forKey: .edPub)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encode(routes, forKey: .routes)
        try c.encodeIfPresent(lease, forKey: .lease)
        try c.encodeIfPresent(leaseMark, forKey: .leaseMark)
        try c.encodeIfPresent(lastGoodRoute, forKey: .lastGoodRoute)
        try c.encodeIfPresent(lastSeq, forKey: .lastSeq)
        try c.encodeIfPresent(epoch, forKey: .epoch)
        try c.encode(spaceIds, forKey: .spaceIds)
        try c.encodeIfPresent(keyChanged, forKey: .keyChanged)
        try c.encodeIfPresent(environmentId, forKey: .environmentId)
        if !spaceMap.isEmpty { try c.encode(spaceMap, forKey: .spaceMap) }
        try c.encodeIfPresent(accountAdmitted, forKey: .accountAdmitted)
        try c.encodeIfPresent(origin, forKey: .origin)
    }

    /// The `environments` item: never fails as a whole (a record it can't read is skipped, the rest are kept).
    static func decodeAll(_ data: Data?) -> [ServerRecord] {
        guard let data, let items = try? JSONDecoder().decode([LossyRecord].self, from: data) else { return [] }
        var seen = Set<String>()
        return items.compactMap(\.record).filter { seen.insert($0.serverId).inserted }
    }
}

/// A route that decodes to nil instead of failing (unknown kind; v1 kinds map to `direct`, the relay is gone).
private struct LossyRoute: Decodable {
    let route: Route?

    private enum K: String, CodingKey { case kind, url, source, via }

    init(from decoder: Decoder) throws {
        guard let c = try? decoder.container(keyedBy: K.self), let kind = try? c.decode(String.self, forKey: .kind),
              let url = try? c.decode(String.self, forKey: .url) else { route = nil; return }
        let source = ((try? c.decodeIfPresent(String.self, forKey: .source)) ?? nil).flatMap(Route.Source.init(rawValue:)) ?? .pairing
        let via = ((try? c.decodeIfPresent(String.self, forKey: .via)) ?? nil).flatMap(Route.Via.init(rawValue:))
        switch kind {
        case "direct", "tunnel":
            route = Route(kind: Route.Kind(rawValue: kind)!, url: url, source: source, via: via)
        case "lan", "tailscale":
            // v1: https://host:port served `/v1`; the same host may serve `/v2` — kept as a hint, never trusted.
            let ws = url.replacingOccurrences(of: "https://", with: "wss://").replacingOccurrences(of: "http://", with: "ws://")
            route = ws.hasPrefix("ws://") || ws.hasPrefix("wss://") ? Route(kind: .direct, url: ws, source: .pairing) : nil
        default:
            route = nil
        }
    }
}

private struct LossyRecord: Decodable {
    let record: ServerRecord?
    init(from decoder: Decoder) throws { record = try? ServerRecord(from: decoder) }
}
