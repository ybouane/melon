import Foundation

// The shapes Melon Mobile shows: a desktop Space and its tabs as they arrive through Melon Cloud sync
// (docs/MELON-MOBILE.md §4), plus the phone's own local Space. Ids are the desktop's, so they stay stable across devices.

/// A tool tab's kind — the host of its `melon://<kind>/` URL on the desktop.
public enum ToolKind: String, Codable, Sendable, CaseIterable {
    case terminal, agents, editor, files, git, notes, tasks, search, activity, preview, docs, logs

    /// The name saved in a tab's record, which every device shows in its own language: always English.
    public var recordTitle: String {
        switch self {
        case .terminal: "Terminal"
        case .agents: "Agent"
        case .editor: "Editor"
        case .files: "Files"
        case .git: "Git"
        case .notes: "Notes"
        case .tasks: "Tasks"
        case .search: "Search"
        case .activity: "Activity"
        case .preview: "Preview"
        case .docs: "Docs"
        case .logs: "Logs"
        }
    }

    public var title: String {
        switch self {
        case .terminal: L("Terminal")
        case .agents: L("Agent")
        case .editor: L("Editor")
        case .files: L("Files")
        case .git: L("Git")
        case .notes: L("Notes")
        case .tasks: L("Tasks")
        case .search: L("Search")
        case .activity: L("Activity")
        case .preview: L("Preview")
        case .docs: L("Docs")
        case .logs: L("Logs")
        }
    }

    /// SF Symbol for the drawer row and the split view picker.
    public var symbol: String {
        switch self {
        case .terminal: "apple.terminal"
        case .agents: "sparkles"
        case .editor: "chevron.left.forwardslash.chevron.right"
        case .files: "folder"
        case .git: "arrow.triangle.branch"
        case .notes: "note.text"
        case .tasks: "checklist"
        case .search: "magnifyingglass"
        case .activity: "waveform.path.ecg"
        case .preview: "eye"
        case .docs: "book"
        case .logs: "text.alignleft"
        }
    }

    /// Mini-apps that have a native mobile view; the rest show "Open on your computer".
    public var hasMobileView: Bool {
        switch self {
        case .terminal, .agents, .editor, .files, .git, .notes: true
        default: false
        }
    }
}

/// Where a synced Space's tools execute, as far as the phone needs to know (never host credentials).
public enum EnvironmentKind: String, Codable, Sendable { case local, ssh, none }

public struct SyncedSpace: Identifiable, Hashable, Codable, Sendable {
    public var id: String
    public var name: String
    public var icon: String?
    /// An uploaded icon's picture (`icon` is then "img:<id>"): a small PNG, base64, from the Space's encrypted record.
    public var iconImage: String?
    /// Hex `#rrggbb`.
    public var accent: String?
    public var accent2: String?
    /// The desktop's `SpaceBackground.raw` ("flat dark noise=0.50 see=0.50", "gradient", "aurora", …).
    public var background: String?
    public var order: Double
    /// The Melon Cloud device id of the computer that owns the Space (and its environment).
    public var ownerDeviceId: String?
    public var environment: EnvironmentKind
    /// Its owner stopped syncing it and kept the copies: this is now an independent copy (no further updates).
    public var detached: Bool?
    public var isDetached: Bool { detached == true }
    /// "Available on all my devices" (docs/ACCOUNT-ACCESS.md): any device signed in to the account opens it directly.
    public var availableOnAllDevices: Bool {
        get { accountAccess ?? false }
        set { accountAccess = newValue }
    }
    /// Optional in storage so a Space encoded by an older build still decodes.
    var accountAccess: Bool?
    /// "Own profile": its own cookies and logins, apart from the shared one.
    public var ownProfile: Bool?
    /// The Melon Server (`ms2_…`) the Space runs on, from its encrypted record (or its share).
    public var serverId: String?
    /// The Space runs on a remote server (an SSH host / Melon Server environment), not in a folder of its owner computer.
    public var onRemoteServer: Bool {
        get { remote ?? false }
        set { remote = newValue }
    }
    var remote: Bool?
    /// The SSH host the owner reaches the server by, as a display name (never an IP address, no user or port).
    public var hostLabel: String?
    /// The name of the server the Space runs on, from its record (written with its server id).
    public var serverName: String?
    /// Where the Space runs when someone chose it explicitly (docs/REMOTE-PROTOCOL.md §7.1 "location"): a folder on one
    /// of the account's devices, an SSH server, or no folder. nil for records from before (the older fields decide).
    public var location: LocationKind?
    /// The folder on its host (a device's folder or the server's path), when the record says.
    public var folderPath: String?
    /// The Space has no folder (docs/REMOTE-PROTOCOL.md §7.1): its location says so, or an older record's environment
    /// kind is "none" with nothing naming a server. Such a Space belongs to no device: each computer runs its tools
    /// itself, in its own home folder, so the phone (no Core of its own) has none to open.
    public var hasNoFolder: Bool {
        get { noFolder ?? false }
        set { noFolder = newValue }
    }
    var noFolder: Bool?

