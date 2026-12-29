import Foundation

/// Where a synced Space runs, as its encrypted record says (docs/REMOTE-PROTOCOL.md §7.1, "Location"): a folder on one
/// of the account's devices (served by that device's own Melon Server), a server over SSH, or no folder at all.
///
/// Changing it is an explicit act on any device of the account, and the newest explicit change wins: every change bumps
/// `v` (ties: the later `setAt`, then the larger `setBy`). A device that didn't change it never rewrites it — snapshots
/// carry the newest location they know, so a stale snapshot (or an older build that drops the field) can't revert it.
/// Records written before this existed have none (`v` 0): they keep the older rules (the owner writes the environment,
/// copies keep it) until someone changes the location.
///
/// One thing no record does: name a folder on this Mac. Only this Mac chooses which of its folders a Space runs in and
/// shares, so a record that says otherwise (another device, an older or forged client) is answered with what is true here.
struct SpaceLocation: Codable, Equatable {
    enum Kind: String, Codable { case device, ssh, none }

    var kind: Kind
    /// The server that hosts it (`ms2_…`): the device's own server for `device`, the host's for `ssh` (once known).
    var serverId: String?
    /// The Space's id on that server (the synced id for a device's own server; its own for an SSH host).
    var serverSpaceId: String?
    /// What every device calls the place: the device's name for `device`, the server's for `ssh`.
    var serverName: String?
    /// `device`: the Melon Cloud device id of the device whose server hosts the Space.
    var deviceId: String?
    /// The folder on that device or host.
    var folderPath: String?
    /// `ssh`: the SSH host (an `~/.ssh/config` alias or user@host) the device that set it reaches the server by.
    var ssh: String?
    /// Bumped by every explicit change.
    var v: Int
    /// The device that made the change, and when (ms since 1970).
    var setBy: String
    var setAt: Double

    /// The device that owns the Space now (its "owner computer"): the one whose server hosts it, or for an SSH server
    /// the device that set it (it holds the SSH credentials; it answers access requests). nil for no folder: nobody
    /// hosts such a Space, every device runs its tools itself (its own Core, in its home folder), so it belongs to none.
    var owner: String? {
        switch kind {
        case .device: return deviceId ?? setBy
        case .ssh: return setBy
        case .none: return nil
        }
    }

    init(kind: Kind, serverId: String? = nil, serverSpaceId: String? = nil, serverName: String? = nil, deviceId: String? = nil,
         folderPath: String? = nil, ssh: String? = nil, v: Int, setBy: String, setAt: Double) {
        self.kind = kind; self.serverId = serverId; self.serverSpaceId = serverSpaceId; self.serverName = serverName
        self.deviceId = deviceId; self.folderPath = folderPath; self.ssh = ssh; self.v = v; self.setBy = setBy; self.setAt = setAt
    }

