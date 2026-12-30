import Foundation
import Observation
import MelonKit

/// One folder of the Space's files: what it lists, its search and its actions, without the views (Android runs the same
/// model).
@Observable @MainActor
final class FolderModel {
    /// The name being typed: a new folder, or an item being renamed.
    enum Naming: Identifiable {
        case newFolder
        case rename(FsEntry)
        var id: String { if case .rename(let e) = self { "rename-\(e.path)" } else { "new-folder" } }
        var title: String { if case .rename(let e) = self { L("Rename “{name}”", ["name": e.name]) } else { L("New Folder") } }
        var action: String { if case .rename = self { L("Rename") } else { L("Create") } }
    }

    /// Where a move leads: another folder (`up`: it slides in as the one above), and a file to open over it.
    struct Destination {
        var folder: String
        var up = false
        var file: String?
    }

    let ctx: ToolContext
    /// "" = the Space's folder; relative below it, absolute outside it.
    let dir: String
    private(set) var found: FsSearchState?
    private(set) var searchRun = 0
    @ObservationIgnored private var searchId = UUID().uuidString
    private(set) var climbing = false
    private(set) var entries: [FsEntry]?
    private(set) var error: String?
    var query = ""
    let actions = FileActions()
    /// Items being deleted right now (a big folder takes a while).
    private(set) var removing: Set<String> = []
    @ObservationIgnored private var reloadPending = false

    init(ctx: ToolContext, dir: String) {
        self.ctx = ctx
        self.dir = dir
    }

    var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    var title: String {
        if dir.isEmpty { return ctx.tab.shownTitle }
        return dir == "/" ? "/" : (dir as NSString).lastPathComponent
    }