    /// The kinds of place a Space can run in, as the phone names them.
    public enum LocationKind: String, Codable, Sendable { case device, ssh, none }

    /// The Space has a server the phone can open its terminals, agents and files on: a remote server, a folder on another
    /// device (its own Melon Server), or a folder of its owner computer. A Space with no folder has none.
    public var hasServer: Bool {
        if isDetached || hasNoFolder { return false }
        switch location {
        case .none?: return false
        case .device?: return serverId != nil
        case .ssh?: return true
        case nil: return environment != .none || onRemoteServer
        }
    }

    public init(id: String, name: String, icon: String? = nil, accent: String? = nil, accent2: String? = nil,
                background: String? = nil, order: Double = 0, ownerDeviceId: String? = nil, environment: EnvironmentKind = .none,
                availableOnAllDevices: Bool = false, serverId: String? = nil, onRemoteServer: Bool = false, hostLabel: String? = nil,
                serverName: String? = nil) {
        self.id = id; self.name = name; self.icon = icon; self.accent = accent; self.accent2 = accent2
        self.background = background; self.order = order; self.ownerDeviceId = ownerDeviceId; self.environment = environment
        self.accountAccess = availableOnAllDevices
        self.serverId = serverId; self.remote = onRemoteServer; self.hostLabel = hostLabel; self.serverName = serverName
    }
}

/// Where a synced Space's tools run, as the drawer, its menu and the tools name it.
public enum SpacePlace: Equatable, Sendable {
    /// A folder of its owner computer (named when the account's device list knows it).
    case computer(String?)
    /// A remote server (named when the phone knows the server's name).
    case server(String?)
    /// No folder: no device or server runs it; each computer opens its tools itself.
    case noFolder

    /// The Space's place: a remote server's name comes from the pinned server / Melon Cloud registration, else the SSH
    /// host it's reached by; a local Space runs on its owner computer.
    public static func of(_ space: SyncedSpace, ownerName: String?, serverName: String?) -> SpacePlace {
        // A Space with no folder belongs to no device: never "On <Mac>".
        if space.hasNoFolder { return .noFolder }
        // A Space on a server is named after the server (its registered name, else the SSH host), never its owner computer.
        if space.onRemoteServer {
            return .server(displayName(space.serverName) ?? displayName(serverName) ?? displayName(space.hostLabel))
        }
        // A folder on one of the account's devices: named after that device (its record names it too).
        return .computer(displayName(ownerName) ?? (space.location == .device ? displayName(space.serverName) : nil))
    }

    /// "On Yassine's MacBook", "On devbox", "On a remote server".
    public var title: String {
        switch self {
        case .computer(let n): L("On {n}", ["n": n ?? L("your computer")])
        case .server(let n): n.map { L("On {value}", ["value": $0]) } ?? L("On a remote server")
        case .noFolder: L("No project folder")
        }
    }

