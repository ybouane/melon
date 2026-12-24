import Foundation
import MelonKit

// What the start screen, the sessions to carry on, the area around the composer and the output sheet show: the same
// words and conditions as the iPhone's views.

struct AgentOption: Encodable, Equatable { var id: String; var title: String }

/// The model menu: providers as sections, models as choices.
struct AgentMenu: Encodable {
    struct Item: Encodable { var id: String; var label: String; var enabled: Bool; var selected: Bool }
    struct Provider: Encodable {
        var title: String
        /// The model in use, when the list doesn't name it.
        var extra: String?
        var items: [Item]
    }
    var providers: [Provider]
    var message: String?

    @MainActor init(_ catalog: AgentCatalog, selected: String?, onlyProvider: String? = nil) {
        message = catalog.providers.isEmpty ? (catalog.loading ? "Finding models…" : (catalog.error ?? "No agents found on this computer")) : nil
        providers = catalog.providers.filter { onlyProvider == nil || $0.id == onlyProvider }.map { p in
            var extra: String?
            if let selected, p.id == onlyProvider || catalog.provider(of: selected)?.id == p.id, !p.models.contains(where: { $0.id == selected }) {
                extra = catalog.label(for: selected)
            }
            return Provider(title: p.available ? p.label : "\(p.label) · Not Installed", extra: extra,
                            items: p.models.filter { !$0.hidden || $0.id == selected }.map {
                                Item(id: $0.id, label: $0.label, enabled: p.available && $0.available, selected: $0.id == selected)
                            })
        }
    }
}

struct AgentScreenState: Encodable {
    var ready = false
    var conversation = false
    var runId: String?
    /// `MELON_DEMO_AGENT_SCROLL=up` (screenshots).
    var demoScroll: [Int]?
}

struct AgentStartState: Encodable {
    var computer: String
    var subtitle: String
    var finding: Bool
    var modelTitle: String
    var menu: AgentMenu
    var folder: String
    var folderTitle: String
    var folderDescription: String
    var efforts: [AgentOption]
    var effort: String
    var thinkingOffered: Bool
    var thinking: Bool
    var warning: String?
    var error: String?
    var starting: Bool
    var focus: Int
}

struct AgentResumeState: Encodable {
    struct Run: Encodable { var id: String; var provider: String; var providerName: String; var title: String; var detail: String; var working: Bool; var at: Double? }
    struct Earlier: Encodable {
        var id: String
        var provider: String
        var providerName: String
        var title: String
        var folder: String?
        var status: String
        var blocked: Bool
        var external: Bool
        var picking: Bool
        var updatedAt: Double
        /// Its folder is gone: the question asked before carrying on in the Space's folder.
        var confirm: String?
        var error: String?
    }
    var runs: [Run]
    var earlier: [Earlier]
    var earlierShown: Bool
    var computer: String
    var loading: Bool
    var hasMore: Bool
    var query: String
    var error: String?
    var busy: Bool
}

struct AgentStatusState: Encodable {
    struct Button: Encodable { var label: String; var primary: Bool }
    struct Banner: Encodable { var id: String; var tone: String; var symbol: String; var title: String; var detail: String?; var mono: Bool; var busy: Bool; var buttons: [Button]; var focusesComposer: [Bool] }
    struct Task: Encodable { var id: String; var kind: String; var what: String?; var tools: Int?; var since: Double? }
    struct Queued: Encodable {
        var turnId: String
        var gate: String
        var external: Bool
        var text: String
        var canEdit: Bool
        var canSteer: Bool
        var canSend: Bool
        var canMove: Bool
        var first: Bool
        var last: Bool
    }
    struct Line: Encodable {
        var kind: String
        var text: String?
        var since: Double?
        var hint: String?
        var external = false
        var failed = false
        var canContinue = false
        var chips: [String] = []
    }
    struct Chip: Encodable {
        var model: String
        var effort: String
        var menu: AgentMenu
        var efforts: [AgentOption]
        var effortId: String?
    }
    struct PlanRow: Encodable { var title: String; var detail: String; var used: Double; var foot: String? }
    struct Part: Encodable { var name: String; var tokens: String }
    struct Meter: Encodable {
        var used: Double
        var percent: Int
        var label: String
        var contextTitle: String?
        var contextDetail: String?
        var contextUsed: Double?
        var categories: [Part]
        var session: [[String]]
        var planTitle: String?
        var limits: [PlanRow]
        var updated: String?
        var compact: Bool
    }