    var listed: [FsEntry] {
        (entries ?? []).sorted { a, b in
            a.isDirectory != b.isDirectory ? a.isDirectory : a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    /// A search result, and the folder it is in as seen from this one ("" when it is right here).
    func result(_ hit: FsSearchState.Hit) -> (entry: FsEntry, inside: String) {
        let name = (hit.path as NSString).lastPathComponent
        var inside = (hit.path as NSString).deletingLastPathComponent
        if !dir.isEmpty, inside == dir { inside = "" }
        else if !dir.isEmpty, inside.hasPrefix(dir + "/") { inside = String(inside.dropFirst(dir.count + 1)) }
        return (FsEntry(path: hit.path, name: name, kind: hit.kind), inside)
    }

    func summary(_ f: FsSearchState) -> String {
        let matches = LN(f.total, "1 match", "{count} matches", ["count": f.total.formatted(.number.locale(L10n.locale))])
        let shown = f.total > f.hits.count ? L("Best {shown} of {matches}", ["shown": f.hits.count, "matches": matches]) : matches
        if !f.done { return L("{shown} · still searching…", ["shown": shown]) }
        if let e = f.error { return "\(shown) · \(e)" }
        return f.truncated ? L("{shown} · too many files to search them all", ["shown": shown]) : shown
    }

    static func searchProgress(_ f: FsSearchState?) -> String {
        f.map { L("Searching… {value} items", ["value": $0.scanned.formatted()]) } ?? L("Searching…")
    }

    /// Ask for results until the computer has looked everywhere; a new query or leaving the folder ends the asking.
    func search() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else {
            if found != nil { found = nil; await ctx.session.searchStop(spaceId: ctx.spaceId, id: searchId) }
            return
        }
        do {
            try await Task.sleep(for: .milliseconds(150))
            while !Task.isCancelled {
                let r = try await ctx.session.searchFind(spaceId: ctx.spaceId, dir: dir, query: q, id: searchId)
                guard !Task.isCancelled else { return }
                found = r
                if r.done { return }
            }
        } catch {
            guard !Task.isCancelled else { return }
            found = FsSearchState(failed: explain(error))
        }
    }

    /// The folder is left: the computer stops looking.
    func stopSearch() {
        let (session, spaceId, id) = (ctx.session, ctx.spaceId, searchId)
        Task { await session.searchStop(spaceId: spaceId, id: id) }
    }

    func up() async -> Destination? {
        if let above = FsPaths.parent(of: dir) { return Destination(folder: above, up: true) }
        // Above the Space's folder: only its computer knows what that is.
        climbing = true
        defer { climbing = false }
        do {
            guard let to = try await ctx.session.fsResolve(spaceId: ctx.spaceId, path: ".."), !to.path.isEmpty else { return nil }
            return Destination(folder: to.path, up: true)
        } catch {
            actions.message = explain(error)
            return nil
        }
    }

    func go(_ typed: String) async -> Destination? {
        guard let target = FsPaths.resolve(typed, from: dir) else { return nil }
        do {
            guard let to = try await ctx.session.fsResolve(spaceId: ctx.spaceId, path: target.isEmpty ? "." : target) else {
                actions.message = L("There's nothing at “{typed}” on {computer}.", ["typed": typed, "computer": ctx.computer])
                return nil
            }
            query = ""
            if to.isDirectory { return Destination(folder: to.path) }
            return Destination(folder: FsPaths.parent(of: to.path) ?? "", file: to.path)
        } catch {
            actions.message = explain(error)
            return nil
        }
    }

    /// The computer's refusals, in words.
    private func explain(_ error: Error) -> String {
        let text = error.localizedDescription
        if text.contains("escapes Space folder") { return L("This phone can only see the Space's own folder on {computer}.", ["computer": ctx.computer]) }
        if text.contains("no handler for method") { return L("Update Melon on {computer} to do this.", ["computer": ctx.computer]) }
        return text
    }

    static func validName(_ name: String) -> Bool {
        let n = name.trimmingCharacters(in: .whitespaces)
        return !n.isEmpty && n != "." && n != ".." && !n.contains("/")
    }

    /// Names in this folder, for uploads to pick a free one.
    var taken: Set<String> { Set((entries ?? []).map(\.name)) }

    private func child(_ n: String) -> String { dir.isEmpty ? n : dir.hasSuffix("/") ? dir + n : "\(dir)/\(n)" }

    func commit(_ n: Naming, name: String) async {
        let newName = name.trimmingCharacters(in: .whitespaces)
        do {
            switch n {
            case .newFolder:
                _ = try await ctx.session.call("fs.mkdir", ["spaceId": .string(ctx.spaceId), "path": .string(child(newName))])
            case .rename(let e):
                guard newName != e.name else { return }
                let to = ((e.path as NSString).deletingLastPathComponent as NSString).appendingPathComponent(newName)
                _ = try await ctx.session.call("fs.rename", ["spaceId": .string(ctx.spaceId), "from": .string(e.path), "to": .string(to)])
            }
            Haptics.success()
            if searching { searchAgain() }
            await load()
        } catch {
            actions.message = error.localizedDescription
        }
    }

    static func deleteWarning(_ e: FsEntry, computer: String) -> String {
        e.isDirectory ? L("The folder and everything in it are deleted on {computer}.", ["computer": computer]) : L("The file is deleted on {computer}.", ["computer": computer])
    }

    func delete(_ e: FsEntry) async {
        guard removing.insert(e.path).inserted else { return }
        defer { removing.remove(e.path) }
        do {
            _ = try await ctx.session.call("fs.delete", ["spaceId": .string(ctx.spaceId), "path": .string(e.path)])
            entries?.removeAll { $0.path == e.path }
            if searching { found?.hits.removeAll { $0.path == e.path }; searchAgain() }
            await load()
        } catch {
            actions.message = L("Couldn't delete {name}: {localizedDescription}", ["name": e.name, "localizedDescription": error.localizedDescription])
            await load() // part of a folder may be gone
        }
    }

    private func searchAgain() {
        searchId = UUID().uuidString
        searchRun += 1
    }

    /// Whether what was listed before stays up when a later listing fails: not when the folder itself is gone.
    var keepsListing: Bool { entries != nil && error?.contains("ENOENT") != true }

    func load() async {
        do {
            let listing = try await ctx.session.fsTree(spaceId: ctx.spaceId, dir: dir)
            entries = listing
            error = nil
        } catch {
            // The folder was left while it was loading: nothing failed.
            guard !Task.isCancelled else { return }
            self.error = error.localizedDescription
        }
    }

    /// Refetch when something inside this folder is added, removed or changed.
    func listen() async {
        for await e in ctx.session.events() {
            // Changes made while the connection was down may not be replayed, and a listing that failed then can work now.
            if e.name == "melon.resync" || e.name == "melon.reconnected" { await load(); continue }
            guard e.name == "fs.changed", e.payload["spaceId"]?.string == ctx.spaceId,
                  let path = e.payload["event"]?["path"]?.string else { continue }
            let parent = (path as NSString).deletingLastPathComponent
            // Several changes close together (a build, a checkout) are one reload.
            if parent == dir || (dir.isEmpty && parent == "."), !reloadPending {
                reloadPending = true
                Task {
                    try? await Task.sleep(for: .milliseconds(250))
                    reloadPending = false
                    await load()
                }
            }
        }
    }
}