    /// The name used in sentences: "Connecting to devbox…", "Runs on the server".
    public var subject: String {
        switch self {
        case .computer(let n): n ?? L("your computer")
        case .server(let n): n ?? L("the server")
        case .noFolder: L("your computers")
        }
    }

    public var isServer: Bool { if case .server = self { true } else { false } }

    /// A name fit to show: trimmed, non-empty, and never an IP address (a host label also loses its `user@` and `:port`).
    public static func displayName(_ raw: String?) -> String? {
        guard var s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        if let at = s.lastIndex(of: "@") { s = String(s[s.index(after: at)...]) }
        if s.hasPrefix("["), let end = s.firstIndex(of: "]") { s = String(s[s.index(after: s.startIndex)..<end]) }   // [v6]:port
        else if s.filter({ $0 == ":" }).count == 1, let colon = s.firstIndex(of: ":"), s[s.index(after: colon)...].allSatisfy(\.isNumber) {
            s = String(s[..<colon])                                                                               // host:port
        }
        guard !s.isEmpty, !isIPAddress(s) else { return nil }
        return s
    }

    static func isIPAddress(_ s: String) -> Bool {
        let parts = s.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4, parts.allSatisfy({ !$0.isEmpty && $0.count <= 3 && $0.allSatisfy(\.isNumber) }) { return true }
        // IPv6: hex groups and colons only (at least two colons), optionally with a zone.
        let core = s.split(separator: "%", maxSplits: 1).first.map(String.init) ?? s
        return core.filter { $0 == ":" }.count >= 2 && core.allSatisfy { $0 == ":" || $0 == "." || $0.isHexDigit }
    }
}

public struct SyncedFolder: Identifiable, Hashable, Codable, Sendable {
    public var id: String
    public var spaceId: String
    public var name: String
    public var collapsed: Bool
    public var parentId: String?
    public var order: Double

    public init(id: String, spaceId: String, name: String, collapsed: Bool = false, parentId: String? = nil, order: Double = 0) {
        self.id = id; self.spaceId = spaceId; self.name = name; self.collapsed = collapsed; self.parentId = parentId; self.order = order
    }
}

/// One tab of a synced Space: a web page or a tool. Tabs that share a `splitId` form one split group (one drawer row).
public struct SyncedTab: Identifiable, Hashable, Codable, Sendable {
    public enum Content: Hashable, Codable, Sendable {
        case web(url: String)
        /// `sid` = terminal session, `runId` = agent run, `path` = editor file.
        case tool(kind: ToolKind, sid: String?, runId: String?, path: String?)
    }

    public var id: String
    public var spaceId: String
    public var content: Content
    public var title: String
    public var customTitle: String?
    /// Favorites grid on the desktop.
    public var pinned: Bool
    /// A Favorite shown in every Space (EverywhereFavorites). Optional so tabs cached before it existed still load.
    public var everywhere: Bool?
    public var isEverywhere: Bool { everywhere == true && pinned }
    /// Shown here from another Space: it isn't reordered among this Space's rows.
    public var foreign: Bool?
    /// The Space's Pinned section.
    public var listPinned: Bool
    public var folderId: String?
    public var splitId: String?
    public var order: Double
    /// A desktop pinned tab's own page (Arc's pinned URL), when it has browsed away from it or not. nil for Today tabs.
    public var pinnedURL: String?
    /// A tool tab's place on the desktop (its address's other parameters: `note`, `dir`, `sel`, `line`, `view`,
    /// `commit`…), so the phone opens it there. Optional so tabs cached before it existed still load.
    public var toolParams: [String: String]?

