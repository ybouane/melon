import Foundation

/// Swift mirror of the @melon/rpc-protocol contract (PLAN.md §2.3). Hand-written here; in
/// the full build these are generated from the TS schema (the plan's "Swift client codegen").
/// Only the subset the native chrome needs (Spaces, profiles, activity) is modeled.

struct FolderBinding: Codable, Hashable {
    /// Optional: older/edge spaces persisted `folder: {}` (no path). Keeping this optional means such a
    /// space still DECODES instead of throwing — a single malformed folder must never blank the list.
    var path: String?
    var remote: String?
    /// When set, a REMOTE space backed by this SSH host (a ~/.ssh/config alias or user@host).
    var ssh: String?
    /// The Melon environment (a Core on the host) serving this space, once one is bound.
    var environmentId: String?
}

/// A named web profile (cookies/cache/website-data/extensions) that spaces can SHARE (PLAN.md §1.2).
struct ProfileInfo: Codable, Identifiable, Hashable {
    var id: String
    var name: String
}

/// One entry in the project file tree (from `fs.tree`); used by the omnibar file picker.
struct FsEntry: Codable, Identifiable, Hashable {
    var path: String       // relative to the space root
    var name: String
    var kind: String       // "dir" | "file"
    var size: Double?
    var mtime: Double?
    var id: String { path }
    var isDir: Bool { kind == "dir" }
}

/// An SSH host from ~/.ssh/config (for the remote-space picker).
struct SshHost: Codable, Identifiable, Hashable {
    var host: String
    var hostName: String?
    var user: String?
    var port: Int?
    /// "config" (an alias in ~/.ssh/config) or "known-hosts" (a machine connected to before).
    var source: String?
    var id: String { host }
}

/// What OpenSSH resolves a host to (`ssh -G`).
struct SshResolved: Codable, Hashable {
    var hostName: String
    var user: String
    var port: Int
    var proxyJump: String?
    var identityFiles: [String]
}

/// A connection check; `kind` says what to offer when it failed.
struct SshCheckResult: Codable, Hashable {
    var ok: Bool
    var platform: String?
    var error: String?
    var kind: String?
    var createdKey: String?
    /// On "ssh-auth": the host takes a password or verification code.
    var passwordAllowed: Bool?
    /// Melon holds a password for this host until it quits.
    var signedIn: Bool?
}

struct SshHostKey: Codable, Hashable { var type: String; var fingerprint: String }
struct RemoteDirListing: Codable, Hashable { var path: String; var dirs: [String] }

struct Space: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var icon: String?
    var accent: String?
    /// The gradient's second color. nil derives a family from `accent`.
    var accent2: String?
    /// This Space's own background (`SpaceBackground.raw`, e.g. "flat dark noise=0.50 see=0.50"). nil uses the default in Settings.
    var background: String?
    var folder: FolderBinding?
    var profileId: String
    var pinned: [String]
    var noteFolders: [String]
    var createdAt: Double
    var updatedAt: Double
    /// Melon Cloud sync for this Space. docs/MELON-MOBILE.md §2. Every Space syncs while the account's sync is on;
    /// `enabled: false` is this Space's opt-out ("Don't sync this Space"). nil (never changed) syncs.
    var sync: SpaceSync?

    var isSynced: Bool { sync?.enabled != false }
}

/// A Space's sync configuration. `origin` "local" = this computer owns the Space and its environment; "remote" = a copy
/// of a Space owned by another device (`ownerDeviceId`).
struct SpaceSync: Codable, Hashable {
    var enabled: Bool
    var ownerDeviceId: String?
    var enabledAt: Double?
    var origin: String?
    var detachedAt: Double?

    var isOwnedHere: Bool { origin != "remote" }
    var dict: [String: Any] {
        var d: [String: Any] = ["enabled": enabled]
        if let ownerDeviceId { d["ownerDeviceId"] = ownerDeviceId }
        if let enabledAt { d["enabledAt"] = enabledAt }
        if let origin { d["origin"] = origin }
        if let detachedAt { d["detachedAt"] = detachedAt }
        return d
    }
}

/// Ambient per-Space status for the sidebar badges (§13.3).
enum AmbientStatus: String, Codable {
    case idle, running
    case needsYou = "needs-you"
    case doneUnseen = "done-unseen"
}

/// Decodes an element but turns a failure into `nil` instead of aborting the whole container. Used for
/// `[FailableDecodable<Space>]` so one corrupt space is silently skipped rather than blanking the list.
struct FailableDecodable<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}
