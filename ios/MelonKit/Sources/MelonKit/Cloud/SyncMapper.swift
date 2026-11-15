import Foundation

/// Turns Melon Cloud sync records (docs/MELON-MOBILE.md §4) and share docs into the models the drawer shows.
enum SyncMapper {
    /// The collections the phone keeps; everything else (history, passwords, prefs, extensions) is ignored.
    static let collections: Set<String> = ["spaces", "folders", "tabs", "tooltabs", "splits"]

    struct Snapshot: Equatable {
        var spaces: [SyncedSpace] = []
        var tabs: [SyncedTab] = []
        var folders: [SyncedFolder] = []
        var splits: [String: SplitLayout] = [:]
    }

    /// `records` maps "collection/id" to live record data (tombstones already removed).
    static func build(records: [String: JSON], shares: [String: SpaceShare]) -> Snapshot {
        var out = Snapshot()
        var visible = Set<String>()
        for (key, data) in records where key.hasPrefix("spaces/") {
            let id = String(key.dropFirst("spaces/".count))
            let share = shares[id]
            if let share, share.state == .removed { continue }        // removed everywhere: never shown
            // Detached ("keep existing copies"): stays here as an independent copy that no longer updates.
            if var s = space(id: id, data: data, share: share) {
                if share?.state == .detached { s.detached = true }
                out.spaces.append(s); visible.insert(id)
            }
        }
        for (key, data) in records {
            let (col, id) = split(key)
            guard col != "spaces", let sid = data["spaceId"]?.string, visible.contains(sid) else { continue }
            switch col {
            case "folders": if let f = folder(id: id, data: data) { out.folders.append(f) }
            case "tabs": if let t = webTab(id: id, data: data) { out.tabs.append(t) }
            case "tooltabs": if let t = toolTab(id: id, data: data) { out.tabs.append(t) }
            case "splits": if let l = splitLayout(id: id, data: data) { out.splits[id] = l }
            default: break
            }
        }
        out.spaces.sort { ($0.order, $0.id) < ($1.order, $1.id) }
        out.tabs.sort { ($0.order, $0.id) < ($1.order, $1.id) }
        out.folders.sort { ($0.order, $0.id) < ($1.order, $1.id) }
        return out
    }

    static func space(id: String, data d: JSON, share: SpaceShare?) -> SyncedSpace? {
        guard d.object != nil else { return nil }
        // A legacy Space (no share doc: written by an older desktop) shows, but has no environment to reach.
        let kind: EnvironmentKind = share == nil ? .none : d["environment"]?["kind"]?.string.flatMap(EnvironmentKind.init(rawValue:)) ?? .none
        return SyncedSpace(id: id, name: d["name"]?.string ?? "Space", icon: nonEmpty(d["icon"]), accent: nonEmpty(d["accent"]),
                           accent2: nonEmpty(d["accent2"]), background: nonEmpty(d["background"]), order: d["order"]?.number ?? 0,
                           ownerDeviceId: nonEmpty(d["ownerDeviceId"]) ?? share?.ownerDeviceId, environment: kind)
    }

    static func folder(id: String, data d: JSON) -> SyncedFolder? {
        guard let sid = d["spaceId"]?.string else { return nil }
        return SyncedFolder(id: id, spaceId: sid, name: d["name"]?.string ?? "Folder", collapsed: d["collapsed"]?.bool ?? false,
                            parentId: nonEmpty(d["parentId"]), order: d["order"]?.number ?? 0)
    }

    static func webTab(id: String, data d: JSON) -> SyncedTab? {
        guard let sid = d["spaceId"]?.string, let url = d["url"]?.string else { return nil }
        return SyncedTab(id: id, spaceId: sid, content: .web(url: url), title: d["title"]?.string ?? "",
                         customTitle: nonEmpty(d["customTitle"]), pinned: d["pinned"]?.bool ?? false,
                         listPinned: d["listPinned"]?.bool ?? false, folderId: nonEmpty(d["folderId"]),
                         splitId: nonEmpty(d["splitId"]), order: d["order"]?.number ?? 0)
    }

    static func toolTab(id: String, data d: JSON) -> SyncedTab? {
        guard let sid = d["spaceId"]?.string, let kind = toolKind(d["kind"]?.string) else { return nil }
        return SyncedTab(id: id, spaceId: sid,
                         content: .tool(kind: kind, sid: nonEmpty(d["sid"]), runId: nonEmpty(d["runId"]), path: nonEmpty(d["path"])),
                         title: d["title"]?.string ?? "", customTitle: nonEmpty(d["customTitle"]), pinned: false,
                         listPinned: d["listPinned"]?.bool ?? false, folderId: nonEmpty(d["folderId"]),
                         splitId: nonEmpty(d["splitId"]), order: d["order"]?.number ?? 0)
    }

    /// The desktop's tool host names (`melon://<kind>`), with the few aliases it has used.
    static func toolKind(_ s: String?) -> ToolKind? {
        guard let s = s?.lowercased() else { return nil }
        if let k = ToolKind(rawValue: s) { return k }
        switch s {
        case "agent", "claude", "codex": return .agents
        case "term", "shell": return .terminal
        case "file", "explorer": return .files
        case "note": return .notes
        case "task", "todo": return .tasks
        default: return nil
        }
    }

