import Foundation
import Observation
import MelonKit

/// The git tool's state and actions, without its views (Android runs the same model).
@Observable @MainActor
final class GitModel {
    let ctx: ToolContext
    var status: GitStatus?
    var branches: [GitBranch] = []
    var loading = false
    var error: String?
    var busyPaths: Set<String> = []

    init(ctx: ToolContext) { self.ctx = ctx }

    var staged: [GitStatus.File] { (status?.files ?? []).filter { Self.isStaged($0) } }
    var unstaged: [GitStatus.File] { (status?.files ?? []).filter { Self.isUnstaged($0) } }

    static func isStaged(_ f: GitStatus.File) -> Bool { !["clean", "untracked", "ignored", " ", "?", ""].contains(f.index) }
    static func isUnstaged(_ f: GitStatus.File) -> Bool { !["clean", "ignored", " ", ""].contains(f.worktree) }

    func refresh() async {
        loading = status == nil
        defer { loading = false }
        do {
            status = try await ctx.session.gitStatus(spaceId: ctx.spaceId)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    func loadBranches() async {
        branches = (try? await ctx.session.gitBranches(spaceId: ctx.spaceId)) ?? []
    }

    /// Live: `git.changed` carries the new status; a resync after a reconnect refetches.
    func listen() async {
        for await e in ctx.session.events() {
            if e.name == "git.changed", e.payload["spaceId"]?.string == ctx.spaceId {
                if let s = try? e.payload["status"]?.decode(GitStatus.self) { status = s } else { await refresh() }
            } else if e.name == "melon.resync" {
                await refresh()
            }
        }
    }

    func stage(_ paths: [String]) async { await mutate(paths) { try await self.ctx.session.gitStage(spaceId: self.ctx.spaceId, paths: paths) } }
    func unstage(_ paths: [String]) async { await mutate(paths) { try await self.ctx.session.gitUnstage(spaceId: self.ctx.spaceId, paths: paths) } }

    private func mutate(_ paths: [String], _ op: () async throws -> Void) async {
        busyPaths.formUnion(paths)
        defer { busyPaths.subtract(paths) }
        do { try await op(); await refresh() } catch { self.error = error.localizedDescription }
    }

    func commit(message: String) async throws {
        var p: [String: JSON] = ["spaceId": .string(ctx.spaceId), "message": .string(message)]
        if let b = status?.branch { p["expectBranch"] = .string(b) }
        _ = try await ctx.session.call("git.commit", .object(p))
        await refresh()
    }

    func checkout(_ branch: String) async throws {
        try await ctx.session.gitCheckout(spaceId: ctx.spaceId, branch: branch)
        await refresh()
        await loadBranches()
    }

    // MARK: Diffs

    static func diff(_ target: GitDiffTarget, ctx: ToolContext) async throws -> [GitFileDiff] {
        var p: [String: JSON] = ["spaceId": .string(ctx.spaceId), "path": .string(target.path), "staged": .bool(target.staged)]
        if target.untracked { p["untracked"] = true }
        // diffDetail also covers untracked and binary files; fall back to the plain diff on older Cores.
        if let r = try? await ctx.session.call("git.diffDetail", .object(p)), let d = try? r.decode([GitFileDiff].self) {
            return d
        }
        return try await ctx.session.gitDiff(spaceId: ctx.spaceId, path: target.path, staged: target.staged)
    }

    static func target(_ f: GitStatus.File, staged: Bool) -> GitDiffTarget {
        GitDiffTarget(path: f.path, staged: staged, untracked: !staged && (f.worktree == "untracked" || f.worktree == "?"))
    }

    // MARK: Words

    static func commitTitle(_ count: Int) -> String { LN(count, "Commit {count} File", "Commit {count} Files") }
    var stagedSummary: String { LN(staged.count, "{count} staged file on {branch}", "{count} staged files on {branch}", ["branch": status?.branch ?? "HEAD"]) }
}

struct GitDiffTarget: Hashable { var path: String; var staged: Bool; var untracked: Bool }

/// One-letter status mark, in the editor's colors.
struct GitMark {
    enum Tone: String { case modified, added, deleted, renamed, other }
    var letter: String
    var tone: Tone

    init(_ state: String) {
        (letter, tone) = switch state {
        case "modified", "M": ("M", .modified)
        case "added", "A", "staged": ("A", .added)
        case "deleted", "D": ("D", .deleted)
        case "renamed", "R": ("R", .renamed)
        case "untracked", "?": ("U", .added)
        case "conflicted", "U": ("!", .deleted)
        default: ("•", .other)
        }
    }
}
