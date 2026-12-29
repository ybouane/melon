import Foundation
import MelonKit
import Observation

/// The start screen's two lists, without any view: this Space's recent Melon sessions, and the Claude Code / Codex
/// sessions started outside Melon in its folder (searchable, paged by the Core).
@Observable @MainActor
final class AgentResumeModel {
    @ObservationIgnored let ctx: ToolContext
    /// Told the session that was picked.
    @ObservationIgnored var open: (String) -> Void = { _ in }
    /// Told once both lists have loaded: whether there's anything to carry on.
    @ObservationIgnored var loaded: (Bool) -> Void = { _ in }
    @ObservationIgnored private var told = false

    private(set) var runs: [AgentRun] = []
    private(set) var earlier: [EarlierSession] = []
    private(set) var hasMore = false
    private(set) var loading = true
    private(set) var error: String?
    private(set) var picking: String?
    private(set) var rowError: (id: String, text: String)?
    var confirmMove: String?
    /// What's typed in the search field (`queryChanged` once it has).
    var query = ""
    @ObservationIgnored private var searchSeq = 0

    init(ctx: ToolContext) { self.ctx = ctx }

    func start() async {
        async let r: Void = loadRuns()
        async let e: Void = loadEarlier(reset: true)
        _ = await (r, e)
        if !told {
            told = true
            loaded(!runs.isEmpty || !earlier.isEmpty)
        }
    }

    func queryChanged() async {
        // Typing settles before the Core is asked.
        let q = query
        try? await Task.sleep(for: .milliseconds(250))
        guard q == query else { return }
        await loadEarlier(reset: true)
    }

    // MARK: Recent

    static func runDetail(_ r: AgentRun) -> String {
        let who = agentProviderName(r.adapter)
        switch r.state {
        case "thinking", "running": return L("{who} · Working", ["who": who])
        case "waiting": return L("{who} · Needs you", ["who": who])
        case "error": return L("{who} · Failed", ["who": who])
        default: return who
        }
    }

    // MARK: Earlier sessions

    static func blocked(_ a: EarlierSession.Action) -> Bool { if case .blocked = a { true } else { false } }

    static func status(_ s: EarlierSession, _ a: EarlierSession.Action) -> String {
        switch a {
        case .blocked(let short, _): return short
        case .moveToSpace: return L("Folder gone")
        case .pick: return s.heldText ?? s.detail
        }
    }

    func tap(_ s: EarlierSession) {
        rowError = nil
        switch s.action {
        case .blocked(_, let reason): rowError = (s.id, reason)
        case .moveToSpace: confirmMove = confirmMove == s.id ? nil : s.id
        case .pick: pick(s)
        }
    }

    func pick(_ s: EarlierSession, inSpaceFolder: Bool = false) {
        guard picking == nil else { return }
        picking = s.id
        Haptics.tap()
        Task {
            defer { picking = nil }
            do {
                let id = try await ctx.session.importEarlierSession(spaceId: ctx.spaceId, s, inSpaceFolder: inSpaceFolder)
                confirmMove = nil
                open(id)
            } catch {
                rowError = (s.id, error.localizedDescription)
            }
        }
    }

    // MARK: Loading

    private func loadRuns() async {
        guard let list = try? await ctx.session.agentRuns(spaceId: ctx.spaceId) else { return }
        runs = list.sorted { ($0.startedAt ?? 0) > ($1.startedAt ?? 0) }
    }

    func loadEarlier(reset: Bool) async {
        searchSeq += 1
        let my = searchSeq
        loading = true
        defer { if my == searchSeq { loading = false } }
        do {
            let page = try await ctx.session.earlierSessions(spaceId: ctx.spaceId, query: query.trimmingCharacters(in: .whitespaces),
                                                              offset: reset ? 0 : earlier.count)
            guard my == searchSeq else { return }
            if reset { earlier = page.sessions }
            else {
                let seen = Set(earlier.map(\.id))
                earlier += page.sessions.filter { !seen.contains($0.id) }
            }
            hasMore = page.hasMore
            error = nil
        } catch {
            guard my == searchSeq else { return }
            self.error = L("Couldn't list earlier sessions: {localizedDescription}", ["localizedDescription": error.localizedDescription])
        }
    }
}
