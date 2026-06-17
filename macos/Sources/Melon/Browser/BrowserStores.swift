import Foundation
import SwiftUI

/// A saved bookmark or a visited history entry.
struct LinkEntry: Identifiable, Codable, Equatable {
    var id: String { url }
    var url: String
    var title: String
    var faviconURL: String?
    var date: Double   // epoch seconds (last visit / created)
}

/// Melon's app-data dir (PLAN.md §1.1) — bookmarks/history live here, not in any repo.
enum AppPaths {
    static var support: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Melon", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }
}

/// Persisted bookmarks (PLAN.md §6C). JSON on disk; survives relaunch.
@MainActor
final class BookmarksStore: ObservableObject {
    @Published private(set) var items: [LinkEntry] = []
    private let file = AppPaths.support.appendingPathComponent("bookmarks.json")

    init() { load() }

    func contains(_ url: String) -> Bool { items.contains { $0.url == url } }

    func toggle(url: String, title: String, favicon: String?, now: Double) {
        if let i = items.firstIndex(where: { $0.url == url }) { items.remove(at: i) }
        else { items.insert(LinkEntry(url: url, title: title, faviconURL: favicon, date: now), at: 0) }
        save()
    }

    func remove(_ entry: LinkEntry) { items.removeAll { $0.id == entry.id }; save() }

    private func load() {
        guard let data = try? Data(contentsOf: file),
              let list = try? JSONDecoder().decode([LinkEntry].self, from: data) else { return }
        items = list
    }
    private func save() { try? JSONEncoder().encode(items).write(to: file) }
}

/// A persisted open tab for session restore.
// `folderId`/`spaceId` are optional → older session files (without them) still decode (missing
// optional keys decode to nil).
struct SavedTab: Codable { var url: String; var pinned: Bool; var folderId: String?; var spaceId: String?; var toolKind: String? }
/// A persisted tab folder (Arc-style sidebar grouping).
struct SavedFolder: Codable { var id: String; var name: String; var spaceId: String?; var collapsed: Bool }

/// Session restore (PLAN.md §6C "session restore"): remembers the open tabs + folders so relaunching
/// reopens exactly where you left off, like a real browser.
@MainActor
final class SessionStore: ObservableObject {
    private let file = AppPaths.support.appendingPathComponent("session.json")
    private let foldersFile = AppPaths.support.appendingPathComponent("folders.json")

    func save(_ tabs: [SavedTab]) {
        try? JSONEncoder().encode(tabs).write(to: file)
    }
    func load() -> [SavedTab] {
        guard let data = try? Data(contentsOf: file),
              let list = try? JSONDecoder().decode([SavedTab].self, from: data) else { return [] }
        return list
    }
    func saveFolders(_ folders: [SavedFolder]) {
        try? JSONEncoder().encode(folders).write(to: foldersFile)
    }
    func loadFolders() -> [SavedFolder] {
        guard let data = try? Data(contentsOf: foldersFile),
              let list = try? JSONDecoder().decode([SavedFolder].self, from: data) else { return [] }
        return list
    }
}

/// Persisted browsing history. Deduped by URL (keeps most-recent visit on top), capped.
@MainActor
final class HistoryStore: ObservableObject {
    @Published private(set) var items: [LinkEntry] = []
    private let file = AppPaths.support.appendingPathComponent("history.json")
    private let cap = 2000

    init() { load() }

    func record(url: String, title: String, favicon: String?, now: Double) {
        guard let u = URL(string: url), u.scheme == "http" || u.scheme == "https" else { return }
        items.removeAll { $0.url == url }
        items.insert(LinkEntry(url: url, title: title.isEmpty ? url : title, faviconURL: favicon, date: now), at: 0)
        if items.count > cap { items.removeLast(items.count - cap) }
        save()
    }

    func clear() { items = []; save() }

    /// Most recent N for the History menu.
    func recent(_ n: Int) -> [LinkEntry] { Array(items.prefix(n)) }

    private func load() {
        guard let data = try? Data(contentsOf: file),
              let list = try? JSONDecoder().decode([LinkEntry].self, from: data) else { return }
        items = list
    }
    private func save() { try? JSONEncoder().encode(items).write(to: file) }
}
