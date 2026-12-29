import Foundation
import SwiftUI

/// A visited history entry (and, in files from before bookmarks became pinned tabs, a bookmark).
struct LinkEntry: Identifiable, Codable, Equatable {
    var id: String { profile.map { "\($0)\n\(url)" } ?? url }
    var url: String
    var title: String
    var faviconURL: String?
    var date: Double   // epoch seconds (last visit / created)
    /// Set by profile import (optional → older files still decode).
    var visitCount: Int? = nil
    /// Bookmark folder path ("Bookmarks Bar/Dev"), in files from before bookmarks became pinned tabs.
    var folder: String? = nil
    /// History only: the web profile it was visited in; nil (older history) shows in every profile.
    var profile: String? = nil
}

/// A copy started with any of its own folders (a test, a smoke run) is isolated in everything. With only some set, the
/// rest were the owner's: a test copy with its own folders but the real Keychain signed in as this computer and pushed
/// its empty state as deletions.
enum TestIsolation {
    /// The variables to add to `env`: every folder under the one given, and the file-based stand-in for the Keychain.
    static func missing(in env: [String: String]) -> [String: String] {
        func set(_ k: String) -> String? { env[k].flatMap { $0.isEmpty ? nil : $0 } }
        guard let root = set("MELON_APP_SUPPORT")
            ?? (set("MELON_HOME") ?? set("MELON_USER_DATA_DIR")).map({ $0 + "/app-support" }) else { return [:] }
        let all = ["MELON_APP_SUPPORT": root, "MELON_HOME": root + "/core-home",
                   "MELON_USER_DATA_DIR": root + "/engine", "MELON_MOCK_KEYCHAIN": "1"]
        return all.filter { set($0.key) == nil }
    }

    static func apply() {
        for (k, v) in missing(in: ProcessInfo.processInfo.environment) { setenv(k, v, 1) }
    }
}

/// Melon's app-data dir — bookmarks/history live here, not in any repo.
enum AppPaths {
    /// Unit tests run without `main.swift`, so nothing isolates them: one that names no folder of its own would write over
    /// the person's open tabs. Under XCTest the real folder is never used.
    private static let testFolder: URL? = NSClassFromString("XCTestCase") == nil ? nil
        : FileManager.default.temporaryDirectory.appendingPathComponent("melon-tests-\(ProcessInfo.processInfo.processIdentifier)", isDirectory: true)

    static var support: URL {
        // MELON_APP_SUPPORT redirects every per-user store (tests/smoke runs must never touch real user data).
        let base = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? testFolder
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Melon", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base
    }
}

/// Melon used to keep bookmarks in a list of their own. They are pinned tabs now: on the first launch after that, the
/// old list becomes a pinned "Bookmarks" folder (with its folders) in the current Space, and the file is set aside.
@MainActor
enum BookmarksMigration {
    static func run(into browser: BrowserModel, spaceId: String?) {
        let file = AppPaths.support.appendingPathComponent("bookmarks.json")
        guard let data = try? Data(contentsOf: file) else { return }
        let items = (try? JSONDecoder().decode([LinkEntry].self, from: data)) ?? []
        let done = AppPaths.support.appendingPathComponent("bookmarks.migrated.json")
        guard !items.isEmpty, let sid = spaceId else {
            try? FileManager.default.removeItem(at: done)
            try? FileManager.default.moveItem(at: file, to: done)
            return
        }
        let root = ProfileImport.stableUUID("bm-folder", "melon|\(sid)")
        browser.performBatch {
            browser.upsertSyncedFolder(id: root, name: t("Bookmarks"), spaceId: sid, collapsed: true)
            var made: [[String]: UUID] = [[]: root]
            @MainActor func folder(_ path: [String]) -> UUID {
                if let f = made[path] { return f }
                let parent = folder(Array(path.dropLast()))
                let id = ProfileImport.stableUUID("bm-folder", "melon|\(sid)|" + path.joined(separator: "\u{1F}"))
                browser.upsertSyncedFolder(id: id, name: path.last ?? "Folder", spaceId: sid, collapsed: true, parentId: parent)
                made[path] = id
                return id
            }
            for e in items {
                var path = (e.folder ?? "").split(separator: "/").map(String.init)
                if path.first == "Bookmarks Bar" { path.removeFirst() }
                let id = ProfileImport.stableUUID("bm", "melon|\(sid)|" + path.joined(separator: "\u{1F}") + "|" + e.url)
                guard browser.info(id) == nil else { continue }
                browser.insertSyncedTab(id: id, url: e.url, title: e.title.isEmpty ? e.url : e.title, spaceId: sid, pinned: false, folderId: folder(path))
            }
        }
        try? FileManager.default.removeItem(at: done)
        try? FileManager.default.moveItem(at: file, to: done)
        NSLog("%@", "[Melon] moved \(items.count) bookmarks into a pinned Bookmarks folder")
    }
}

