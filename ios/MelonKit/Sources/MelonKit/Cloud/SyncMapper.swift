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
        // A Space with no folder has no shared tools: each computer's tool tabs there are its own (the Macs don't sync
        // them; one an older build wrote can't open on the phone either).
        let noFolder = Set(out.spaces.filter(\.hasNoFolder).map(\.id))
        for (key, data) in records {
            let (col, id) = split(key)
            guard col != "spaces", let sid = data["spaceId"]?.string, visible.contains(sid) else { continue }
            if col == "tooltabs", noFolder.contains(sid) { continue }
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
        // Its server, as its record names it (the one source of truth), else the share's (older data).
        let serverId = nonEmpty(d["environmentId"]) ?? share?.environmentId.flatMap { $0.isEmpty ? nil : $0 }
        // A legacy Space (no share doc and no server in its record: written by an older desktop) shows, but has no
        // environment to reach. One whose record names its server is reachable through account access, share or not.
        var kind: EnvironmentKind = share == nil && serverId == nil
            ? .none : d["environment"]?["kind"]?.string.flatMap(EnvironmentKind.init(rawValue:)) ?? .none
        var remote = onRemoteServer(id: id, d)
        if kind == .none, remote { kind = .ssh }        // it runs on a server, whatever else the record lost
        var out = SyncedSpace(id: id, name: d["name"]?.string ?? "Space", icon: nonEmpty(d["icon"]), accent: nonEmpty(d["accent"]),
                              accent2: nonEmpty(d["accent2"]), background: nonEmpty(d["background"]), order: d["order"]?.number ?? 0,
                              ownerDeviceId: nonEmpty(d["ownerDeviceId"]) ?? share?.ownerDeviceId, environment: kind,
                              availableOnAllDevices: accountAccess(d), serverId: serverId, onRemoteServer: remote,
                              hostLabel: SpacePlace.displayName(nonEmpty(d["ssh"])), serverName: SpacePlace.displayName(nonEmpty(d["serverName"])))
        out.folderPath = nonEmpty(d["folderPath"])
        out.ownProfile = d["ownProfile"]?.bool
        if out.icon?.hasPrefix("img:") == true { out.iconImage = nonEmpty(d["iconImage"]) }
        // A location someone chose (on any device) speaks for the Space over the older fields, which an older build may
        // have rewritten: the device whose server hosts it, or the SSH server.
        if let l = location(d) {
            out.location = l.kind
            out.folderPath = l.folderPath ?? out.folderPath
            switch l.kind {
            case .device:
                out.environment = .local
                remote = false
                out.ownerDeviceId = l.deviceId ?? l.setBy
                out.serverId = l.serverId ?? out.serverId
                out.serverName = SpacePlace.displayName(l.serverName) ?? out.serverName
                out.hostLabel = nil
            case .ssh:
                out.environment = .ssh
                remote = true
                out.ownerDeviceId = l.setBy
                out.serverId = l.serverId ?? out.serverId
                out.serverName = SpacePlace.displayName(l.serverName) ?? out.serverName
                out.hostLabel = SpacePlace.displayName(l.ssh) ?? out.hostLabel
            case .none:
                out.environment = .none
                remote = false
                out.ownerDeviceId = l.setBy
            }
            out.onRemoteServer = remote
        }
        // No folder: device-neutral. No owner computer and no server, whatever an older build wrote next to it (its own
        // Mac's server id, its device id as owner).
        if hasNoFolder(id: id, d) {
            out.hasNoFolder = true
            out.environment = .none
            out.onRemoteServer = false
            out.ownerDeviceId = nil
            out.serverId = nil
            out.serverName = nil
            out.hostLabel = nil
            out.folderPath = nil
        }
        return out
    }

    /// A Space record with no folder (docs/REMOTE-PROTOCOL.md §7.1), as the Macs decide it: its location says "none";
    /// without a location, its environment kind is "none" (or absent with no server) and nothing says it runs on a server
    /// (no SSH host, no folder path, no server Space id of its own).
    static func hasNoFolder(id: String, _ d: JSON) -> Bool {
        if let l = location(d) { return l.kind == .none }
        if nonEmpty(d["ssh"]) != nil || nonEmpty(d["folderPath"]) != nil { return false }
        if let sid = nonEmpty(d["serverSpaceId"]), sid != id { return false }
        switch d["environment"]?["kind"]?.string {
        case "none"?: return true
        case nil: return nonEmpty(d["environmentId"]) == nil
        default: return false
        }
    }

    /// A record's explicit `location` (v ≥ 1, a kind this build knows), else nil.
    struct Location: Equatable {
        var kind: SyncedSpace.LocationKind
        var serverId, serverSpaceId, serverName, deviceId, folderPath, ssh: String?
        var v: Int
        var setBy: String
    }
    static func location(_ d: JSON) -> Location? {
        let l = d["location"]
        guard let l, l.object != nil, let kind = l["kind"]?.string.flatMap(SyncedSpace.LocationKind.init(rawValue:)),
              let v = l["v"]?.number, v >= 1, let by = nonEmpty(l["setBy"]) else { return nil }
        return Location(kind: kind, serverId: nonEmpty(l["serverId"]).flatMap { $0.hasPrefix("ms2_") ? $0 : nil },
                        serverSpaceId: nonEmpty(l["serverSpaceId"]), serverName: nonEmpty(l["serverName"]), deviceId: nonEmpty(l["deviceId"]),
                        folderPath: nonEmpty(l["folderPath"]), ssh: nonEmpty(l["ssh"]), v: Int(v), setBy: by)
    }

    /// The Space runs on a remote server, not in a folder of its owner computer: an SSH Space, or one whose id on its
    /// server differs from the synced id (the owner writes `serverSpaceId` = its own id for a Space on its own server).
    static func onRemoteServer(id: String, _ d: JSON) -> Bool {
        if d["environment"]?["kind"]?.string == "ssh" || nonEmpty(d["ssh"]) != nil { return true }
        if let sid = nonEmpty(d["serverSpaceId"]), sid != id { return true }
        // Linked to a server, with nothing saying it's a folder of its computer (a record older builds damaged).
        if nonEmpty(d["environmentId"]) != nil, nonEmpty(d["serverSpaceId"]) == nil, d["environment"]?["kind"] == nil { return true }
        return false
    }

    /// A Space record's "Available on all my devices" (docs/ACCOUNT-ACCESS.md §1, §5): `access.account`, or when absent
    /// on for a Space on a remote server (SSH host) and off for a local-folder one.
    static func accountAccess(_ d: JSON) -> Bool {
        if let on = d["access"]?["account"]?.bool { return on }
        return d["environment"]?["kind"]?.string == "ssh"
    }

    static func folder(id: String, data d: JSON) -> SyncedFolder? {
        guard let sid = d["spaceId"]?.string else { return nil }
        return SyncedFolder(id: id, spaceId: sid, name: d["name"]?.string ?? "Folder", collapsed: d["collapsed"]?.bool ?? false,
                            parentId: nonEmpty(d["parentId"]), order: d["order"]?.number ?? 0)
    }

    /// An address another device may hand this one to open: web pages only (no `javascript:`, `file:`, app links).
    static func webURL(_ s: String?) -> String? {
        guard let s, let scheme = s.firstIndex(of: ":").map({ s[..<$0].lowercased() }) else { return nil }
        return scheme == "http" || scheme == "https" ? s : nil
    }

    static func webTab(id: String, data d: JSON) -> SyncedTab? {
        guard let sid = d["spaceId"]?.string, let raw = d["url"]?.string else { return nil }
        // The tab stays either way: dropping it would close it for every device.
        let url = webURL(raw) ?? "about:blank"
        var tab = SyncedTab(id: id, spaceId: sid, content: .web(url: url), title: d["title"]?.string ?? "",
                            customTitle: nonEmpty(d["customTitle"]), pinned: d["pinned"]?.bool ?? false,
                            listPinned: d["listPinned"]?.bool ?? false, folderId: nonEmpty(d["folderId"]),
                            splitId: nonEmpty(d["splitId"]), order: d["order"]?.number ?? 0, pinnedURL: webURL(d["pinnedURL"]?.string))
        tab.everywhere = d["everywhere"]?.bool
        return tab
    }

    static func toolTab(id: String, data d: JSON) -> SyncedTab? {
        guard let sid = d["spaceId"]?.string, let kind = toolKind(d["kind"]?.string) else { return nil }
        return SyncedTab(id: id, spaceId: sid,
                         content: .tool(kind: kind, sid: nonEmpty(d["sid"]), runId: nonEmpty(d["runId"]), path: nonEmpty(d["path"])),
                         title: d["title"]?.string ?? "", customTitle: nonEmpty(d["customTitle"]), pinned: false,
                         listPinned: d["listPinned"]?.bool ?? false, folderId: nonEmpty(d["folderId"]),
                         splitId: nonEmpty(d["splitId"]), order: d["order"]?.number ?? 0,
                         toolParams: toolParams(d["params"]))
    }

    /// A tool tab record's `params` (string values only).
    static func toolParams(_ j: JSON?) -> [String: String]? {
        guard let o = j?.object else { return nil }
        var out: [String: String] = [:]
        for (k, v) in o { if let s = v.string, !s.isEmpty { out[k] = s } }
        return out.isEmpty ? nil : out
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

    /// A grant as `GET /v1/shares` lists it. The sealed v2 grant is `sealed` (b64u); a nested `grant.sealed` or
    /// `sealedGrant` is accepted too. Fields of the retired v1 grants (pairing, paired, routes, TLS pins) are ignored.
    static func grant(_ j: JSON) -> SpaceGrant? {
        guard let id = j["id"]?.string ?? j["_id"]?.string ?? j["grantId"]?.string, let sid = j["spaceId"]?.string,
              let state = j["state"]?.string.flatMap(SpaceGrant.State.init(rawValue:)) else { return nil }
        let sealed = nonEmpty(j["sealed"]) ?? nonEmpty(j["grant"]?["sealed"]) ?? nonEmpty(j["sealedGrant"])
        return SpaceGrant(id: id, spaceId: sid, environmentId: nonEmpty(j["environmentId"]) ?? nonEmpty(j["serverId"]),
                          deviceId: j["deviceId"]?.string ?? "", state: state, sealed: sealed)
    }

    // MARK: Helpers

    static func split(_ key: String) -> (String, String) {
        guard let i = key.firstIndex(of: "/") else { return (key, "") }
        return (String(key[..<i]), String(key[key.index(after: i)...]))
    }

    static func nonEmpty(_ j: JSON?) -> String? {
        guard let s = j?.string, !s.isEmpty else { return nil }
        return s
    }
}

