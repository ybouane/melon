import Foundation
import MelonKit
import Observation

/// The conversation's rows as Kotlin draws them: the same words, symbols and conditions as the iPhone's row views
/// (AgentThreadViews.swift). Only what changed crosses the bridge; a reply that is still streaming sends the blocks that
/// changed.

struct MdBlock: Encodable, Equatable {
    var k: String
    var r: [MdRun]?
    var level: Int?
    var depth: Int?
    var marker: String?
    var done: Bool?
    var blocks: [MdBlock]?
    var lang: String?
    var text: String?
    /// Highlighted spans of a code block: start, length, kind, repeated (UTF-16 offsets).
    var tokens: [Int]?
    var head: [[MdRun]]?
    var align: [String]?
    var rows: [[[MdRun]]]?
}

enum AgentMarkdownDTO {
    private static var cache: [String: [MdBlock]] = [:]
    private static var code: [String: [Int]] = [:]

    static func blocks(_ source: String) -> [MdBlock] {
        if let b = cache[source] { return b }
        let b = Markdown.blocks(source).map(block)
        if cache.count > 200 { cache.removeAll(keepingCapacity: true) }
        cache[source] = b
        return b
    }

    private static func block(_ b: MarkdownBlock) -> MdBlock {
        switch b {
        case .heading(let level, let s): return MdBlock(k: "h", r: InlineMarkdown.runs(s), level: level)
        case .paragraph(let s): return MdBlock(k: "p", r: InlineMarkdown.runs(s))
        case let .listItem(depth, marker, s):
            var out = MdBlock(k: "li", r: InlineMarkdown.runs(s), depth: depth)
            switch marker {
            case .bullet: out.marker = "bullet"
            case .ordered(let n): out.marker = n
            case .task(let done): out.marker = "task"; out.done = done
            }
            return out
        case .quote(let inner): return MdBlock(k: "quote", blocks: inner.map(block))
        case let .code(language, text, _):
            let known = SyntaxLanguage.fence(language)
            return MdBlock(k: "code", lang: known?.title ?? language ?? L("Code"), text: text, tokens: known.map { tokens(text, $0) })
        case .table(let t):
            return MdBlock(k: "table", head: t.header.map(InlineMarkdown.runs),
                           align: t.alignments.map { switch $0 { case .leading: "l"; case .center: "c"; case .trailing: "r" } },
                           rows: t.rows.map { $0.map(InlineMarkdown.runs) })
        case .rule: return MdBlock(k: "rule")
        }
    }

    private static func tokens(_ text: String, _ language: SyntaxLanguage) -> [Int] {
        guard text.utf16.count < 60_000 else { return [] }
        let key = language.rawValue + "\u{0}" + text
        if let t = code[key] { return t }
        let t = SyntaxHighlighter(language: language).tokens(in: text).flatMap { [$0.location, $0.length, Int($0.kind.rawValue)] }
        if code.count > 100 { code.removeAll(keepingCapacity: true) }
        code[key] = t
        return t
    }
}

struct AgentPicture: Encodable, Equatable { var key: String; var label: String }
struct AgentFile: Encodable, Equatable { var name: String; var image: Bool }
struct AgentSteerChip: Encodable, Equatable { var text: String; var label: String; var unread: Bool }
struct AgentBadgeLabel: Encodable, Equatable { var text: String; var symbol: String }

/// One step of a work group.
struct AgentStep: Encodable, Equatable {
    var id: String
    var symbol = ""
    var failed = false
    var title = ""
    var target: String?
    var mono = false
    var sub: String?
    var add: Int?
    var del: Int?
    var active = false
    var since: Double?
    /// A command or background task: a tap opens its output.
    var output = false
    var open = false
    /// A message of an earlier attempt, shown as text.
    var message: String?
    // The detail, when open.
    var thought: String?
    var about: String?
    var children: [AgentStep]?
    var out: [AgentAnsi]?
    var note: String?
    var canStop: Bool?
    var images: [AgentPicture] = []
}