    /// Whether this pinned tab is on another page than its pinned URL.
    public var isAwayFromPinned: Bool {
        guard let home = pinnedURL, case .web(let url) = content else { return false }
        func norm(_ s: String) -> String {
            guard var c = URLComponents(string: s), c.host != nil else { return s }
            c.fragment = nil
            if c.scheme == "http" { c.scheme = "https" }
            if let h = c.host?.lowercased() { c.host = h.hasPrefix("www.") ? String(h.dropFirst(4)) : h }
            if c.path.hasSuffix("/") { c.path.removeLast() }
            if c.query?.isEmpty == true { c.query = nil }
            return c.string ?? s
        }
        return norm(url) != norm(home)
    }

    public var shownTitle: String {
        if let c = customTitle, !c.isEmpty { return c }
        // A mini app that hadn't named itself yet was saved under its address: it goes by its own name, as on the Mac.
        if !title.isEmpty, !(toolKind != nil && title.lowercased().hasPrefix("melon://")), title != toolKind?.recordTitle { return title }
        switch content {
        case .web(let url): return URL(string: url)?.host() ?? url
        case .tool(let kind, _, _, let path):
            if let path { return (path as NSString).lastPathComponent }
            if kind == .files, let dir = toolParam("dir"), dir != "." { return (dir as NSString).lastPathComponent }
            return kind.title
        }
    }

    public var toolKind: ToolKind? { if case .tool(let k, _, _, _) = content { k } else { nil } }
    public var webURL: URL? { if case .web(let u) = content { URL(string: u) } else { nil } }

    public init(id: String, spaceId: String, content: Content, title: String, customTitle: String? = nil, pinned: Bool = false,
                listPinned: Bool = false, folderId: String? = nil, splitId: String? = nil, order: Double = 0,
                pinnedURL: String? = nil, toolParams: [String: String]? = nil) {
        self.id = id; self.spaceId = spaceId; self.content = content; self.title = title; self.customTitle = customTitle
        self.pinned = pinned; self.listPinned = listPinned; self.folderId = folderId; self.splitId = splitId; self.order = order
        self.pinnedURL = pinnedURL; self.toolParams = toolParams
    }

    /// One of the tool tab's place parameters (nil when absent or empty).
    public func toolParam(_ name: String) -> String? {
        guard let v = toolParams?[name], !v.isEmpty else { return nil }
        return v
    }
}

/// A desktop split layout: a recursive grid of tab ids. The phone never edits it; it only lists its leaves.
public indirect enum PaneTree: Hashable, Codable, Sendable {
    case leaf(tabId: String)
    case split(vertical: Bool, children: [PaneTree], fractions: [Double])

    /// Leaf tab ids, reading order (left→right, top→bottom), nesting preserved in order.
    public var leaves: [String] {
        switch self {
        case .leaf(let id): [id]
        case .split(_, let children, _): children.flatMap(\.leaves)
        }
    }
}

public struct SplitLayout: Identifiable, Hashable, Codable, Sendable {
    public var id: String
    public var spaceId: String
    public var tree: PaneTree

    public init(id: String, spaceId: String, tree: PaneTree) { self.id = id; self.spaceId = spaceId; self.tree = tree }
}

/// Melon Cloud's view of a Space's sharing (docs/MELON-MOBILE.md §3).
public struct SpaceShare: Hashable, Codable, Sendable {
    public enum State: String, Codable, Sendable { case active, detached, removed }
    public var spaceId: String
    public var ownerDeviceId: String
    public var environmentId: String?
    public var state: State
    public var epoch: Int
}

public struct SpaceGrant: Identifiable, Hashable, Codable, Sendable {
    public enum State: String, Codable, Sendable { case pending, active, revoked }
    public var id: String
    public var spaceId: String
    /// The server id (`ms2_…`) the Space runs on.
    public var environmentId: String?
    public var deviceId: String
    public var state: State
    /// Protocol v2: the grant, HPKE-sealed by the owner device to this device's encryption key (b64u `enc ‖ ct`). It
    /// carries the server's identity and a signed lease; the server already admits this device's key.
    public var sealed: String?
}