    var loaded = false
    var refreshing = false
    var error: String?
    var empty = true
    var hasEarlier = false
    var loadingEarlier = false
    var page = 0
    var banners: [Banner] = []
    var tasks: [Task] = []
    var canStopTasks = false
    var queue: [Queued] = []
    var line = Line(kind: "none")
    var note: String?
    var placeholder = ""
    var busy = false
    var sending = false
    var followUp = "steer"
    var alternate: String?
    var chip: Chip?
    var meter: Meter?
    var continueShown = false
    var continueEnabled = false
    var canFork = false
    var openOutput: String?
}

struct AgentOutputState: Encodable {
    var command: String
    var running: Bool
    var since: Double?
    var exitCode: Int?
    var failed: Bool
    var stopped: Bool
    var took: String?
    var cwd: String?
    var spans: [AgentAnsi]
    var empty: String
    var cut: String?
    var canStop: Bool
}

/// A run of terminal output for Kotlin: `c` 0–7 is a basic colour, `rgb` an exact one.
struct AgentAnsi: Encodable, Equatable {
    var t: String
    var c: Int?
    var rgb: Int?
    var b: Bool?
    var d: Bool?
    var i: Bool?
    var u: Bool?

    static func spans(_ text: String) -> [AgentAnsi] {
        AnsiParser.spans(text).map { s in
            var out = AgentAnsi(t: s.text, b: s.bold ? true : nil, d: s.dim ? true : nil, i: s.italic ? true : nil, u: s.underline ? true : nil)
            switch s.color {
            case .basic(let n): out.c = n
            case .rgb(let r, let g, let b): out.rgb = (r & 255) << 16 | (g & 255) << 8 | (b & 255)
            case nil: break
            }
            return out
        }
    }
}

@MainActor
enum AgentScreens {
    static func screen(_ tab: AgentTab?) -> AgentScreenState {
        guard let tab else { return AgentScreenState() }
        let env = ProcessInfo.processInfo.environment
        let scroll = env["MELON_DEMO_AGENT_SCROLL"] == "up"
            ? [Int(env["MELON_DEMO_AGENT_SCROLL_AFTER"] ?? "") ?? 1500, Int(env["MELON_DEMO_AGENT_SCROLL_STEPS"] ?? "") ?? 3] : nil
        return AgentScreenState(ready: true, conversation: tab.model != nil, runId: tab.runId, demoScroll: scroll)
    }

    static func start(_ tab: AgentTab?) -> AgentStartState? {
        guard let tab else { return nil }
        let catalog = tab.catalog
        let session = tab.session
        let modelId = session.modelId
        let caps = session.caps
        let finding = catalog.loading && catalog.providers.isEmpty
        let computer = tab.ctx.computer
        let folder = tab.folder
        var warning: String?
        if let p = catalog.provider(of: modelId), !p.available {
            warning = "\(p.label) isn't installed on \(computer). Install it there to use it."
        }
        return AgentStartState(computer: computer,
                               subtitle: "Runs on \(computer), in \(folder.isEmpty ? "this Space's folder" : folder).",
                               finding: finding, modelTitle: finding ? "Finding models…" : catalog.label(for: modelId),
                               menu: AgentMenu(catalog, selected: modelId), folder: folder,
                               folderTitle: folder.isEmpty ? "Space's folder" : (folder as NSString).lastPathComponent,
                               folderDescription: "Folder, \(folder.isEmpty ? "the Space's folder" : folder)",
                               efforts: caps.efforts.map { AgentOption(id: $0, title: AgentCatalog.effortTitle($0)) }, effort: session.effort,
                               thinkingOffered: caps.thinking, thinking: tab.thinking, warning: warning, error: tab.error ?? catalog.error,
                               starting: tab.starting, focus: tab.focusToken)
    }

    static func resume(_ tab: AgentTab?) -> AgentResumeState? {
        guard let tab, let m = tab.resume else { return nil }
        let runs = m.runs.prefix(6).map { r in
            AgentResumeState.Run(id: r.id, provider: r.adapter, providerName: agentProviderName(r.adapter),
                                 title: r.title?.isEmpty == false ? r.title! : "Untitled session", detail: AgentResumeModel.runDetail(r),
                                 working: r.state == "thinking" || r.state == "running", at: r.endedAt ?? r.startedAt)
        }
        let earlier = m.earlier.map { s in
            let action = s.action
            var confirm: String?
            if m.confirmMove == s.id, case .moveToSpace(let folder) = action {
                confirm = "\(folder) no longer exists. Codex can carry this session on in this Space's folder instead."
            }
            return AgentResumeState.Earlier(id: s.id, provider: s.provider, providerName: agentProviderName(s.provider), title: s.title,
                                            folder: s.otherFolder, status: AgentResumeModel.status(s, action),
                                            blocked: AgentResumeModel.blocked(action), external: s.availability?.state == "running_external",
                                            picking: m.picking == s.id, updatedAt: s.updatedAt, confirm: confirm,
                                            error: m.rowError?.id == s.id ? m.rowError?.text : nil)
        }
        return AgentResumeState(runs: Array(runs), earlier: earlier,
                                earlierShown: m.loading || !m.earlier.isEmpty || !m.query.isEmpty || m.error != nil,
                                computer: tab.ctx.computer, loading: m.loading, hasMore: m.hasMore, query: m.query, error: m.error,
                                busy: m.picking != nil)
    }