struct AgentQuestionDTO: Encodable, Equatable {
    struct Option: Encodable, Equatable { var label: String; var description: String? }
    var id: String
    var header: String?
    var text: String
    var options: [Option]
    var multi: Bool
    var other: Bool
    /// Once answered: what was answered ("Skipped", "No answer yet").
    var answer: String?
    var answered: Bool
}

struct AgentChange: Encodable, Equatable { var path: String; var name: String; var kind: String?; var add: Int; var del: Int }
struct AgentDiffLine: Encodable, Equatable { var k: String; var t: String }
struct AgentAction: Encodable, Equatable { var label: String; var itemId: String; var since: Double?; var elapsed: String?; var command: Bool }
struct AgentThought: Encodable, Equatable { var lines: [String]; var live: Bool; var since: Double? }

struct AgentRow: Encodable, Equatable {
    var id: String
    var kind: String
    var itemId: String?
    var runs: [MdRun]?
    var badge: AgentBadgeLabel?
    var external: Bool?
    var label: String?
    var images: [AgentPicture]?
    var files: [AgentFile]?
    var steers: [AgentSteerChip]?
    var a11y: String?
    var blocks: [MdBlock]?
    var streaming: Bool?
    var summary: String?
    var live: Bool?
    var failed: Int?
    var took: String?
    var folded: Bool?
    var open: Bool?
    var steps: [AgentStep]?
    var done: Int?
    var total: Int?
    var current: String?
    var explanation: String?
    var todos: [AgentTodo]?
    var pending: Bool?
    var requestId: String?
    var tool: String?
    var text: String?
    var reason: String?
    var symbol: String?
    var questions: [AgentQuestionDTO]?
    var changes: [AgentChange]?
    var diff: [AgentDiffLine]?
    var more: Int?
    var add: Int?
    var del: Int?
    var action: AgentAction?
    var thought: AgentThought?
    var since: Double?
    var hint: String?
    var chips: [String]?
    var failure: Bool?
    var fraction: Double?
    var count: Int?
}

struct AgentTodo: Encodable, Equatable { var text: String; var status: String }

@MainActor
enum AgentRowBuilder {
    private static let maxDiffLines = 800

    static func pictures(_ refs: [AgentImageRef], _ tab: AgentTab) -> [AgentPicture] {
        refs.map { AgentPicture(key: tab.imageKey($0), label: $0.label) }
    }

    private static func attachments(_ raw: String, _ tab: AgentTab) -> (String, [AgentPicture], [AgentFile], Int) {
        let (text, files) = EntryHelpers.splitAttachments(raw)
        let shown = files.filter { $0.image && AgentImageRef.drawable($0.path) }.map { AgentImageRef(path: $0.path) }
        let others = files.filter { !($0.image && AgentImageRef.drawable($0.path)) }
            .map { AgentFile(name: EntryHelpers.attachmentName($0.path), image: $0.image) }
        return (text, pictures(shown, tab), others, files.count)
    }

    /// What a person wrote: inline styles only, as their bubble shows it.
    private static func typed(_ text: String) -> [MdRun]? {
        text.isEmpty ? nil : InlineMarkdown.runs(text)
    }