/// Hybrid logical clock stamps: `<15-digit ms>-<4 hex counter>-<deviceId>`, string-comparable.
struct HybridClock: Codable, Equatable, Sendable {
    var ms: Int64 = 0
    var counter = 0

    /// How far ahead of our own time another device's clock may move ours (Melon Cloud refuses writes beyond it too).
    static let maxAheadMs: Int64 = 24 * 60 * 60 * 1000

    mutating func tick(deviceId: String, now: Date = Date()) -> String {
        let t = Int64(now.timeIntervalSince1970 * 1000)
        // A clock left far ahead would make every write of ours be refused.
        if t > ms || ms > t + Self.maxAheadMs { ms = t; counter = 0 } else { counter += 1 }
        return Self.format(ms: ms, counter: counter, deviceId: deviceId)
    }

    /// Keep ahead of anything seen, so the next local write sorts after it.
    mutating func observe(_ hlc: String, now: Date = Date()) {
        let parts = hlc.split(separator: "-", maxSplits: 2)
        guard parts.count >= 2, let m = Int64(parts[0]), let c = Int(parts[1], radix: 16) else { return }
        guard m <= Int64(now.timeIntervalSince1970 * 1000) + Self.maxAheadMs else { return }
        if m > ms { ms = m; counter = c } else if m == ms { counter = max(counter, c) }
    }

    static func format(ms: Int64, counter: Int, deviceId: String) -> String {
        String(format: "%015lld-%04x-", ms, counter) + deviceId
    }
}