    static func status(_ tab: AgentTab?) -> AgentStatusState? {
        guard let tab, let m = tab.model else { return nil }
        let catalog = tab.catalog
        let status = m.status
        var out = AgentStatusState()
        out.loaded = m.loaded
        out.refreshing = status.refreshing
        out.error = m.error
        out.empty = m.rows.isEmpty
        out.hasEarlier = m.hasEarlier
        out.loadingEarlier = m.loadingEarlier
        out.page = m.visibleTurns * 2 + (status.refreshing ? 1 : 0)
        out.banners = m.banners.map { b in
            AgentStatusState.Banner(id: b.id, tone: b.tone.rawValue, symbol: AgentRowText.bannerSymbol(b.tone), title: b.title, detail: b.detail,
                                    mono: b.buttons.contains { if case .copyCommand = $0.action { true } else { false } }, busy: b.busy,
                                    buttons: b.buttons.map { .init(label: $0.label, primary: $0.primary) },
                                    focusesComposer: b.buttons.map { $0.action == .queueWhenFree })
        }
        out.tasks = m.subagents.map { it in
            let p = it.payload
            return AgentStatusState.Task(id: it.itemId, kind: p.subagentType ?? (it.type == "background_task" ? "Background" : "Subagent"),
                                         what: p.summary ?? p.description ?? p.lastTool, tools: p.toolUses, since: it.startedAt)
        }
        out.canStopTasks = m.client.supportsHandoff
        let queue = m.queue
        out.queue = queue.enumerated().map { i, q in
            let external = q.gate == "external_free"
            return AgentStatusState.Queued(turnId: q.turnId, gate: AgentPresentation.gateLabel(q, holder: m.thread?.availability?.holder?.label),
                                           external: external, text: q.text, canEdit: m.canEditQueue,
                                           canSteer: !external && m.isBusy, canSend: !external && !m.isBusy && m.canEditQueue,
                                           canMove: m.canEditQueue && queue.count > 1, first: i == 0, last: i == queue.count - 1)
        }
        out.line = line(m.statusLine)
        out.note = tab.error ?? m.note
        out.placeholder = m.placeholder
        out.busy = m.isBusy
        out.sending = m.sending
        out.followUp = m.followUp
        out.alternate = m.isBusy ? (m.followUp == "queue" ? "Steer Now" : "Queue After This Turn") : nil
        let caps = AgentCatalog.caps(for: catalog.model(id: m.modelId), current: m.effort)
        let level = m.effort
        out.chip = .init(model: catalog.label(for: m.modelId), effort: level.map(AgentCatalog.effortTitle) ?? "Default",
                         menu: AgentMenu(catalog, selected: m.modelId, onlyProvider: m.provider),
                         efforts: caps.efforts.map { AgentOption(id: $0, title: AgentCatalog.effortTitle($0)) }, effortId: level)
        out.meter = meter(m, catalog)
        out.continueShown = m.canContinueInTerminal
        out.continueEnabled = !m.isBusy
        out.canFork = m.canFork
        out.openOutput = tab.demoOutput
        return out
    }

    private static func line(_ line: AgentConversationModel.StatusLine) -> AgentStatusState.Line {
        switch line {
        case .needs(let text): .init(kind: "needs", text: text)
        case let .working(since, hint): .init(kind: "working", since: since, hint: hint)
        case .background(let bg):
            .init(kind: "background", text: AgentPresentation.waitingTitle(bg.tasks.count), since: bg.since > 0 ? bg.since : nil,
                  chips: AgentPresentation.backgroundChips(bg.tasks))
        case let .now(external, text): .init(kind: "now", text: text, external: external)
        case let .ended(text, failed, canContinue): .init(kind: "ended", text: text, failed: failed, canContinue: canContinue)
        case .none: .init(kind: "none")
        }
    }