    static func row(_ row: AgentTimelineRow, cwd: String?, tab: AgentTab, model: AgentConversationModel) -> AgentRow {
        var out = AgentRow(id: row.id, kind: "")
        switch row.kind {
        case let .user(turn, raw, _):
            let (text, images, files, attached) = attachments(raw, tab)
            out.kind = "user"
            out.runs = typed(text)
            out.badge = AgentRowText.userBadge(turn).map { AgentBadgeLabel(text: $0.text, symbol: $0.symbol) }
            out.external = turn.origin == "external"
            out.images = images
            out.files = files
            out.steers = turn.steers.map { AgentSteerChip(text: $0.text, label: AgentRowText.steerChipLabel($0.status), unread: $0.status == "unread") }
            out.a11y = "You: \(text)\(attached == 0 ? "" : ", \(attached) attached")"
        case let .steer(_, raw, status, first):
            let (text, images, files, _) = attachments(raw, tab)
            out.kind = "steer"
            out.runs = typed(text)
            out.label = first ? AgentRowText.steerLabel(status) : nil
            out.images = images
            out.files = files
            out.a11y = L("You steered: {text}", ["text": text])
        case let .assistant(item, text, streaming):
            out.kind = "assistant"
            out.itemId = item.itemId
            out.blocks = AgentMarkdownDTO.blocks(text)
            out.streaming = streaming
            // Image files the reply names ("the screenshot is at /tmp/after.png"): shown when they can be read.
            out.images = streaming ? [] : pictures(AgentImageRef.named(in: text).filter(AgentImageRef.drawable).map { AgentImageRef(path: $0) }, tab)
        case let .work(_, items, summary, live, failed, tookMs, folded):
            let open = tab.expanded.contains(row.id)
            out.kind = "work"
            out.summary = summary
            out.live = live
            out.failed = failed
            out.took = tookMs.map(AgentPresentation.formatElapsed)
            out.folded = folded
            out.open = open
            if open { out.steps = items.map { step($0, cwd: cwd, tab: tab, model: model) } }
            else if !live { out.images = pictures(AgentStepFormat.images(items), tab) }
        case .todo(let item):
            let steps = item.payload.steps
            let s = AgentPresentation.todoSummary(steps)
            out.kind = "todo"
            out.done = s.done
            out.total = s.total
            out.current = s.current
            out.explanation = item.payload.explanation
            out.todos = steps.map { AgentTodo(text: $0.text, status: $0.status) }
        case let .plan(item, request):
            let rid = request?.requestId ?? item.payload.requestId
            out.kind = "plan"
            out.blocks = AgentMarkdownDTO.blocks(AgentRowText.plan(item, request))
            out.requestId = rid
            out.pending = rid != nil && AgentConversationModel.pending(request)
        case let .approval(item, request):
            let a = AgentRowText.approval(item, request)
            out.kind = "approval"
            out.requestId = a.requestId
            out.tool = a.tool
            out.text = a.summary
            out.reason = a.reason
            out.pending = AgentConversationModel.pending(request)
        case let .question(item, request):
            let q = AgentRowText.questions(item, request)
            out.kind = "question"
            out.requestId = q.requestId
            out.pending = q.pending
            out.questions = q.questions.map { question in
                let got = q.answers?[question.id] ?? q.answers?[question.text] ?? []
                return AgentQuestionDTO(id: question.id, header: question.header, text: question.text,
                                        options: question.options.map { .init(label: $0.label, description: $0.description) },
                                        multi: question.multiSelect, other: question.allowOther,
                                        answer: got.isEmpty ? (q.skipped ? L("Skipped") : L("No answer yet")) : got.joined(separator: ", "),
                                        answered: !got.isEmpty)
            }
        case let .divider(item, text):
            out.kind = "divider"
            out.text = text
            out.symbol = AgentRowText.dividerSymbol(item.payload.divider)
        case .notice(let item):
            out.kind = "notice"
            out.text = AgentRowText.notice(item)
        case let .files(_, files, diff):
            let open = tab.expanded.contains(row.id)
            out.kind = "files"
            out.count = files.count
            out.add = files.reduce(0) { $0 + ($1.add ?? 0) }
            out.del = files.reduce(0) { $0 + ($1.del ?? 0) }
            out.open = open
            if open {
                out.changes = files.map { AgentChange(path: $0.path, name: AgentPresentation.shortPath($0.path, cwd: cwd), kind: $0.kind, add: $0.add ?? 0, del: $0.del ?? 0) }
                if let diff, !diff.isEmpty {
                    let all = UnifiedPatch.shown(diff)
                    out.diff = all.prefix(maxDiffLines).map { AgentDiffLine(k: $0.kind, t: $0.content) }
                    out.more = all.count > maxDiffLines ? all.count - maxDiffLines : nil
                }
            }
        case let .live(action, thought):
            out.kind = "live"
            out.action = action.map { a in
                AgentAction(label: a.label, itemId: a.item.itemId, since: a.item.startedAt,
                            elapsed: a.item.startedAt == nil ? a.elapsedMs.map(AgentPresentation.formatElapsed) : nil,
                            command: a.item.type == "command_execution" || a.item.type == "background_task")
            }
            out.thought = thought.flatMap { $0.lines.isEmpty ? nil : AgentThought(lines: $0.lines, live: $0.live, since: $0.startedAt) }
        case let .working(since, _, hint):
            out.kind = "working"
            out.since = since
            out.hint = hint
        case let .waiting(since, tasks):
            out.kind = "waiting"
            out.since = since > 0 ? since : nil
            out.text = AgentPresentation.waitingTitle(tasks.count)
            out.chips = AgentPresentation.backgroundChips(tasks)
        case .importing(let p):
            out.kind = "importing"
            out.text = AgentPresentation.importLabel(p)
            out.failure = p.error != nil
            out.fraction = p.fraction
        case let .earlier(_, items):
            let open = tab.expanded.contains(row.id)
            out.kind = "earlier"
            out.count = items.count
            out.open = open
            if open {
                out.steps = items.map { it in
                    it.type == "assistant_message" || it.type == "user_message"
                        ? AgentStep(id: it.itemId, message: it.payload.text ?? "")
                        : step(it, cwd: cwd, tab: tab, model: model)
                }
            }
        case let .external(_, label, count):
            out.kind = "divider"
            out.text = AgentRowText.externalRow(label: label, count: count)
            out.symbol = "rectangle.portrait.and.arrow.right"
        }
        return out
    }

