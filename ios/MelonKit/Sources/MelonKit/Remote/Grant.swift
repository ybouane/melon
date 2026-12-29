#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation

/// An access grant delivered through Melon Cloud (docs/REMOTE-PROTOCOL.md §8): the owner device authorized this device's
/// key ON THE SERVER, then sealed the server's identity and a signed lease to this device's encryption key. The cloud
/// only stores the box; nothing in it is trusted until the issuer's signature and the lease verify.
struct OpenedGrant: Equatable, Sendable {
    var serverId: String
    var edPub: String
    var name: String
    /// Server-side Space ids.
    var spaceIds: [String]
    /// Synced Space id → server Space id. An older grant without one maps each server id to itself.
    var spaceMap: [String: String]
    var scopes: [String]
    var lease: JSON
    var issuerClientId: String
    var issuerEdPub: String
    var issuedAt: Double
}

enum GrantError: Error, Equatable, Sendable, LocalizedError {
    case cannotOpen
    case malformed
    case wrongServer
    case unknownIssuer
    case badSignature
    case badLease(EndpointLease.Rejection)

    var errorDescription: String? {
        switch self {
        case .cannotOpen: L("This access grant wasn't sealed to this phone.")
        case .malformed: L("The access grant is malformed.")
        case .wrongServer: L("The access grant names an inconsistent server identity.")
        case .unknownIssuer: L("The access grant wasn't issued by one of your devices.")
        case .badSignature: L("The access grant's signature is invalid.")
        case .badLease(let r): L("The access grant's server address is invalid ({rawValue}).", ["rawValue": r.rawValue])
        }
    }
}

enum SealedGrant {
    static let info = "melon-grant/1"

    static func message(_ bodyWithoutSig: JSON) -> String { "\(info)\n" + MelonSecure.canonicalJSON(bodyWithoutSig) }

    /// Opens `sealed` (b64u `enc ‖ ct`) with this device's encryption key and verifies it: the server id derives from
    /// the key, the issuer is one of the account's devices (`accountKeys` = their Ed25519 `publicKey`s from
    /// `GET /v1/account`) and signed the body, and the lease verifies against the server key.
    static func open(_ sealed: String, encryption: Curve25519.KeyAgreement.PrivateKey, accountKeys: Set<String>,
                     now: Double = Date().timeIntervalSince1970 * 1000) throws -> OpenedGrant {
        guard let box = B64U.decode(sealed),
              let plain = try? MelonHPKE.open(recipient: encryption, info: MelonHPKE.grantInfo, sealed: box) else { throw GrantError.cannotOpen }
        guard case .object(var body)? = try? JSON.parse(plain), body["v"]?.number == 1,
              let serverId = body["serverId"]?.string, let edPub = body["edPub"]?.string, let sig = body["sig"]?.string,
              let issuer = body["issuer"], let issuerKey = issuer["edPub"]?.string, let lease = body["lease"] else {
            throw GrantError.malformed
        }
        guard MelonSecure.serverId(of: edPub) == serverId else { throw GrantError.wrongServer }
        guard accountKeys.contains(issuerKey) else { throw GrantError.unknownIssuer }
        body["sig"] = nil
        guard Ed25519.verify(publicKey: issuerKey, message: message(.object(body)), signature: sig) else { throw GrantError.badSignature }
        if case .failure(let r) = EndpointLease.check(lease, edPub: edPub, newest: nil, now: now) { throw GrantError.badLease(r) }
        let spaceIds = (body["spaceIds"]?.array ?? []).compactMap(\.string)
        var spaceMap: [String: String] = [:]
        if case .object(let m)? = body["spaceMap"] {
            for (k, v) in m { if let s = v.string, !k.isEmpty, !s.isEmpty { spaceMap[k] = s } }
        } else {
            for s in spaceIds { spaceMap[s] = s }
        }
        return OpenedGrant(serverId: serverId, edPub: edPub, name: body["name"]?.string ?? "",
                           spaceIds: spaceIds, spaceMap: spaceMap,
                           scopes: (body["scopes"]?.array ?? []).compactMap(\.string), lease: lease,
                           issuerClientId: issuer["clientId"]?.string ?? "", issuerEdPub: issuerKey,
                           issuedAt: body["issuedAt"]?.number ?? 0)
    }
}
