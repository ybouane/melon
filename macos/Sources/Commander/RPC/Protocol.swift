import Foundation

/// Swift mirror of the @commander/rpc-protocol contract (PLAN.md §2.3). Hand-written here; in
/// the full build these are generated from the TS schema (the plan's "Swift client codegen").
/// Only the subset the native chrome needs (Spaces, profiles, activity) is modeled.

struct FolderBinding: Codable, Hashable {
    var path: String
    var remote: String?
}

struct Space: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var icon: String?
    var accent: String?
    var folder: FolderBinding?
    var profileId: String
    var pinned: [String]
    var noteFolders: [String]
    var createdAt: Double
    var updatedAt: Double
}

/// Ambient per-Space status for the sidebar badges (§13.3).
enum AmbientStatus: String, Codable {
    case idle, running
    case needsYou = "needs-you"
    case doneUnseen = "done-unseen"
}
