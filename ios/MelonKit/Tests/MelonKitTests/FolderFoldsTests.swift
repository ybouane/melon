import Foundation
import Testing
@testable import MelonKit

private func folder(_ id: String, in space: String = "s1", collapsed: Bool = false) -> SyncedFolder {
    SyncedFolder(id: id, spaceId: space, name: id, collapsed: collapsed)
}

@Test func unseenFoldersFollowTheSyncedState() {
    let folds = FolderFolds()
    #expect(!folds.isCollapsed(folder("a")))
    #expect(folds.isCollapsed(folder("b", collapsed: true)))
    #expect(folds.choice(spaceId: "s1", folderId: "a") == nil)
}

@Test func aChoiceMadeHereWinsOverTheSyncedState() {
    var folds = FolderFolds()
    let open = folder("a"), shut = folder("b", collapsed: true)
    folds.toggle(open)
    folds.toggle(shut)
    #expect(folds.isCollapsed(open))
    #expect(!folds.isCollapsed(shut))
    // The desktop changing its own `collapsed` later doesn't undo what this device chose.
    #expect(!folds.isCollapsed(folder("b", collapsed: false)))
    #expect(folds.isCollapsed(folder("a", collapsed: false)))
    // Same folder id in another Space is another folder.
    #expect(!folds.isCollapsed(folder("a", in: "s2")))
    folds.toggle(open)
    #expect(!folds.isCollapsed(open))
}

@Test func choicesForGoneFoldersAndSpacesArePruned() {
    var folds = FolderFolds()
    folds.set(true, spaceId: "s1", folderId: "a")
    folds.set(true, spaceId: "s1", folderId: "b")
    folds.set(false, spaceId: "s2", folderId: "c")
    let changed1 = folds.prune(spaceId: "s1", keepingFolders: ["a", "b"])
    #expect(!changed1)
    let changed2 = folds.prune(spaceId: "s1", keepingFolders: ["a"])
    #expect(changed2)
    #expect(folds.choice(spaceId: "s1", folderId: "b") == nil)
    #expect(folds.choice(spaceId: "s1", folderId: "a") == true)
    let changed3 = folds.prune(spaceId: "s1", keepingFolders: [])
    #expect(changed3)
    #expect(folds.spaces["s1"] == nil)
    let changed4 = folds.prune(keepingSpaces: ["s2"])
    #expect(!changed4)
    let changed5 = folds.prune(keepingSpaces: [])
    #expect(changed5)
    #expect(folds.spaces.isEmpty)
}

@Test func storedChoicesAreCapped() {
    var folds = FolderFolds()
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    for i in 0..<(FolderFolds.maxFoldersPerSpace + 10) {
        folds.set(true, spaceId: "s1", folderId: "f\(i)", now: t0.addingTimeInterval(Double(i)))
    }
    #expect(folds.spaces["s1"]?.count == FolderFolds.maxFoldersPerSpace)
    #expect(folds.choice(spaceId: "s1", folderId: "f0") == nil)          // the oldest went first
    #expect(folds.choice(spaceId: "s1", folderId: "f\(FolderFolds.maxFoldersPerSpace + 9)") == true)

    var many = FolderFolds()
    for i in 0..<(FolderFolds.maxSpaces + 5) {
        many.set(true, spaceId: "s\(i)", folderId: "f", now: t0.addingTimeInterval(Double(i)))
    }
    #expect(many.spaces.count == FolderFolds.maxSpaces)
    #expect(many.spaces["s0"] == nil)
    #expect(many.spaces["s\(FolderFolds.maxSpaces + 4)"] != nil)
}

@MainActor @Test func theStoreSurvivesARelaunch() throws {
    let suite = "melon.tests.folderFolds.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }

    let store = FolderFoldStore(defaults: defaults)
    store.toggle(folder("a"))
    store.set(false, folder("b", collapsed: true))

    let again = FolderFoldStore(defaults: defaults)
    #expect(again.isCollapsed(folder("a")))
    #expect(!again.isCollapsed(folder("b", collapsed: true)))
    #expect(again.folds == store.folds)

    again.prune(spaceId: "s1", keepingFolders: ["b"])
    #expect(!FolderFoldStore(defaults: defaults).isCollapsed(folder("a")))
    again.prune(keepingSpaces: [])
    #expect(FolderFoldStore(defaults: defaults).folds.spaces.isEmpty)
}
