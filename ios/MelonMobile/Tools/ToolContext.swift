import MelonKit

/// What a tool view needs: the session, its Space, the tab, the owner's name.
struct ToolContext {
    let session: RemoteSession
    let spaceId: String
    let tab: SyncedTab
    let computer: String
}
