import Foundation

/// `melon://pair?v=2&s=<serverId>&k=<edPub>&i=<invite id>&c=<secret>&u=<url>…&n=<name>` (docs/REMOTE-PROTOCOL.md §6), the
/// Swift twin of core/src/remote/pairlink.ts. The same link without `i`/`c` (or with them) also carries fresh addresses
/// for "Update server address": its identity must then match the pinned one.
public struct PairLink: Equatable, Sendable {
    public var serverId: String
    public var edPub: String
    public var name: String?
    public var urls: [String]
    public var invite: SecureInvite?

    public static func == (a: PairLink, b: PairLink) -> Bool {
        a.serverId == b.serverId && a.edPub == b.edPub && a.name == b.name && a.urls == b.urls
            && a.invite?.id == b.invite?.id && a.invite?.secret == b.invite?.secret
    }

    /// Is this text meant to be a pairing link (so a scanner can ignore other QR codes)?
    public static func looksLikeLink(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return t.hasPrefix("melon://pair")
    }

    public init(_ text: String) throws {
        let link = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: link), c.scheme?.lowercased() == "melon",
              c.host?.lowercased() == "pair" || c.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "pair" else {
            throw MelonKitError.protocolError(L("That isn't a Melon pairing link."))
        }
        let q = Self.query(c.percentEncodedQuery ?? "")
        func first(_ k: String) -> String? { q.first { $0.0 == k }?.1 }
        guard first("v") == "2" else {
            throw MelonKitError.protocolError(L("This link is from an older Melon. Create a new pairing code on the computer."))
        }
        let serverId = first("s") ?? "", edPub = first("k") ?? ""
        // The id is derived from the key: a link whose two halves disagree was tampered with.
        guard B64U.decode(edPub)?.count == 32, MelonSecure.serverId(of: edPub) == serverId else {
            throw MelonKitError.protocolError(L("The link's server identity is inconsistent."))
        }
        self.serverId = serverId
        self.edPub = edPub
        name = first("n").flatMap { $0.isEmpty ? nil : $0 }
        urls = q.filter { $0.0 == "u" }.map(\.1).filter { $0.hasPrefix("ws://") || $0.hasPrefix("wss://") }
        if let id = first("i"), !id.isEmpty, let cs = first("c"), !cs.isEmpty {
            guard let secret = B64U.decode(cs), secret.count == 16 else {
                throw MelonKitError.protocolError(L("The link's invitation is malformed."))
            }
            invite = SecureInvite(id: id, secret: secret)
        }
    }

    /// `application/x-www-form-urlencoded` pairs, as URLSearchParams reads them (`+` is a space).
    static func query(_ raw: String) -> [(String, String)] {
        raw.split(separator: "&", omittingEmptySubsequences: true).map { part in
            let kv = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            func dec(_ s: Substring) -> String {
                let plus = s.replacingOccurrences(of: "+", with: " ")
                return plus.removingPercentEncoding ?? plus
            }
            return (dec(kv[0]), kv.count > 1 ? dec(kv[1]) : "")
        }
    }

    /// The link's addresses as routes from the pairing source.
    var routes: [Route] { urls.map { Route(kind: Route.classify($0), url: $0, source: .pairing) } }
}

/// What "Update server address" accepts: a pairing link for the same server, or one bare `ws(s)://` / `http(s)://` URL.
enum AddressInput {
    static func routes(from text: String, serverId: String) throws -> [Route] {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if PairLink.looksLikeLink(t) {
            let link = try PairLink(t)
            guard link.serverId == serverId else {
                throw MelonKitError.protocolError(L("That link is for a different server."))
            }
            guard !link.urls.isEmpty else { throw MelonKitError.protocolError(L("That link has no address in it.")) }
            return link.urls.map { Route(kind: Route.classify($0), url: $0, source: .manual) }
        }
        guard var c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), c.host?.isEmpty == false else {
            throw MelonKitError.protocolError(L("Paste a Melon link or a wss:// address."))
        }
        switch scheme {
        case "ws", "wss": break
        case "https": c.scheme = "wss"
        case "http": c.scheme = "ws"
        default: throw MelonKitError.protocolError(L("Paste a Melon link or a wss:// address."))
        }
        if c.path == MelonSecure.wsPath || c.path == "/" { c.path = "" }
        c.query = nil
        c.fragment = nil
        guard let url = c.string else { throw MelonKitError.protocolError(L("That address isn't valid.")) }
        return [Route(kind: Route.classify(url), url: url, source: .manual)]
    }
}