    private static func meter(_ m: AgentConversationModel, _ catalog: AgentCatalog) -> AgentStatusState.Meter? {
        let limits = catalog.planLimits(for: m.provider)
        let thread = m.thread
        guard !limits.isEmpty || thread?.contextTokens != nil else { return nil }
        let context = AgentPlanFormat.contextUsed(tokens: thread?.contextTokens, window: thread?.contextWindow)
        let headline = AgentPlanFormat.headline(limits)
        let shown = headline?.used ?? context ?? 0
        var session: [[String]] = []
        if let u = thread?.usage {
            session.append(["Input", AgentPlanFormat.k(u.input)])
            if let c = u.cached, c > 0 { session.append(["from cache", AgentPlanFormat.k(c), "dim"]) }
            session.append(["Output", AgentPlanFormat.k(u.output)])
            if let r = u.reasoning, r > 0 { session.append(["reasoning", AgentPlanFormat.k(r), "dim"]) }
            if let cost = u.costUsd, cost > 0 { session.append(["Cost", String(format: "$%.2f", cost)]) }
        }
        return AgentStatusState.Meter(
            used: shown, percent: AgentPlanFormat.pct(shown),
            label: headline.map { "\(AgentPlanFormat.names[$0.window] ?? "Usage"): \(AgentPlanFormat.pct($0.used)) percent used" }
                ?? "Context: \(AgentPlanFormat.pct(shown)) percent used",
            contextTitle: context.flatMap { _ in thread?.contextTokens.map { "\(AgentPlanFormat.k($0)) / \(AgentPlanFormat.k(thread?.contextWindow ?? 200_000))" } },
            contextDetail: context.map { "\(AgentPlanFormat.pct($0))% used" }, contextUsed: context,
            categories: context == nil ? [] : (thread?.contextCategories ?? []).map { .init(name: $0.name, tokens: AgentPlanFormat.k($0.tokens)) },
            session: session,
            planTitle: limits.isEmpty ? nil : (m.provider == "codex" ? "ChatGPT plan" : "Claude plan"),
            limits: AgentPlanFormat.sorted(limits).map {
                .init(title: AgentPlanFormat.names[$0.window] ?? $0.window, detail: "\(AgentPlanFormat.pct($0.used))% used", used: $0.used,
                      foot: $0.resetsAt.map(AgentPlanFormat.resets))
            },
            updated: limits.compactMap(\.at).max().map(AgentPlanFormat.updated), compact: m.canCompact)
    }

    static func output(_ tab: AgentTab?, itemId: String) -> AgentOutputState? {
        guard let tab, let m = tab.model, let item = m.view.items[itemId] else { return nil }
        let p = item.payload
        let text = tab.outputText[itemId] ?? p.output ?? ""
        var cut: String?
        if let bytes = p.outputBytes, bytes > text.utf8.count {
            cut = "Showing the start and end of \(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))."
        }
        return AgentOutputState(command: p.command ?? AgentPresentation.describeItem(item).target, running: item.isActive, since: item.startedAt,
                                exitCode: item.isActive ? nil : p.exitCode, failed: item.status == "failed", stopped: item.status == "interrupted",
                                took: item.isActive ? nil : p.durationMs.map(AgentPresentation.formatElapsed), cwd: p.cwd,
                                spans: AgentAnsi.spans(text), empty: item.isActive ? "Waiting for output…" : "No output", cut: cut,
                                canStop: item.isActive && (p.background || item.type == "background_task") && m.client.mode == .v2)
    }
}

/// A file a link in the conversation names, to read (the file is relative to the Space, or absolute on its computer).
struct AgentFileView: Encodable {
    var path: String
    var text: String?
    var tokens: [Int]?
    var image: String?
    var error: String?

    @MainActor static func read(_ ctx: ToolContext, path: String, fallbacks: [String]) async -> AgentFileView {
        do {
            var found = path
            var stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
            if stat["exists"]?.bool == false {
                for alt in fallbacks where alt != path {
                    let s = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: alt)
                    if let s, s["exists"]?.bool != false { found = alt; stat = s; break }
                }
            }
            if stat["exists"]?.bool == false { return AgentFileView(path: path, error: "No file at this path.") }
            if stat["kind"]?.string == "dir" { return AgentFileView(path: found, error: "This is a folder.") }
            if (stat["size"]?.number ?? 0) > 2_000_000 { return AgentFileView(path: found, error: "Too big to show here.") }
            if AgentImageRef.drawable(found) {
                let data = try await ctx.session.call("fs.readBase64", ["spaceId": .string(ctx.spaceId), "path": .string(found)])
                return AgentFileView(path: found, image: data["dataBase64"]?.string)
            }
            let read = try await ctx.session.fsRead(spaceId: ctx.spaceId, path: found)
            if read.content.contains("\0") { return AgentFileView(path: found, error: "This isn't a text file.") }
            let language = SyntaxLanguage.detect(path: found) ?? .plain
            let tokens = language == .plain || read.content.utf16.count > 200_000 ? nil
                : SyntaxHighlighter(language: language).tokens(in: read.content).flatMap { [$0.location, $0.length, Int($0.kind.rawValue)] }
            return AgentFileView(path: found, text: read.content, tokens: tokens)
        } catch {
            return AgentFileView(path: path, error: error.localizedDescription)
        }
    }
}
