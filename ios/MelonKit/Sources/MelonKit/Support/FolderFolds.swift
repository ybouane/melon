import Foundation
import Observation

/// Which sidebar folders of the synced Spaces this device shows folded or unfolded in the drawer. Local to the device:
/// never synced, and never written back to the folder's record (the desktop keeps its own `collapsed`).
///
/// A folder the person never folded or unfolded here follows its synced `collapsed` (what the desktop shows). Once it's
/// toggled here, this device's choice wins until the folder or its Space goes away. Entries are pruned for folders and
/// Spaces that no longer exist, and capped (`maxSpaces`, `maxFoldersPerSpace`; least recently changed go first) so the
/// stored map can't grow without bound.
public struct FolderFolds: Codable, Equatable, Sendable {
    public struct Choice: Codable, Equatable, Sendable {
        public var collapsed: Bool
        public var at: Date
    }

    public static let maxSpaces = 64
    public static let maxFoldersPerSpace = 256

    /// By Space id, then folder id.
    public private(set) var spaces: [String: [String: Choice]] = [:]

    public init() {}

    /// Whether the folder shows folded on this device.
    public func isCollapsed(_ folder: SyncedFolder) -> Bool {
        choice(spaceId: folder.spaceId, folderId: folder.id) ?? folder.collapsed
    }

    /// This device's own choice for a folder (nil: it follows the synced state).
    public func choice(spaceId: String, folderId: String) -> Bool? { spaces[spaceId]?[folderId]?.collapsed }

    public mutating func set(_ collapsed: Bool, spaceId: String, folderId: String, now: Date = .now) {
        spaces[spaceId, default: [:]][folderId] = Choice(collapsed: collapsed, at: now)
        cap()
    }

    public mutating func toggle(_ folder: SyncedFolder, now: Date = .now) {
        set(!isCollapsed(folder), spaceId: folder.spaceId, folderId: folder.id, now: now)
    }

    /// Forgets the choices for a Space's folders that are gone. Returns whether anything changed.
    @discardableResult
    public mutating func prune(spaceId: String, keepingFolders ids: Set<String>) -> Bool {
        guard let folders = spaces[spaceId] else { return false }
        let kept = folders.filter { ids.contains($0.key) }
        guard kept.count != folders.count else { return false }
        spaces[spaceId] = kept.isEmpty ? nil : kept
        return true
    }

    /// Forgets every Space not in `ids`. Returns whether anything changed.
    @discardableResult
    public mutating func prune(keepingSpaces ids: Set<String>) -> Bool {
        let kept = spaces.filter { ids.contains($0.key) }
        guard kept.count != spaces.count else { return false }
        spaces = kept
        return true
    }

    private mutating func cap() {
        for (sid, folders) in spaces where folders.count > Self.maxFoldersPerSpace {
            let newest = folders.sorted { $0.value.at > $1.value.at }.prefix(Self.maxFoldersPerSpace)
            spaces[sid] = Dictionary(uniqueKeysWithValues: newest.map { ($0.key, $0.value) })
        }
        if spaces.count > Self.maxSpaces {
            let latest = { (folders: [String: Choice]) in folders.values.map(\.at).max() ?? .distantPast }
            let newest = spaces.sorted { latest($0.value) > latest($1.value) }.prefix(Self.maxSpaces)
            spaces = Dictionary(uniqueKeysWithValues: newest.map { ($0.key, $0.value) })
        }
    }
}

/// `FolderFolds` kept in the app's defaults on this device (survives relaunch; not synced, not backed by Melon Cloud).
@Observable @MainActor
public final class FolderFoldStore {
    public private(set) var folds: FolderFolds

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let key: String

    public init(defaults: UserDefaults = .standard, key: String = "melon.folderFolds.v1") {
        self.defaults = defaults
        self.key = key
        folds = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(FolderFolds.self, from: $0) } ?? FolderFolds()
    }

    public func isCollapsed(_ folder: SyncedFolder) -> Bool { folds.isCollapsed(folder) }

    public func toggle(_ folder: SyncedFolder) {
        folds.toggle(folder)
        save()
    }

    public func set(_ collapsed: Bool, _ folder: SyncedFolder) {
        folds.set(collapsed, spaceId: folder.spaceId, folderId: folder.id)
        save()
    }

    /// Forgets folders that are no longer in the Space. Call only with a Space's complete, current folder list.
    public func prune(spaceId: String, keepingFolders ids: Set<String>) {
        if folds.prune(spaceId: spaceId, keepingFolders: ids) { save() }
    }

    /// Forgets Spaces that are gone. Call only with the complete, current list of synced Spaces.
    public func prune(keepingSpaces ids: Set<String>) {
        if folds.prune(keepingSpaces: ids) { save() }
    }

    private func save() {
        if let data = try? JSONEncoder().encode(folds) { defaults.set(data, forKey: key) }
    }
}
