import Foundation
import SwiftUI

/// A saved bookmark or a visited history entry.
struct LinkEntry: Identifiable, Codable, Equatable {
    var id: String { url }
    var url: String
    var title: String
    var faviconURL: String?
    var date: Double   // epoch seconds (last visit / created)
    /// Set by profile import (optional → older files still decode).
    var visitCount: Int? = nil
    /// Bookmark folder path ("Bookmarks Bar/Dev"), set by profile import.
    var folder: String? = nil
}

/// Melon's app-data dir (PLAN.md §1.1) — bookmarks/history live here, not in any repo.
enum AppPaths {
    static var support: URL {
        // MELON_APP_SUPPORT redirects every per-user store (tests/smoke runs must never touch real user data).
        let base = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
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

    /// Merge imported bookmarks (dedupe on URL, existing entries win). Returns (added, duplicates).
    func merge(_ incoming: [LinkEntry]) -> (added: Int, duplicates: Int) {
        // Built in a local copy and published once: appending to the @Published array one by one copies it each time.
        var seen = Set(items.map(\.url)); var added = 0
        var list = items
        for e in incoming where seen.insert(e.url).inserted { list.append(e); added += 1 }
        if added > 0 { items = list; save() }
        return (added, incoming.count - added)
    }

    /// Name the bookmarks of `url` that only show their address.
    func setTitle(_ title: String, forUntitled url: String) {
        var changed = false
        for i in items.indices where items[i].url == url && (items[i].title.isEmpty || items[i].title == url) {
            items[i].title = title; changed = true
        }
        if changed { save() }
    }

    /// Import bookmarks from installed Chromium-family browsers (Chrome · Brave · Edge · Vivaldi ·
    /// Chromium). Dedupes by URL. Returns the number added.
    @discardableResult
    func importFromBrowsers() -> Int {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        let sources = [
            "Google/Chrome/Default/Bookmarks", "Google/Chrome/Profile 1/Bookmarks",
            "BraveSoftware/Brave-Browser/Default/Bookmarks", "Microsoft Edge/Default/Bookmarks",
            "Vivaldi/Default/Bookmarks", "Chromium/Default/Bookmarks",
        ].map { home.appendingPathComponent($0) }
        var collected: [(url: String, name: String)] = []
        func walk(_ node: Any) {
            guard let d = node as? [String: Any] else { return }
            if (d["type"] as? String) == "url", let url = d["url"] as? String {
                collected.append((url, (d["name"] as? String) ?? url))
            }
            (d["children"] as? [Any])?.forEach(walk)
        }
        for path in sources where FileManager.default.fileExists(atPath: path.path) {
            guard let data = try? Data(contentsOf: path),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let roots = json["roots"] as? [String: Any] else { continue }
            for (_, v) in roots { walk(v) }
        }
        var added = 0
        for b in collected where !contains(b.url) && (b.url.hasPrefix("http://") || b.url.hasPrefix("https://")) {
            items.append(LinkEntry(url: b.url, title: b.name, faviconURL: nil, date: Date().timeIntervalSince1970))
            added += 1
        }
        if added > 0 { save() }
        return added
    }

    private func load() {
        guard let data = try? Data(contentsOf: file),
              let list = Log.attempt("decode \(file.lastPathComponent)", { try JSONDecoder().decode([LinkEntry].self, from: data) }) else { return }
        items = list
    }
    private func save() { Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(items).write(to: file, options: .atomic) } }
}

/// A persisted open tab for session restore.
// `folderId`/`spaceId` are optional → older session files (without them) still decode (missing
// optional keys decode to nil).
struct SavedTab: Codable { var id: String? = nil; var url: String; var pinned: Bool; var folderId: String?; var spaceId: String?; var toolKind: String?; var splitId: String?; var hideHeader: Bool? = nil; var lastActive: Double? = nil }
/// A persisted tab folder (Arc-style sidebar grouping).
struct SavedFolder: Codable { var id: String; var name: String; var spaceId: String?; var collapsed: Bool }

/// Session restore (PLAN.md §6C "session restore"): remembers the open tabs + folders so relaunching
/// reopens exactly where you left off, like a real browser.
@MainActor
final class SessionStore: ObservableObject {
    private let file = AppPaths.support.appendingPathComponent("session.json")
    private let foldersFile = AppPaths.support.appendingPathComponent("folders.json")
    private let splitsFile = AppPaths.support.appendingPathComponent("splits.json")

