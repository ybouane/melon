import Foundation

// The shapes Melon Mobile shows: a desktop Space and its tabs as they arrive through Melon Cloud sync
// (docs/MELON-MOBILE.md §4), plus the phone's own local Space. Ids are the desktop's, so they stay stable across devices.

/// A tool tab's kind — the host of its `melon://<kind>/` URL on the desktop.
public enum ToolKind: String, Codable, Sendable, CaseIterable {
    case terminal, agents, editor, files, git, notes, tasks, search, activity, preview, docs, logs

    public var title: String {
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

    public init(id: String, name: String, icon: String? = nil, accent: String? = nil, accent2: String? = nil,
                background: String? = nil, order: Double = 0, ownerDeviceId: String? = nil, environment: EnvironmentKind = .none) {
        self.id = id; self.name = name; self.icon = icon; self.accent = accent; self.accent2 = accent2
        self.background = background; self.order = order; self.ownerDeviceId = ownerDeviceId; self.environment = environment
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
    /// The Space's Pinned section.
    public var listPinned: Bool
    public var folderId: String?
    public var splitId: String?
    public var order: Double

    public var shownTitle: String {
        if let c = customTitle, !c.isEmpty { return c }
        if !title.isEmpty { return title }
        switch content {
        case .web(let url): return URL(string: url)?.host() ?? url
        case .tool(let kind, _, _, let path): return path.map { ($0 as NSString).lastPathComponent } ?? kind.title
        }
    }

    public var toolKind: ToolKind? { if case .tool(let k, _, _, _) = content { k } else { nil } }
    public var webURL: URL? { if case .web(let u) = content { URL(string: u) } else { nil } }

    public init(id: String, spaceId: String, content: Content, title: String, customTitle: String? = nil, pinned: Bool = false,
                listPinned: Bool = false, folderId: String? = nil, splitId: String? = nil, order: Double = 0) {
        self.id = id; self.spaceId = spaceId; self.content = content; self.title = title; self.customTitle = customTitle
        self.pinned = pinned; self.listPinned = listPinned; self.folderId = folderId; self.splitId = splitId; self.order = order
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
    public var environmentId: String?
    public var deviceId: String
    public var state: State
    /// A one-time pairing bound to this device's key (first access to that environment).
    public var pairing: GrantPairing?
    /// Set instead of `pairing` when this device's key is already paired with the environment: the owner only added the
    /// Space to the device's allow-list, so the stored environment session is reused.
    public var paired: GrantPaired?
    /// Routes to the environment (also inside `pairing`).
    public var routes: [Route]?
}

public struct GrantPaired: Hashable, Codable, Sendable {
    public var deviceId: String
    public var environmentId: String
    public var routes: [Route]?
}

public struct GrantPairing: Hashable, Codable, Sendable {
    public var url: String
    public var environmentId: String
    public var fingerprint: String
    public var tlsFingerprint: String?
    public var expiresAt: Double
    public var routes: [Route]
}

public struct Route: Hashable, Codable, Sendable {
    public enum Kind: String, Codable, Sendable { case lan, tailscale, relay }
    public var kind: Kind
    public var url: String
    public var tlsFingerprint: String?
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
