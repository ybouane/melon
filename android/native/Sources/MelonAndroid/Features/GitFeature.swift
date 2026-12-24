import Foundation
import MelonKit
import Observation

/// The Swift side of the git tool: its topics and actions, over the iPhone's `GitModel`.
@Observable
final class GitScreen {
    let model: GitModel
    @ObservationIgnored private var listening: Task<Void, Never>?

    init(ctx: ToolContext) {
        model = GitModel(ctx: ctx)
        let model = model
        Task { await model.refresh() }
        listening = Task { await model.listen() }
    }

    func stop() { listening?.cancel() }
}

private struct GitFileState: Encodable {
    var path: String
    var name: String
    var folder: String
    var state: String
    var letter: String
    /// "modified", "added", "deleted", "renamed" or "other": the badge's color.
    var tone: String
    var busy: Bool
    var untracked: Bool

    init(_ f: GitStatus.File, staged: Bool, busy: Bool) {
        path = f.path
        name = (f.path as NSString).lastPathComponent
        folder = (f.path as NSString).deletingLastPathComponent
        state = staged ? f.index : f.worktree
        let mark = GitMark(state)
        letter = mark.letter
        tone = mark.tone.rawValue
        self.busy = busy
        untracked = GitModel.target(f, staged: staged).untracked
    }
}

private struct GitState: Encodable {
    struct Branch: Encodable { var name: String; var current: Bool; var upstream: String? }

    var loading: Bool
    var hasStatus: Bool
    /// With no status: why there is no repository to show.
    var error: String?
    /// With a status: what went wrong with the last action.
    var alert: String?
    var branch: String?
    var upstream: String?
    var ahead: Int
    var behind: Int
    var dirty: Bool
    var staged: [GitFileState]
    var unstaged: [GitFileState]
    var branches: [Branch]
    var commitTitle: String
    var summary: String
}

enum GitFeature {
    private static let screens = ScreenStore<GitScreen>()

    private struct Tab: Decodable { var tabId: String }

    private static func state(_ m: GitModel) -> GitState {
        let staged = m.staged, unstaged = m.unstaged
        let s = m.status
        return GitState(
            loading: m.loading || (s == nil && m.error == nil), hasStatus: s != nil,
            error: s == nil ? m.error : nil, alert: s != nil ? m.error : nil,
            branch: s?.branch, upstream: s?.upstream, ahead: s?.ahead ?? 0, behind: s?.behind ?? 0, dirty: s?.dirty ?? false,
            staged: staged.map { GitFileState($0, staged: true, busy: m.busyPaths.contains($0.path)) },
            unstaged: unstaged.map { GitFileState($0, staged: false, busy: m.busyPaths.contains($0.path)) },
            branches: m.branches.map { .init(name: $0.name, current: $0.current, upstream: $0.upstream) },
            commitTitle: GitModel.commitTitle(staged.count), summary: m.stagedSummary)
    }

    static func register() {
        struct Paths: Decodable { var tabId: String; var paths: [String] }
        struct Commit: Decodable { var tabId: String; var message: String }
        struct Branch: Decodable { var tabId: String; var branch: String }
        struct Diff: Decodable { var tabId: String; var path: String; var staged: Bool; var untracked: Bool }
        struct DiffState: Encodable {
            struct Hunk: Encodable { var header: String; var lines: [[String]] }
            var binary: Bool
            var hunks: [Hunk]
        }

        Bridge.topic("git") { (p: Tab) in screens[p.tabId].map { state($0.model) } }
        Bridge.action("git.open") { (p: Tab) in
            screens.open(p.tabId) { ToolSessions.context(tabId: p.tabId).map { GitScreen(ctx: $0) } }
        }
        Bridge.action("git.close") { (p: Tab) in screens.close(p.tabId) { $0.stop() } }
        Bridge.query("git.refresh") { (p: Tab) -> Bool in
            Haptics.tap()
            await screens[p.tabId]?.model.refresh()
            return true
        }
        Bridge.action("git.stage") { (p: Paths) in await screens[p.tabId]?.model.stage(p.paths) }
        Bridge.action("git.unstage") { (p: Paths) in await screens[p.tabId]?.model.unstage(p.paths) }
        Bridge.action("git.dismissError") { (p: Tab) in screens[p.tabId]?.model.error = nil }
        Bridge.query("git.commit") { (p: Commit) -> Bool in
            guard let m = screens[p.tabId]?.model else { return false }
            try await m.commit(message: p.message.trimmingCharacters(in: .whitespacesAndNewlines))
            Haptics.success()
            return true
        }
        Bridge.action("git.branches") { (p: Tab) in await screens[p.tabId]?.model.loadBranches() }
        Bridge.query("git.checkout") { (p: Branch) -> Bool in
            guard let m = screens[p.tabId]?.model else { return false }
            try await m.checkout(p.branch)
            Haptics.success()
            return true
        }
        Bridge.query("git.diff") { (p: Diff) -> DiffState in
            guard let ctx = ToolSessions.context(tabId: p.tabId) else { return DiffState(binary: false, hunks: []) }
            let diffs = try await GitModel.diff(GitDiffTarget(path: p.path, staged: p.staged, untracked: p.untracked), ctx: ctx)
            return DiffState(binary: diffs.first?.binary == true,
                             hunks: diffs.flatMap(\.hunks).map { .init(header: $0.header, lines: $0.lines.map { [$0.kind, $0.content] }) })
        }
    }
}