/// One way to reach a Melon Server: a `ws(s)://` base URL (the client appends `/v2/connect`). The transport is never
/// trusted: every connection authenticates the server against its pinned key.
public struct Route: Hashable, Codable, Sendable {
    /// `direct` = LAN / Tailscale / any address the phone dials itself; `tunnel` = a Cloudflare Quick Tunnel.
    public enum Kind: String, Codable, Sendable { case direct, tunnel }
    /// Where the address came from: the pairing link, a signed endpoint lease, "Update server address", or found on the
    /// local network by Bonjour (never stored: it is looked for again each time).
    public enum Source: String, Codable, Sendable { case pairing, lease, manual, bonjour }
    /// How a direct address reaches the server (a lease's `via`): the local network, a Tailscale tailnet, a global IPv6
    /// address, or a port the server mapped on its router (a public IPv4). Absent on tunnels and on older servers' entries.
    public enum Via: String, Codable, Sendable { case lan, tailnet, ipv6, mapped }
    public var kind: Kind
    public var url: String
    public var source: Source
    public var via: Via?

    public init(kind: Kind, url: String, source: Source, via: Via? = nil) {
        self.kind = kind
        self.url = url
        self.source = source
        self.via = kind == .direct ? via : nil
    }

    /// `wss://x.trycloudflare.com` (or any `wss`) is a tunnel; a `ws://` address is dialled directly.
    public static func classify(_ url: String) -> Kind {
        guard let u = URLComponents(string: url) else { return .direct }
        if u.host?.lowercased().hasSuffix(".trycloudflare.com") == true { return .tunnel }
        return u.scheme?.lowercased() == "wss" ? .tunnel : .direct
    }

    /// How a direct route reaches the server; a direct entry without `via` (an older server, a pairing link) counts as
    /// the local network. Nil for a tunnel.
    public var effectiveVia: Via? { kind == .tunnel ? nil : via ?? .lan }

    /// Lower is better: the phone prefers the shortest path and moves to it when it becomes reachable. The same order
    /// as the Mac's (core/src/remote/link.ts).
    public var preference: Int {
        switch effectiveVia {
        case .lan: 10
        case .tailnet: 12
        case .ipv6: 14
        case .mapped: 16
        case nil: 20
        }
    }

    /// The address's host (no brackets around IPv6) and port, for showing.
    public var host: String {
        guard let u = URLComponents(string: url), let h = u.host else { return url }
        let bare = h.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return u.port.map { bare.contains(":") ? "[\(bare)]:\($0)" : "\(bare):\($0)" } ?? bare
    }

    private enum K: String, CodingKey { case kind, url, source, via }

    /// Lenient about `via` and `source`: a value a newer Melon adds never makes the route unreadable.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        let kind = try c.decode(Kind.self, forKey: .kind)
        let url = try c.decode(String.self, forKey: .url)
        let source = ((try? c.decodeIfPresent(String.self, forKey: .source)) ?? nil).flatMap(Source.init(rawValue:)) ?? .pairing
        let via = ((try? c.decodeIfPresent(String.self, forKey: .via)) ?? nil).flatMap(Via.init(rawValue:))
        self.init(kind: kind, url: url, source: source, via: via)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: K.self)
        try c.encode(kind, forKey: .kind)
        try c.encode(url, forKey: .url)
        try c.encode(source, forKey: .source)
        try c.encodeIfPresent(via, forKey: .via)
    }
}

/// Is this URL the desktop's own machine (a dev server)? Such a tab must never load the phone's loopback.
public enum HostLocalURL {
    public static func isHostLocal(_ url: URL) -> Bool {
        guard let host = url.host(percentEncoded: false)?.lowercased() else { return false }
        let h = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if h == "localhost" || h.hasSuffix(".localhost") || h == "0.0.0.0" || h == "::1" || h == "::" { return true }
        if h.hasPrefix("127.") { return h.split(separator: ".").count == 4 }
        if h.hasSuffix(".local") { return false } // mDNS names reach other machines on purpose
        return false
    }
}