/// A persisted open tab for session restore.
// `folderId`/`spaceId` are optional → older session files (without them) still decode (missing
// optional keys decode to nil).
struct SavedTab: Codable {
    var id: String? = nil; var url: String; var pinned: Bool; var folderId: String?; var spaceId: String?; var toolKind: String?
    var splitId: String?; var hideHeader: Bool? = nil; var lastActive: Double? = nil
    /// In the Space's Pinned section.
    var listPinned: Bool? = nil
    /// The page's title, so a tab restored asleep still shows its name; and the person's rename of it.
    var title: String? = nil
    var customTitle: String? = nil
    /// The tab in front in its Space when the session was saved, so a relaunch opens each Space on it.
    var active: Bool? = nil
    /// A Pinned-section tab's own address and name (Arc's pinned URL), when it has one.
    var pinnedURL: String? = nil
    var pinnedTitle: String? = nil
    /// The icon the page last had (the engine's `data:` URL, including one the page set from script), so a tab
    /// restored asleep shows it rather than its site's default icon. Only small ones are kept (`maxFaviconBytes`).
    var favicon: String? = nil
    static let maxFaviconBytes = 24 * 1024
    /// A Favorite of every Space, and its page for one profile (EverywhereFavorites).
    var everywhere: Bool? = nil
    var mirrorOf: String? = nil
    var sharedProfile: String? = nil
    var homeSpaceId: String? = nil
    /// The page's sharper icon candidates (FaviconRanking), so a tab restored asleep shows the same sharp icon (kept on
    /// disk by PageIconImages) as when it was loaded. URLs only, and small data: ones.
    var faviconCandidates: [String]? = nil
    static func keptCandidates(_ c: [String]?) -> [String]? {
        let kept = (c ?? []).filter { $0.utf8.count <= 2048 }
        return kept.isEmpty ? nil : kept
    }
}
/// A persisted tab folder (Arc-style sidebar grouping).
struct SavedFolder: Codable { var id: String; var name: String; var spaceId: String?; var collapsed: Bool; var parentId: String? = nil }

/// A saved list, read item by item. A file that doesn't read back whole is copied aside first
/// (`<name>.corrupt-<time>`), as the next save writes over it.
enum SavedFile {
    static func list<T: Decodable>(_ type: T.Type, at file: URL, decoder: JSONDecoder = JSONDecoder()) -> [T] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        let all = Log.attempt("decode \(file.lastPathComponent)") { try decoder.decode([FailableDecodable<T>].self, from: data) }
        let good = all?.compactMap(\.value) ?? []
        if all == nil || good.count < all?.count ?? 0 { setAside(file) }
        return good
    }
    static func setAside(_ file: URL) {
        let copy = file.appendingPathExtension("corrupt-\(Int(Date().timeIntervalSince1970 * 1000))")
        Log.attempt("keep \(copy.lastPathComponent)") { try FileManager.default.copyItem(at: file, to: copy) }
    }
}

/// Session restore: remembers the open tabs + folders so relaunching
/// reopens exactly where you left off, like a real browser.
@MainActor
final class SessionStore: ObservableObject {
    private let file: URL
    private let foldersFile: URL
    private let splitsFile: URL
    private let pinnedOrderFile: URL

    /// `directory`: where the files live (the app's support folder; a test passes its own).
    init(directory: URL = AppPaths.support) {
        file = directory.appendingPathComponent("session.json")
        foldersFile = directory.appendingPathComponent("folders.json")
        splitsFile = directory.appendingPathComponent("splits.json")
        pinnedOrderFile = directory.appendingPathComponent("pinned-order.json")
    }

    func save(_ tabs: [SavedTab]) {
        Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(tabs).write(to: file, options: .atomic) }
    }
    func load() -> [SavedTab] { SavedFile.list(SavedTab.self, at: file) }
    func saveFolders(_ folders: [SavedFolder]) {
        Log.attempt("save \(foldersFile.lastPathComponent)") { try JSONEncoder().encode(folders).write(to: foldersFile, options: .atomic) }
    }
    func loadFolders() -> [SavedFolder] { SavedFile.list(SavedFolder.self, at: foldersFile) }
    /// The order of folders and tabs among their siblings in the Pinned section.
    func savePinnedOrder(_ ids: [UUID]) {
        Log.attempt("save \(pinnedOrderFile.lastPathComponent)") { try JSONEncoder().encode(ids.map(\.uuidString)).write(to: pinnedOrderFile, options: .atomic) }
    }
    func loadPinnedOrder() -> [UUID] { SavedFile.list(String.self, at: pinnedOrderFile).compactMap(UUID.init(uuidString:)) }
    /// Per-split-group layout (sizes + axis), keyed by the group's splitId string, so a restored split
    /// comes back with the same pane sizes and orientation.
    func saveSplits(_ m: [String: SavedSplitLayout]) {
        Log.attempt("save \(splitsFile.lastPathComponent)") { try JSONEncoder().encode(m).write(to: splitsFile, options: .atomic) }
    }
    func loadSplits() -> [String: SavedSplitLayout] {
        guard let data = try? Data(contentsOf: splitsFile),
              let m = Log.attempt("decode \(splitsFile.lastPathComponent)", { try JSONDecoder().decode([String: SavedSplitLayout].self, from: data) }) else {
            if FileManager.default.fileExists(atPath: splitsFile.path) { SavedFile.setAside(splitsFile) }
            return [:]
        }
        return m
    }
}