    func save(_ tabs: [SavedTab]) {
        Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(tabs).write(to: file, options: .atomic) }
    }
    func load() -> [SavedTab] {
        guard let data = try? Data(contentsOf: file),
              let list = Log.attempt("decode \(file.lastPathComponent)", { try JSONDecoder().decode([SavedTab].self, from: data) }) else { return [] }
        return list
    }
    func saveFolders(_ folders: [SavedFolder]) {
        Log.attempt("save \(foldersFile.lastPathComponent)") { try JSONEncoder().encode(folders).write(to: foldersFile, options: .atomic) }
    }
    func loadFolders() -> [SavedFolder] {
        guard let data = try? Data(contentsOf: foldersFile),
              let list = Log.attempt("decode \(foldersFile.lastPathComponent)", { try JSONDecoder().decode([SavedFolder].self, from: data) }) else { return [] }
        return list
    }
    /// Per-split-group layout (sizes + axis), keyed by the group's splitId string, so a restored split
    /// comes back with the same pane sizes and orientation.
    func saveSplits(_ m: [String: SavedSplitLayout]) {
        Log.attempt("save \(splitsFile.lastPathComponent)") { try JSONEncoder().encode(m).write(to: splitsFile, options: .atomic) }
    }
    func loadSplits() -> [String: SavedSplitLayout] {
        guard let data = try? Data(contentsOf: splitsFile),
              let m = Log.attempt("decode \(splitsFile.lastPathComponent)", { try JSONDecoder().decode([String: SavedSplitLayout].self, from: data) }) else { return [:] }
        return m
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
    func remove(_ entry: LinkEntry) { items.removeAll { $0.id == entry.id }; save() }

    /// Merge imported history (dedupe on URL: keep the newest visit time, the larger visit count and a
    /// non-empty title), newest first, within the store cap. Returns (added, merged into existing, dropped by cap).
    func merge(_ incoming: [LinkEntry]) -> (added: Int, updated: Int, trimmed: Int) {
        // Built in a local copy and published once: a large import appended to the @Published array one entry at a
        // time copies the whole array per entry and hangs the app.
        var list = items
        var index = Dictionary(list.enumerated().map { ($1.url, $0) }, uniquingKeysWith: { a, _ in a })
        var added = 0, updated = 0
        for e in incoming {
            if let i = index[e.url] {
                var cur = list[i]
                cur.date = max(cur.date, e.date)
                cur.visitCount = max(cur.visitCount ?? 1, e.visitCount ?? 1)
                if cur.title == cur.url, e.title != e.url { cur.title = e.title }
                if cur != list[i] { list[i] = cur; updated += 1 }
            } else {
                index[e.url] = list.count; list.append(e); added += 1
            }
        }
        list.sort { $0.date > $1.date }
        let trimmed = max(0, list.count - cap)
        if trimmed > 0 { list.removeLast(trimmed) }
        if added + updated > 0 { items = list; save() }
        return (added, updated, trimmed)
    }

    /// Most recent N for the History menu.
    func recent(_ n: Int) -> [LinkEntry] { Array(items.prefix(n)) }

    private func load() {
        guard let data = try? Data(contentsOf: file),
              let list = Log.attempt("decode \(file.lastPathComponent)", { try JSONDecoder().decode([LinkEntry].self, from: data) }) else { return }
        items = list
    }
    private func save() { Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(items).write(to: file, options: .atomic) } }
}


/// Per-domain page zoom (Chrome parity): the zoom you set on a site is remembered for that host and
/// re-applied on every navigation to it. Stored as zoom.json ({host: factor}); 1.0 removes the entry.
@MainActor
final class ZoomStore {
    static let shared = ZoomStore()
    private let file = AppPaths.support.appendingPathComponent("zoom.json")
    private var map: [String: Double] = [:]
    private init() {
        guard let data = try? Data(contentsOf: file) else { return }
        map = Log.attempt("decode zoom.json") { try JSONDecoder().decode([String: Double].self, from: data) } ?? [:]
    }
    static func key(for urlString: String) -> String? {
        guard let u = URL(string: urlString), let h = u.host?.lowercased(), !h.isEmpty,
              u.scheme == "http" || u.scheme == "https" else { return nil }
        return h
    }
    func zoom(for urlString: String) -> Double { Self.key(for: urlString).flatMap { map[$0] } ?? 1.0 }
    func set(_ z: Double, for urlString: String) {
        guard let k = Self.key(for: urlString) else { return }
        if abs(z - 1.0) < 0.01 { map[k] = nil } else { map[k] = (z * 100).rounded() / 100 }
        Log.attempt("save zoom.json") { try JSONEncoder().encode(map).write(to: file, options: .atomic) }
    }
}