    static func splitLayout(id: String, data d: JSON) -> SplitLayout? {
        guard let sid = d["spaceId"]?.string else { return nil }
        if let t = d["tree"], let tree = paneTree(t) { return SplitLayout(id: id, spaceId: sid, tree: tree) }
        return nil
    }

    /// `PaneNode.Saved`: `{tab}` for a leaf, `{vertical, children, fractions}` for a split.
    static func paneTree(_ j: JSON) -> PaneTree? {
        if let tab = j["tab"]?.string { return .leaf(tabId: tab) }
        let kids = (j["children"]?.array ?? []).compactMap(paneTree)
        guard !kids.isEmpty else { return nil }
        if kids.count == 1 { return kids[0] }
        var fr = (j["fractions"]?.array ?? []).compactMap(\.number)
        if fr.count != kids.count { fr = Array(repeating: 1 / Double(kids.count), count: kids.count) }
        return .split(vertical: j["vertical"]?.bool ?? false, children: kids, fractions: fr)
    }

    // MARK: Shares

    static func share(_ j: JSON) -> SpaceShare? {
        guard let sid = j["spaceId"]?.string ?? spaceIdFromShareId(j["_id"]?.string), let st = j["state"]?.string,
              let state = SpaceShare.State(rawValue: st) else { return nil }
        return SpaceShare(spaceId: sid, ownerDeviceId: j["ownerDeviceId"]?.string ?? "", environmentId: nonEmpty(j["environmentId"]),
                          state: state, epoch: j["epoch"]?.int ?? 0)
    }

    /// Share ids are "<accountId>:<spaceId>".
    private static func spaceIdFromShareId(_ s: String?) -> String? {
        guard let s, let i = s.firstIndex(of: ":") else { return nil }
        return String(s[s.index(after: i)...])
    }

    static func grant(_ j: JSON) -> SpaceGrant? {
        guard let id = j["id"]?.string ?? j["_id"]?.string ?? j["grantId"]?.string, let sid = j["spaceId"]?.string,
              let state = j["state"]?.string.flatMap(SpaceGrant.State.init(rawValue:)) else { return nil }
        let pairing = j["pairing"].flatMap { p -> GrantPairing? in
            guard let url = p["url"]?.string, let env = p["environmentId"]?.string, let fp = p["fingerprint"]?.string else { return nil }
            return GrantPairing(url: url, environmentId: env, fingerprint: fp, tlsFingerprint: nonEmpty(p["tlsFingerprint"]),
                                expiresAt: p["expiresAt"]?.number ?? 0, routes: routes(p["routes"]))
        }
        let paired = j["paired"].flatMap { p -> GrantPaired? in
            guard let dev = p["deviceId"]?.string, let env = p["environmentId"]?.string ?? j["environmentId"]?.string else { return nil }
            let r = routes(p["routes"])
            return GrantPaired(deviceId: dev, environmentId: env, routes: r.isEmpty ? nil : r)
        }
        let r = routes(j["routes"])
        return SpaceGrant(id: id, spaceId: sid, environmentId: nonEmpty(j["environmentId"]) ?? pairing?.environmentId ?? paired?.environmentId,
                          deviceId: j["deviceId"]?.string ?? "", state: state, pairing: pairing, paired: paired,
                          routes: r.isEmpty ? nil : r)
    }

    static func routes(_ j: JSON?) -> [Route] {
        (j?.array ?? []).compactMap { r in
            guard let k = r["kind"]?.string.flatMap(Route.Kind.init(rawValue:)), let url = r["url"]?.string else { return nil }
            return Route(kind: k, url: url, tlsFingerprint: nonEmpty(r["tlsFingerprint"]))
        }
    }

    // MARK: Helpers

    static func split(_ key: String) -> (String, String) {
        guard let i = key.firstIndex(of: "/") else { return (key, "") }
        return (String(key[..<i]), String(key[key.index(after: i)...]))
    }

    private static func nonEmpty(_ j: JSON?) -> String? {
        guard let s = j?.string, !s.isEmpty else { return nil }
        return s
    }
}

/// Hybrid logical clock stamps: `<15-digit ms>-<4 hex counter>-<deviceId>`, string-comparable.
struct HybridClock: Codable, Equatable, Sendable {
    var ms: Int64 = 0
    var counter = 0

    mutating func tick(deviceId: String, now: Date = Date()) -> String {
        let t = Int64(now.timeIntervalSince1970 * 1000)
        if t > ms { ms = t; counter = 0 } else { counter += 1 }
        return Self.format(ms: ms, counter: counter, deviceId: deviceId)
    }

    /// Keep ahead of anything seen, so the next local write sorts after it.
    mutating func observe(_ hlc: String) {
        let parts = hlc.split(separator: "-", maxSplits: 2)
        guard parts.count >= 2, let m = Int64(parts[0]), let c = Int(parts[1], radix: 16) else { return }
        if m > ms { ms = m; counter = c } else if m == ms { counter = max(counter, c) }
    }

    static func format(ms: Int64, counter: Int, deviceId: String) -> String {
        String(format: "%015lld-%04x-", ms, counter) + deviceId
    }
}