    private static func step(_ item: AgentThreadItem, cwd: String?, tab: AgentTab, model: AgentConversationModel) -> AgentStep {
        let d = AgentPresentation.describeItem(item, cwd: cwd)
        let p = item.payload
        var out = AgentStep(id: item.itemId)
        out.symbol = AgentStepFormat.symbol(item, d)
        out.failed = item.status == "failed"
        out.title = AgentStepFormat.title(item, d)
        out.target = d.target.isEmpty ? nil : d.target
        out.mono = d.mono
        out.sub = AgentStepFormat.subtitle(item)
        if let add = d.add, let del = d.del, add + del > 0 { out.add = add; out.del = del }
        out.active = item.isActive
        out.since = item.isActive && item.type != "reasoning" ? item.startedAt : nil
        out.output = item.type == "command_execution" || item.type == "background_task"
        if !item.isActive { out.images = pictures(AgentStepFormat.images([item]), tab) }
        guard !out.output, tab.expanded.contains(item.itemId) else { return out }
        out.open = true
        switch item.type {
        case "reasoning":
            out.thought = p.text ?? ""
        case "subagent":
            out.about = p.description
            let children = model.view.childItems(item.itemId)
            out.children = children.map { step($0, cwd: cwd, tab: tab, model: model) }
            if children.isEmpty, let o = p.output, !o.isEmpty { out.out = AgentAnsi.spans(String(o.prefix(8000))) }
            out.canStop = item.isActive
        case "hook":
            if let o = p.hookOutput, !o.isEmpty { out.out = AgentAnsi.spans(String(o.prefix(8000))) } else { out.note = L("No output") }
        case "system_notice":
            out.note = p.text ?? ""
        default:
            if let o = p.output, !o.isEmpty { out.out = AgentAnsi.spans(String(o.prefix(8000))) }
            else { out.note = item.isActive ? L("Running…") : L("No output") }
        }
        return out
    }
}