/// Persisted browsing history, one list for every web profile. Deduped by URL and profile (most recent visit on top), capped.
@MainActor
final class HistoryStore: ObservableObject {
    @Published private(set) var items: [LinkEntry] = []
    private let file = AppPaths.support.appendingPathComponent("history.json")
    private let cap = 2000

    /// One for the app: every window records into it, and the history page reads and clears the same list.
    static let shared = HistoryStore()

    init() { load() }

    /// `visit: false` when the page was only renamed (its title came in, or changed while it is open).
    func record(url: String, title: String, favicon: String?, now: Double, visit: Bool = true, profile: String? = nil) {
        guard let u = URL(string: url), u.scheme == "http" || u.scheme == "https" else { return }
        let same: (LinkEntry) -> Bool = { $0.url == url && $0.profile == profile }
        let visits = items.first(where: same).map { ($0.visitCount ?? 1) + (visit ? 1 : 0) } ?? 1
        items.removeAll(where: same)
        items.insert(LinkEntry(url: url, title: title.isEmpty ? url : title, faviconURL: favicon, date: now, visitCount: visits, profile: profile), at: 0)
        if items.count > cap { items.removeLast(items.count - cap) }
        save()
    }

    /// What `profile` sees: its own visits and those from before history was per profile, one row per page.
    /// nil sees everything.
    func items(in profile: String?) -> [LinkEntry] {
        guard let profile else { return items }
        var seen = Set<String>()
        return items.filter { ($0.profile == nil || $0.profile == profile) && seen.insert($0.url).inserted }
    }

    /// Deleting history deletes what the omnibar learned from it too (OmniIntentStore). With a profile, only what
    /// that profile sees goes; without one, everything.
    func clear(profile: String? = nil) {
        if let profile {
            items.removeAll { $0.profile == nil || $0.profile == profile }
            OmniIntentStore.shared.clear(profile: profile, spaceProfile: SpaceProfiles.profile(of:))
        } else {
            items = []
            OmniIntentStore.shared.clear()
        }
        save()
    }
    /// `forgetIntent: false` for housekeeping that isn't the user deleting a visit (a placeholder entry replaced by the real one).
    func remove(_ entry: LinkEntry, forgetIntent: Bool = true) {
        // A deleted page's older profile-less copy goes with it, or it would show in its place.
        items.removeAll { $0.id == entry.id || (forgetIntent && $0.url == entry.url && $0.profile == nil) }
        save()
        if forgetIntent { OmniIntentStore.shared.forget(urls: [entry.url], profile: entry.profile, spaceProfile: SpaceProfiles.profile(of:)) }
    }

    /// Merge imported history (dedupe on URL and profile: keep the newest visit time, the larger visit count and a
    /// non-empty title), newest first, within the store cap. Returns (added, merged into existing, dropped by cap).
    func merge(_ incoming: [LinkEntry]) -> (added: Int, updated: Int, trimmed: Int) {
        // Built in a local copy and published once: a large import appended to the @Published array one entry at a
        // time copies the whole array per entry and hangs the app.
        var list = items
        var index = Dictionary(list.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        var added = 0, updated = 0
        for e in incoming {
            if let i = index[e.id] {
                var cur = list[i]
                // The newer visit's title (else two Macs that saw a page under different titles traded them forever).
                if e.title != e.url, !e.title.isEmpty, cur.title == cur.url || e.date >= cur.date { cur.title = e.title }
                cur.date = max(cur.date, e.date)
                cur.visitCount = max(cur.visitCount ?? 1, e.visitCount ?? 1)
                if cur != list[i] { list[i] = cur; updated += 1 }
            } else {
                index[e.id] = list.count; list.append(e); added += 1
            }
        }
        list.sort { $0.date > $1.date }
        let trimmed = max(0, list.count - cap)
        if trimmed > 0 { list.removeLast(trimmed) }
        if added + updated > 0 { items = list; save() }
        return (added, updated, trimmed)
    }

    /// Most recent N for the History menu.
    func recent(_ n: Int, profile: String? = nil) -> [LinkEntry] { Array(items(in: profile).prefix(n)) }

    private func load() {
        let list = SavedFile.list(LinkEntry.self, at: file)
        // Older versions stored Google favicon-service links; drop them so no page loads icons from there.
        items = list.map { e in
            var e = e
            if e.faviconURL?.contains("google.com/s2/favicons") == true { e.faviconURL = nil }
            return e
        }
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