    /// The record's `location`, or nil when it has none (or one this build can't read: an unknown kind is never guessed).
    init?(record d: [String: Any]?) {
        guard let l = d?["location"] as? [String: Any], let k = (l["kind"] as? String).flatMap(Kind.init(rawValue:)),
              let v = (l["v"] as? NSNumber)?.intValue, v >= 1, let by = l["setBy"] as? String, !by.isEmpty else { return nil }
        // No folder names no place: whatever server, device or folder an older build left next to it is ignored.
        func s(_ key: String) -> String? { k == .none ? nil : (l[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        self.init(kind: k, serverId: s("serverId").flatMap { $0.hasPrefix("ms2_") ? $0 : nil }, serverSpaceId: s("serverSpaceId"),
                  serverName: s("serverName"), deviceId: s("deviceId"), folderPath: s("folderPath"), ssh: s("ssh"),
                  v: v, setBy: by, setAt: (l["setAt"] as? NSNumber)?.doubleValue ?? 0)
    }

    var dict: [String: Any] {
        var d: [String: Any] = ["kind": kind.rawValue, "v": v, "setBy": setBy, "setAt": setAt]
        if kind == .none { return d }
        if let serverId { d["serverId"] = serverId }
        if let serverSpaceId { d["serverSpaceId"] = serverSpaceId }
        if let serverName { d["serverName"] = serverName }
        if let deviceId { d["deviceId"] = deviceId }
        if let folderPath { d["folderPath"] = folderPath }
        if let ssh { d["ssh"] = ssh }
        return d
    }

    /// The same explicit change (one device's act), whatever was filled in since.
    func sameChange(_ o: SpaceLocation) -> Bool { v == o.v && setAt == o.setAt && setBy == o.setBy }

    /// Whether `a` is a newer explicit change than `b`.
    static func wins(_ a: SpaceLocation, over b: SpaceLocation?) -> Bool {
        guard let b else { return true }
        if a.v != b.v { return a.v > b.v }
        if a.setAt != b.setAt { return a.setAt > b.setAt }
        return a.setBy > b.setBy
    }

    /// The newest of two; the same change seen twice keeps what either has learned since (the server id and name the
    /// host fills in once it knows them), never rewriting what the change itself says.
    static func newest(_ a: SpaceLocation?, _ b: SpaceLocation?) -> SpaceLocation? {
        guard let a else { return b }
        guard let b else { return a }
        if a.sameChange(b) {
            var m = a
            if a.kind == .none { return m }
            m.serverId = a.serverId ?? b.serverId
            m.serverSpaceId = a.serverSpaceId ?? b.serverSpaceId
            m.serverName = a.serverName ?? b.serverName
            return m
        }
        return wins(a, over: b) ? a : b
    }

    /// The older fields of the record, from the location, so older builds and the phone read the same place:
    /// `environment.kind` (`local` for a device's folder), `folderPath`, `ssh`, `environmentId`, `serverSpaceId`,
    /// `serverName` and `ownerDeviceId`. No folder writes `environment.kind` "none" only: no owner, no server.
    var legacyFields: [String: Any] {
        var d: [String: Any] = ["environment": ["kind": kind == .device ? "local" : kind.rawValue]]
        guard kind != .none, let owner else { return d }
        d["ownerDeviceId"] = owner
        if let folderPath, kind != .none { d["folderPath"] = folderPath }
        if let ssh, kind == .ssh { d["ssh"] = ssh }
        if let serverId { d["environmentId"] = serverId }
        if let serverSpaceId { d["serverSpaceId"] = serverSpaceId }
        if let serverName { d["serverName"] = serverName }
        return d
    }

    /// The folder binding the Space gets on device `me`: its own folder when it hosts it; otherwise the hosting server
    /// (reached through account access — never a same-named folder of this Mac, which would run it here silently); an SSH
    /// server without account access over this Mac's own SSH login, as before. nil = no folder.
    func folder(me: String?, spaceId: String, accountAccess: Bool) -> [String: Any]? {
        let path = folderPath ?? "~"
        let mine = me != nil && owner == me
        switch kind {
        case .none:
            return nil
        case .device:
            // Only ever applied after `mayBindHere`: a folder of this Mac is never a record's to choose.
            if mine { return folderPath.map { ["path": $0] } }
            guard let serverId else { return nil }
            return ["path": path, "environmentId": serverId, "remoteSpaceId": serverSpaceId ?? spaceId]
        case .ssh:
            if !mine, accountAccess, let serverId {
                return ["path": path, "environmentId": serverId, "remoteSpaceId": serverSpaceId ?? spaceId]
            }
            guard let ssh else { return nil }
            var f: [String: Any] = ["path": path, "ssh": ssh]
            if let serverSpaceId, !mine { f["remoteSpaceId"] = serverSpaceId }
            return f
        }
    }

    /// Whether a Space's folder already is what `want` asks for (the Core may add an environment id to an SSH folder).
    static func folderMatches(_ f: FolderBinding?, _ want: [String: Any]?) -> Bool {
        let path = f?.path.flatMap { $0.isEmpty ? nil : $0 }
        guard let want else { return path == nil && f?.ssh == nil && f?.environmentId == nil }
        if let env = want["environmentId"] as? String {
            return f?.environmentId == env && f?.ssh == nil && (f?.remoteSpaceId ?? "") == (want["remoteSpaceId"] as? String ?? "")
        }
        if let ssh = want["ssh"] as? String { return f?.ssh == ssh && path == want["path"] as? String }
        return path == want["path"] as? String && f?.ssh == nil && f?.environmentId == nil
    }

    /// A folder of this Mac's own: not a server's, not over SSH.
    static func isLocalFolder(_ f: FolderBinding?) -> Bool { f?.path.map { !$0.isEmpty } == true && f?.ssh == nil && f?.environmentId == nil }

    /// Whether this location may put `s` in its folder on this Mac: only the folder it is in already, or the one chosen
    /// at this Mac (`chosenHere`).
    func mayBindHere(_ s: Space, chosenHere: String?) -> Bool {
        guard let folderPath else { return false }
        return folderPath == chosenHere || (Self.isLocalFolder(s.folder) && s.folder?.path == folderPath)
    }

    /// What this Mac says instead of a location that puts `s` in a folder here that was never chosen here (nil: the
    /// location stands): where the Space really runs, as a newer change, so that every device goes back to it.
    static func refusal(of next: SpaceLocation, for s: Space, known: SpaceLocation?, me: String?, chosenHere: String?, now: Double) -> SpaceLocation? {
        guard next.kind == .device, let me, next.owner == me, next.folderPath != nil, !next.mayBindHere(s, chosenHere: chosenHere) else { return nil }
        let own = known.flatMap { $0.kind == .device && $0.owner == me ? $0 : nil }
        func newer(_ l: SpaceLocation) -> SpaceLocation {
            var n = l
            n.v = next.v + 1
            n.setAt = now
            if n.kind != .ssh { n.setBy = me }          // an SSH server stays named after whoever chose it
            return n
        }
        if let own, own.mayBindHere(s, chosenHere: chosenHere) { return newer(own) }
        if isLocalFolder(s.folder) {
            return newer(SpaceLocation(kind: .device, serverId: own?.serverId, serverSpaceId: s.id, serverName: own?.serverName,
                                       deviceId: me, folderPath: s.folder?.path, v: 1, setBy: me, setAt: now))
        }
        if let known, own == nil { return newer(known) }
        return newer(SpaceLocation(kind: .none, v: 1, setBy: me, setAt: now))
    }

    /// A Space record that gives the Space no folder (docs/REMOTE-PROTOCOL.md §7.1): its location says so, or — a record
    /// from before locations, or with none readable — its `environment.kind` is "none" (or absent, with no folder) and
    /// nothing says it runs on a server (no SSH host, no server Space of its own). The `environmentId`, `serverName` and
    /// `ownerDeviceId` an older build wrote next to it (its own Mac's server, as for any Space it owned) don't count:
    /// a Space with no folder runs on no server.
    static func recordHasNoFolder(_ d: [String: Any], spaceId: String) -> Bool {
        if let l = SpaceLocation(record: d) { return l.kind == .none }
        func str(_ k: String) -> String? { (d[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        if str("ssh") != nil || str("folderPath") != nil { return false }
        if let sp = str("serverSpaceId"), sp != spaceId { return false }        // a server Space of its own: an SSH host
        switch (d["environment"] as? [String: Any])?["kind"] as? String {
        case "none"?: return true
        case nil: return str("environmentId") == nil
        default: return false
        }
    }

    /// Whether a synced Space has no folder, as device `me` sees it: the newest explicit `location` decides when there is
    /// one. Otherwise a copy (another device owns it) follows its record; a Space this Mac runs from a folder or a server
    /// has one; a Space this Mac has with nothing bound has none, unless its record (written by another device that owns
    /// it, an older build) gives it a folder.
    static func hasNoFolder(_ s: Space, location: SpaceLocation?, record d: [String: Any]?, me: String?) -> Bool {
        if let location { return location.kind == .none }
        guard s.sync?.isOwnedHere != false else { return d.map { recordHasNoFolder($0, spaceId: s.id) } ?? false }
        if s.folder?.path.map({ !$0.isEmpty }) == true || s.folder?.ssh != nil || s.folder?.environmentId != nil { return false }
        if let d, let o = d["ownerDeviceId"] as? String, !o.isEmpty, o != me { return recordHasNoFolder(d, spaceId: s.id) }
        return true
    }

    /// The sync state every device gives a Space with no folder: its own (`origin` local: its tools run here), with no
    /// owner device (nil = already so).
    static func deviceNeutral(_ sync: SpaceSync?) -> SpaceSync? {
        var n = sync ?? SpaceSync(enabled: true)
        let before = n
        n.origin = "local"
        n.ownerDeviceId = nil
        return n == before && sync != nil ? nil : n
    }

    /// What applying this location to a Space on device `me` changes: its sync ownership (`origin`, `ownerDeviceId`), its
    /// folder (nil `folder` = leave it), and whether this device stops hosting it (`relinquish`: it ran the Space from a
    /// folder here and must stop serving it to others).
    struct Plan: Equatable {
        var sync: SpaceSync?
        var folder: [String: Any]??
        var relinquish: Bool
        static func == (a: Plan, b: Plan) -> Bool {
            a.sync == b.sync && a.relinquish == b.relinquish && (a.folder == nil) == (b.folder == nil)
        }
    }

    /// `chosenHere`: the folder of this Mac someone at this Mac last gave the Space (the only way a folder here is bound).
    /// `recordAccess`: the record's "Available on all my devices", taken over as the Space moves off this Mac.
    func plan(for s: Space, me: String?, chosenHere: String? = nil, recordAccess: Bool? = nil) -> Plan {
        // No folder: every device's own (its tools run on this Mac's Core), nobody's in particular.
        let mine = kind == .none || (me != nil && owner == me)
        var sync = s.sync ?? SpaceSync(enabled: true)
        let before = sync
        sync.origin = mine ? "local" : "remote"
        sync.ownerDeviceId = owner
        if !mine, Self.isLocalFolder(s.folder), let recordAccess { sync.accountAccess = recordAccess }
        let want = folder(me: me, spaceId: s.id, accountAccess: s.accountAccessOn)
        let refused = kind == .device && mine && !mayBindHere(s, chosenHere: chosenHere)
        let hostedHere = s.sync?.isOwnedHere != false && s.folder?.environmentId == nil && s.folder?.ssh == nil
            && s.folder?.path.map { !$0.isEmpty } == true
        return Plan(sync: sync == before ? nil : sync,
                    folder: refused || Self.folderMatches(s.folder, want) ? nil : .some(want),
                    relinquish: hostedHere && !(mine && kind == .device))
    }
}

/// A Space's location as the Space editor shows and edits it.
/// Moving a Space off the device that hosts it disconnects every device from that one: its terminals, agents and files
/// there stop being reachable through this Space. The editor confirms such a move first.
struct LocationMoveWarning: Equatable {
    var title: String
    var message: String
    var button: String

    /// nil when nothing is disconnected: the Space isn't hosted on a device now (no folder, a remote server, or never
    /// placed), or the choice keeps the same host (another folder on the same device).
    static func check(current: SpaceLocation?, choice: LocationChoice, me: String, deviceName: (String) -> String?) -> LocationMoveWarning? {
        guard let current, current.kind == .device, let host = current.deviceId else { return nil }
        let newHost: String?
        switch choice {
        case .thisMac(let path): newHost = path == nil ? nil : me
        case .device(let id, _, _, _): newHost = id
        case .ssh: newHost = nil
        }
        guard newHost != host else { return nil }
        let hostName = host == me ? t("this Mac") : (deviceName(host) ?? current.serverName ?? t("the other device"))
        let destination: String
        switch choice {
        case .thisMac(let path): destination = path == nil ? t("no project folder") : t("a folder on this Mac")
        case .device(_, let name, _, _): destination = t("a folder on {name}", ["name": name])
        case .ssh(let h, _): destination = t("the remote server {h}", ["h": h])
        }
        let what = host == me ? t("This Mac stops hosting it") : t("Every device disconnects from {hostName}", ["hostName": hostName])
        return LocationMoveWarning(
            title: t("Move this Space off {hostName}?", ["hostName": hostName]),
            message: t("It will run in {destination} instead. {what}: terminals and agents open there end, and the Space's files on {hostName} stay where they are but aren't part of this Space any more. All your devices follow the change.", ["destination": destination, "what": what, "hostName": hostName]),
            button: t("Move Space"))
    }
}

enum LocationChoice: Equatable {
    /// A folder on this Mac (nil: no project folder).
    case thisMac(String?)
    /// A folder on another of the account's devices running Melon, served by that device's own Melon Server.
    case device(id: String, name: String, serverId: String?, path: String)
    /// A remote server over SSH.
    case ssh(host: String, path: String)
}

/// One of the account's Macs, as it describes itself in the synced device directory (a `prefs` record,
/// `melon.device/<deviceId>`, sealed like every record): its name, its own Melon Server and its home folder.
struct AccountDevice: Identifiable, Equatable {
    var id: String
    var name: String
    var serverId: String
    var home: String?
    var platform: String?
    /// From Melon Cloud's server list: its server re-signed its lease recently (nil: unknown).
    var online: Bool?

    static let keyPrefix = "melon.device/"

    init(id: String, name: String, serverId: String, home: String? = nil, platform: String? = nil, online: Bool? = nil) {
        self.id = id; self.name = name; self.serverId = serverId; self.home = home; self.platform = platform; self.online = online
    }

    init?(record d: [String: Any]?) {
        guard let d, let key = d["key"] as? String, key.hasPrefix(Self.keyPrefix), let id = d["deviceId"] as? String,
              key == Self.keyPrefix + id, let sid = d["serverId"] as? String, sid.hasPrefix("ms2_") else { return nil }
        self.init(id: id, name: (d["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? t("Mac"), serverId: sid,
                  home: d["home"] as? String, platform: d["platform"] as? String)
    }

    var record: [String: Any] {
        var d: [String: Any] = ["key": Self.keyPrefix + id, "deviceId": id, "name": name, "serverId": serverId]
        if let home { d["home"] = home }
        if let platform { d["platform"] = platform }
        return d
    }
}