/// Keeps Kotlin's copy of one tab's rows up to date ("agent.rows:<tabId>").
@MainActor
final class AgentRowFeed {
    private struct Block: Encodable { var i: Int; var block: MdBlock }
    private struct Patch: Encodable { var id: String; var count: Int; var blocks: [Block]; var streaming: Bool }
    private struct Update: Encodable {
        var reset: Bool
        /// Every row's id, oldest first, when it changed.
        var order: [String]?
        var rows: [AgentRow]
        var patches: [Patch]
        /// Bumped to bring the conversation to its end (something was sent here).
        var jump: Int
    }

    private unowned let tab: AgentTab
    private var listening = false
    private var sent: [String: AgentRow] = [:]
    private var order: [String] = []
    private var jump = 0
    private var reset = true
    private var due = false
    private var generation = 0
    /// Rows as last built, by what they were built from.
    private var built: [String: (source: AgentTimelineRow, open: Bool, cwd: String?, row: AgentRow)] = [:]

    init(tab: AgentTab) { self.tab = tab }

    static func register() {
        struct Watch: Decodable { var tabId: String; var on: Bool }
        Bridge.action("agent.rows") { (p: Watch) in
            guard let tab = AgentTabs.shared.tabs[p.tabId] else { return }
            p.on ? tab.rows.listen() : tab.rows.stop()
        }
    }

    func listen() {
        listening = true
        clear()
    }

    func stop() {
        listening = false
        generation += 1
    }

    /// Another conversation (or none): start over.
    func clear() {
        sent = [:]
        order = []
        built = [:]
        reset = true
        generation += 1
        if listening { observe(generation) }
    }

    func jumpToEnd() {
        jump += 1
        if listening { observe(generation) }
    }

    private func observe(_ mine: Int) {
        guard listening, mine == generation else { return }
        let update = withObservationTracking { collect() } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.schedule(mine) }
        }
        if let update { Bridge.binary("agent.rows:\(tab.tabId)", (try? Bridge.encoder.encode(update)) ?? Data()) }
    }

    /// At most one send a frame.
    private func schedule(_ mine: Int) {
        guard !due, mine == generation else { return }
        due = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(16))
            due = false
            observe(generation)
        }
    }

    private var sentJump = 0

    private func collect() -> Update? {
        guard let model = tab.model else {
            guard reset else { return nil }
            reset = false
            return Update(reset: true, order: [], rows: [], patches: [], jump: jump)
        }
        let rows = model.rows
        let cwd = model.thread?.cwd
        let expanded = tab.expanded
        var changed: [AgentRow] = []
        var patches: [Patch] = []
        var next: [String: AgentRow] = [:]
        var ids: [String] = []
        ids.reserveCapacity(rows.count)
        for source in rows {
            ids.append(source.id)
            let open = expanded.contains(source.id)
            let row: AgentRow
            // An open group's steps can change without its row changing (a subagent's children): always rebuilt.
            if let b = built[source.id], !open, !b.open, b.cwd == cwd, b.source == source {
                row = b.row
            } else {
                row = AgentRowBuilder.row(source, cwd: cwd, tab: tab, model: model)
                built[source.id] = (source, open, cwd, row)
            }
            next[source.id] = row
            guard let old = sent[source.id] else { changed.append(row); continue }
            if old == row { continue }
            if row.kind == "assistant", old.kind == "assistant", old.images == row.images, let a = old.blocks, let b = row.blocks {
                let blocks = b.enumerated().compactMap { i, block in i < a.count && a[i] == block ? nil : Block(i: i, block: block) }
                patches.append(Patch(id: row.id, count: b.count, blocks: blocks, streaming: row.streaming ?? false))
            } else {
                changed.append(row)
            }
        }
        if built.count > ids.count { built = built.filter { next[$0.key] != nil } }
        let reordered = reset || ids != order
        sent = next
        order = ids
        guard reset || reordered || !changed.isEmpty || !patches.isEmpty || jump != sentJump else { return nil }
        let update = Update(reset: reset, order: reordered ? ids : nil, rows: changed, patches: patches, jump: jump)
        reset = false
        sentJump = jump
        return update
    }
}
