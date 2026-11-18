import Foundation
import Synchronization

/// Synced Space id ↔ that Space's id on the server (docs/REMOTE-PROTOCOL.md §8 `spaceMap`). They are equal for a Space
/// that lives on the desktop itself and differ for a Space on an SSH host. The app always speaks synced ids; everything
/// the phone sends is translated to server ids, and everything that comes back is translated to synced ids. A Space
/// without an entry maps to itself (older grants, QR pairing).
struct SpaceMap: Equatable, Sendable, Codable {
    private(set) var toServer: [String: String] = [:]

    init(_ toServer: [String: String] = [:]) { self.toServer = toServer.filter { !$0.key.isEmpty && !$0.value.isEmpty } }

    var isIdentity: Bool { toServer.allSatisfy { $0.key == $0.value } }

    /// Server id → synced id (the first synced id when several map to one server Space).
    var toSynced: [String: String] {
        var out: [String: String] = [:]
        for (k, v) in toServer.sorted(by: { $0.key < $1.key }) where out[v] == nil { out[v] = k }
        return out
    }

    mutating func merge(_ other: [String: String]) {
        for (k, v) in other where !k.isEmpty && !v.isEmpty { toServer[k] = v }
    }

    enum Direction { case toServer, toSynced }

    /// Rewrites every `spaceId` (string) and `spaceIds` (array) member at any depth. For `spaces.*` methods and events,
    /// a Space's own `id` (the params' top-level `id`, a result Space or a list of them) and `spaces.reorder`'s `order`
    /// are Space ids too.
    func translate(_ value: JSON, method: String? = nil, _ dir: Direction) -> JSON {
        if isIdentity { return value }
        let table = dir == .toServer ? toServer : toSynced
        let map = { (s: String) in table[s] ?? s }
        let spaceScoped = method?.hasPrefix("spaces.") == true
        func walk(_ v: JSON, top: Bool) -> JSON {
            switch v {
            case .object(var o):
                for (k, x) in o {
                    switch (k, x) {
                    case ("spaceId", .string(let s)): o[k] = .string(map(s))
                    case ("spaceIds", .array(let a)), ("order", .array(let a)) where k == "spaceIds" || (spaceScoped && top):
                        o[k] = .array(a.map { $0.string.map { .string(map($0)) } ?? $0 })
                    case ("id", .string(let s)) where spaceScoped && top: o[k] = .string(map(s))
                    default: o[k] = walk(x, top: false)
                    }
                }
                return .object(o)
            case .array(let a):
                // A list of Spaces (`spaces.list`): each element is a Space at the top.
                return .array(a.map { walk($0, top: top) })
            default:
                return v
            }
        }
        return walk(value, top: true)
    }
}

/// The live map a connection reads (updated when a new grant arrives).
final class SpaceMapBox: Sendable {
    private let m: Mutex<SpaceMap>
    init(_ map: SpaceMap = SpaceMap()) { m = Mutex(map) }
    var value: SpaceMap { m.withLock { $0 } }
    func set(_ map: SpaceMap) { m.withLock { $0 = map } }
}
