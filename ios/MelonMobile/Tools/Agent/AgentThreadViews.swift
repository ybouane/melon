import SwiftUI
import MelonKit

// The agent conversation's rows and the status around the composer (docs/AGENT-SESSIONS.md §16), drawn from
// `AgentTimelineRow`s: work groups with their steps, live command output, subagents, tasks, plans, the Working row with
// its clock, banners with the handoff actions, the subagent bar and the queue.

/// "12s", ticking once a second (no re-render of anything else).
struct ElapsedText: View {
    var since: Double
    var prefix = ""
    var suffix = ""

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text(prefix + AgentPresentation.formatElapsed(ctx.date.timeIntervalSince1970 * 1000 - since) + suffix)
                .monospacedDigit()
        }
    }
}

/// A soft light sweep over text while the agent works (T3's shimmer); still under Reduce Motion.
struct Shimmer: ViewModifier {
    var active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: CGFloat = -1

    func body(content: Content) -> some View {
        if active && !reduceMotion {
            content
                .overlay {
                    GeometryReader { g in
                        LinearGradient(colors: [.clear, .white.opacity(0.55), .clear], startPoint: .leading, endPoint: .trailing)
                            .frame(width: g.size.width * 0.5)
                            .offset(x: phase * g.size.width * 1.5)
                    }
                    .mask(content)
                    .allowsHitTesting(false)
                }
                .onAppear { withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) { phase = 1 } }
        } else {
            content
        }
    }
}

// MARK: - Rows

/// One timeline row. Equatable on what it shows (the row and the folder paths are shortened against), so a streamed
/// frame redraws only the row it changed; the body never reads the thread itself.
struct AgentRowView: View, Equatable {
    let row: AgentTimelineRow
    let cwd: String?
    let model: AgentConversationModel
    var openOutput: (String) -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool { a.row == b.row && a.cwd == b.cwd }

    var body: some View {
        let _ = PerfProbe.body("Row")
        switch row.kind {
        case let .user(turn, text, _):
            UserBubble(turn: turn, raw: text, model: model, cwd: cwd)
        case let .steer(_, text, status, first):
            SteerBubble(raw: text, status: status, first: first, model: model, cwd: cwd)
        case let .assistant(item, text, streaming):
            VStack(alignment: .leading, spacing: 4) {
                MarkdownText(text)
                if streaming { TypingDots() }
                else {
                    // Image files the reply names ("the screenshot is at /tmp/after.png"): shown when they can be read.
                    let named = AgentImageRef.named(in: text).filter(AgentImageRef.drawable)
                    if !named.isEmpty {
                        AgentImageStrip(refs: named.map { AgentImageRef(path: $0) }, model: model, cwd: cwd, height: 140, hideMissing: true)
                            .padding(.top, 4)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
            .contextMenu {
                if !streaming {
                    Button(L("Copy"), systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                    if model.canFork {
                        Button(L("Fork from Here"), systemImage: "arrow.triangle.branch") { Task { await model.fork(atItemId: item.itemId) } }
                    }
                }
            }
        case let .work(_, items, summary, live, failed, tookMs, folded):
            WorkGroupView(items: items, summary: summary, live: live, failed: failed, tookMs: tookMs, folded: folded, cwd: cwd, model: model, openOutput: openOutput)
        case .todo(let item):
            TodoCard(steps: item.payload.steps, explanation: item.payload.explanation)
        case let .plan(item, request):
            let rid = request?.requestId ?? item.payload.requestId
            PlanCard(plan: AgentRowText.plan(item, request),
                     pending: rid != nil && AgentConversationModel.pending(request)) { build, askFirst, feedback in
                if let rid { Task { await model.reviewPlan(rid, build: build, askFirst: askFirst, feedback: feedback) } }
            }
        case let .approval(item, request):
            let a = AgentRowText.approval(item, request)
            ApprovalCard(tool: a.tool, summary: a.summary, reason: a.reason, pending: AgentConversationModel.pending(request)) { allow in
                if allow { Haptics.success() } else { Haptics.tap() }
                Task { await model.decide(a.requestId, allow: allow) }
            }
        case let .question(item, request):
            let q = AgentRowText.questions(item, request)
            QuestionCard(questions: q.questions, pending: q.pending, answers: q.answers, skipped: q.skipped) { answers in
                Task { await model.answer(q.requestId, answers: answers) }
            }
        case let .divider(item, text):
            DividerRow(text: text, symbol: AgentRowText.dividerSymbol(item.payload.divider))
        case .notice(let item):
            Label(AgentRowText.notice(item), systemImage: "exclamationmark.triangle.fill")
                .font(.callout).foregroundStyle(.red)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(.red.opacity(0.08), in: .rect(cornerRadius: 14, style: .continuous))
        case let .files(_, files, diff):
            FilesRow(files: files, diff: diff, cwd: cwd)
        case let .live(action, thought):
            LiveRow(action: action, thought: thought, openOutput: openOutput)
        case let .working(since, _, hint):
            WorkingRow(since: since, hint: hint)
        case let .waiting(since, tasks):
            BackgroundWaitLine(background: AgentBackground(tasks: tasks, since: since))
                .font(.callout.weight(.medium)).foregroundStyle(.secondary)
        case .importing(let p):
            VStack(alignment: .leading, spacing: 6) {
                Label(AgentPresentation.importLabel(p), systemImage: p.error == nil ? "square.and.arrow.down" : "exclamationmark.triangle")
                    .font(.footnote.weight(.medium)).foregroundStyle(p.error == nil ? Color.secondary : Color.orange)
                if p.error == nil {
                    if let f = p.fraction { ProgressView(value: f).tint(.accentColor) } else { ProgressView().progressViewStyle(.linear) }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 14, style: .continuous))
        case let .earlier(_, items):
            EarlierAttempt(items: items, cwd: cwd, model: model, openOutput: openOutput)
        case let .external(_, label, count):
            DividerRow(text: AgentRowText.externalRow(label: label, count: count), symbol: "rectangle.portrait.and.arrow.right")
        }
    }
}

/// A message steered into the running turn, where the agent read it: a smaller bubble with a "Steered" label.
struct SteerBubble: View {
    let raw: String
    let status: String
    let first: Bool
    let model: AgentConversationModel
    let cwd: String?

    var body: some View {
        let (text, files) = EntryHelpers.splitAttachments(raw)
        let pictures = files.filter { $0.image && AgentImageRef.drawable($0.path) }.map { AgentImageRef(path: $0.path) }
        HStack {
            Spacer(minLength: 64)
            VStack(alignment: .trailing, spacing: 4) {
                if first {
                    Label(AgentRowText.steerLabel(status), systemImage: "arrow.up.forward.circle")
                        .font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                }
                if !text.isEmpty {
                    Text((try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text))
                        .font(.callout)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(Color.accentColor.opacity(0.14), in: .rect(cornerRadius: 16, style: .continuous))
                        .textSelection(.enabled)
                        .modifier(ContentDirection(of: text))
                }
                if !pictures.isEmpty { AgentImageStrip(refs: pictures, model: model, cwd: cwd, height: 90, trailing: true) }
                ForEach(files.filter { !($0.image && AgentImageRef.drawable($0.path)) }, id: \.path) { f in
                    Label((f.path as NSString).lastPathComponent, systemImage: f.image ? "photo" : "doc")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("You steered: {text}", ["text": text]))
    }
}

private struct UserBubble: View {
    let turn: AgentTurn
    let raw: String
    let model: AgentConversationModel
    let cwd: String?

    var body: some View {
        let (text, files) = EntryHelpers.splitAttachments(raw)
        let pictures = files.filter { $0.image && AgentImageRef.drawable($0.path) }.map { AgentImageRef(path: $0.path) }
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                if let badge = AgentRowText.userBadge(turn) {
                    Label(badge.text, systemImage: badge.symbol).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                }
                if !text.isEmpty {
                    Text((try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text))
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(Color.accentColor.opacity(turn.origin == "external" ? 0.1 : 0.22), in: .rect(cornerRadius: 18, style: .continuous))
                        .textSelection(.enabled)
                        .modifier(ContentDirection(of: text))
                }
                if !pictures.isEmpty { AgentImageStrip(refs: pictures, model: model, cwd: cwd, height: 150, trailing: true) }
                ForEach(files.filter { !($0.image && AgentImageRef.drawable($0.path)) }, id: \.path) { f in
                    Label(EntryHelpers.attachmentName(f.path), systemImage: f.image ? "photo" : "doc")
                        .font(.caption).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(.quaternary.opacity(0.5), in: .capsule)
                }
                ForEach(turn.steers, id: \.uuid) { s in
                    HStack(spacing: 6) {
                        Image(systemName: s.status == "unread" ? "arrow.turn.down.right" : "arrow.up.forward.circle")
                        Text(s.text).lineLimit(2)
                        Text(AgentRowText.steerChipLabel(s.status))
                            .foregroundStyle(.tertiary)
                    }
                    .font(.caption).foregroundStyle(.secondary)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.quaternary.opacity(0.4), in: .capsule)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(L("You: {text}{value}", ["text": text, "value": files.isEmpty ? "" : LN(files.count, ", {count} attached", ", {count} attached")]))
    }
}

/// An earlier branch of a turn (rewound or rewritten outside Melon), folded behind "Earlier attempt".
private struct EarlierAttempt: View {
    let items: [AgentThreadItem]
    let cwd: String?
    let model: AgentConversationModel
    var openOutput: (String) -> Void
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "clock.arrow.circlepath").foregroundStyle(.tertiary).frame(width: 18)
                    Text(L("Earlier attempt")).font(.callout).foregroundStyle(.secondary)
                    Text(LN(items.count, "{count} step", "{count} steps")).font(.caption).foregroundStyle(.tertiary)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary).rotationEffect(.degrees(open ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? L("Expanded") : L("Collapsed"))
            if open {
                ForEach(items) { it in
                    if it.type == "assistant_message" || it.type == "user_message" {
                        Text(it.payload.text ?? "").font(.callout).foregroundStyle(.secondary).lineLimit(6)
                    } else {
                        StepRow(item: it, cwd: cwd, model: model, openOutput: openOutput)
                    }
                }
                .opacity(0.75)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.quaternary, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
    }
}

/// A run of work: one summary line (with a spinner while it runs) that expands to its steps on a tap. Folded by
/// default, also while the agent works; a group opened or closed by hand stays that way across updates.
private struct WorkGroupView: View {
    let items: [AgentThreadItem]
    let summary: String
    let live: Bool
    let failed: Int
    let tookMs: Double?
    let folded: Bool
    let cwd: String?
    let model: AgentConversationModel
    var openOutput: (String) -> Void
    @State private var open = false

    var body: some View {
        let isOpen = open
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { open = !isOpen }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: failed > 0 ? "exclamationmark.triangle" : (folded ? "checkmark.circle" : "square.stack.3d.up"))
                        .foregroundStyle(failed > 0 ? .orange : .secondary).frame(width: 18)
                    Text(summary).font(.callout.weight(.medium)).lineLimit(2).multilineTextAlignment(.leading)
                        .modifier(Shimmer(active: live))
                    Spacer(minLength: 4)
                    if let tookMs { Text(AgentPresentation.formatElapsed(tookMs)).font(.caption).monospacedDigit().foregroundStyle(.secondary) }
                    if live { ProgressView().controlSize(.mini) }
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(summary)
            .accessibilityValue(isOpen ? L("Expanded") : L("Collapsed"))
            .accessibilityHint(tookMs.map { L("Worked for {value}", ["value": AgentPresentation.formatElapsed($0)]) } ?? "")
            if isOpen {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(items) { it in StepRow(item: it, cwd: cwd, model: model, openOutput: openOutput) }
                }
                .transition(.opacity)
            } else if !live {
                // Folded, it still shows the images its steps looked at or made (a screenshot read, a chart written).
                let refs = AgentStepFormat.images(items)
                if !refs.isEmpty { AgentImageStrip(refs: refs, model: model, cwd: cwd, height: 96).padding(.leading, 26) }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 14, style: .continuous))
    }
}

/// One step of a work group: what it did, its status, and its detail on tap (command output, a subagent's work, a thought).
private struct StepRow: View {
    let item: AgentThreadItem
    let cwd: String?
    let model: AgentConversationModel
    var openOutput: (String) -> Void
    @State private var open = false

    var body: some View {
        let d = AgentPresentation.describeItem(item, cwd: cwd)
        VStack(alignment: .leading, spacing: 6) {
            Button(action: tap) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: AgentStepFormat.symbol(item, d)).foregroundStyle(item.status == "failed" ? .red : .secondary).frame(width: 18)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            Text(AgentStepFormat.title(item, d)).font(.callout)
                            if !d.target.isEmpty {
                                Text(d.target).font(d.mono ? .caption.monospaced() : .callout).foregroundStyle(.secondary)
                                    .lineLimit(1).truncationMode(.middle)
                            }
                        }
                        if let sub = AgentStepFormat.subtitle(item) { Text(sub).font(.caption).foregroundStyle(.tertiary).lineLimit(2) }
                    }
                    Spacer(minLength: 4)
                    if let add = d.add, let del = d.del, add + del > 0 {
                        Text("+\(add)").foregroundStyle(.green).font(.caption.monospacedDigit())
                        Text("−\(del)").foregroundStyle(.red).font(.caption.monospacedDigit())
                    }
                    trailing
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if !item.isActive {
                let refs = AgentStepFormat.images([item])
                if !refs.isEmpty { AgentImageStrip(refs: refs, model: model, cwd: cwd, height: 120).padding(.leading, 26) }
            }
            if open { detail.padding(.leading, 26) }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private var trailing: some View {
        if item.isActive {
            if let since = item.startedAt, item.type != "reasoning" { ElapsedText(since: since).font(.caption).foregroundStyle(.secondary) }
            ProgressView().controlSize(.mini)
        } else if item.status == "failed" {
            Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.red)
        }
        if item.type == "command_execution" || item.type == "background_task" {
            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary)
        }
    }

    private func tap() {
        if item.type == "command_execution" || item.type == "background_task" { openOutput(item.itemId); return }
        withAnimation(.snappy) { open.toggle() }
    }

    @ViewBuilder private var detail: some View {
        let p = item.payload
        switch item.type {
        case "reasoning":
            Text(p.text ?? "").font(.callout.italic()).foregroundStyle(.secondary).textSelection(.enabled)
        case "subagent":
            VStack(alignment: .leading, spacing: 4) {
                if let desc = p.description { Text(desc).font(.caption).foregroundStyle(.secondary) }
                let children = model.view.childItems(item.itemId)
                ForEach(children) { c in StepRow(item: c, cwd: cwd, model: model, openOutput: openOutput) }
                if children.isEmpty, let out = p.output, !out.isEmpty { OutputPreview(text: out) }
                if item.isActive {
                    Button(L("Stop Subagent"), role: .destructive) { Task { await model.stopTask(item.itemId) } }
                        .font(.caption.weight(.medium)).buttonStyle(.borderless)
                }
            }
        case "hook":
            if let out = p.hookOutput, !out.isEmpty { OutputPreview(text: out) } else { Text(L("No output")).font(.caption).foregroundStyle(.secondary) }
        case "system_notice":
            Text(p.text ?? "").font(.caption).foregroundStyle(.secondary)
        default:
            if let out = p.output, !out.isEmpty { OutputPreview(text: out) }
            else { Text(item.isActive ? L("Running…") : L("No output")).font(.caption).foregroundStyle(.secondary) }
        }
    }
}

private struct OutputPreview: View {
    var text: String
    var body: some View {
        ScrollView(.horizontal) {
            Text(AnsiText.attributed(String(text.prefix(8000)))).font(.system(.caption, design: .monospaced)).fixedSize().textSelection(.enabled)
        }
        .frame(maxHeight: 220)
    }
}

/// "Tasks 2/5 · Return 429" with a bar; expands to the checklist.
private struct TodoCard: View {
    var steps: [AgentTodoStep]
    var explanation: String?
    @State private var open = false

    var body: some View {
        let s = AgentPresentation.todoSummary(steps)
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Image(systemName: "checklist").foregroundStyle(.secondary).frame(width: 18)
                        Text(L("Tasks {done}/{total}", ["done": s.done, "total": s.total])).font(.callout.weight(.medium)).monospacedDigit()
                        if let c = s.current { Text(c).font(.callout).foregroundStyle(.secondary).lineLimit(1) }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary).rotationEffect(.degrees(open ? 90 : 0))
                    }
                    ProgressView(value: Double(s.done), total: Double(max(s.total, 1))).tint(.accentColor)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Tasks, {done} of {total} done{value}", ["done": s.done, "total": s.total, "value": s.current.map { L(", now: {step}", ["step": $0]) } ?? ""]))
            if open {
                if let e = explanation, !e.isEmpty { Text(e).font(.caption).foregroundStyle(.secondary) }
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: step.status == "completed" ? "checkmark.circle.fill" : (step.status == "in_progress" ? "circle.dotted.circle" : "circle"))
                            .foregroundStyle(step.status == "completed" ? .green : (step.status == "in_progress" ? Color.accentColor : .secondary))
                        Text(step.text).strikethrough(step.status == "completed", color: .secondary)
                            .foregroundStyle(step.status == "completed" ? .secondary : .primary)
                    }
                    .font(.callout)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 14, style: .continuous))
    }
}

/// A proposed plan, with plan mode's hand-off when it waits for you: Build, Build (ask first), or Keep planning.
private struct PlanCard: View {
    var plan: String
    var pending: Bool
    var decide: (_ build: Bool, _ askFirst: Bool, _ feedback: String?) -> Void
    @State private var revising = false
    @State private var feedback = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(L("Plan"), systemImage: "list.bullet.clipboard").font(.subheadline.weight(.semibold)).foregroundStyle(Color.accentColor)
            MarkdownText(plan)
            if pending {
                if revising {
                    TextField(L("What should change?"), text: $feedback, axis: .vertical).textFieldStyle(.roundedBorder)
                }
                AdaptiveStack(spacing: 8) {
                    Button(revising ? L("Send Feedback") : L("Keep Planning")) {
                        if revising { decide(false, false, feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : feedback) } else { revising = true }
                    }
                    .buttonStyle(.glass)
                    Button(L("Build, Ask First")) { decide(true, true, nil) }.buttonStyle(.glass)
                    Button(L("Build")) { decide(true, false, nil) }.buttonStyle(.glassProminent)
                }
                .controlSize(.regular)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(pending ? Color.accentColor.opacity(0.15) : nil), in: .rect(cornerRadius: 18, style: .continuous))
    }
}

private struct DividerRow: View {
    var text: String
    var symbol: String

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(.quaternary).frame(minWidth: 12, maxHeight: 1)
            Label(text, systemImage: symbol).font(.caption).foregroundStyle(.secondary).lineLimit(3).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true).layoutPriority(1)
            Rectangle().fill(.quaternary).frame(minWidth: 12, maxHeight: 1)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

private struct FilesRow: View {
    var files: [AgentFileChange]
    var diff: String?
    var cwd: String?
    @State private var open = false
    @Environment(\.openURL) private var openURL
    /// One diff line's height (DiffLines: 12pt monospaced caption plus 2pt padding), scaled with Dynamic Type.
    @ScaledMetric(relativeTo: .caption) private var lineHeight: CGFloat = 16.5
    private static let maxLines = 800

    var body: some View {
        let add = files.reduce(0) { $0 + ($1.add ?? 0) }, del = files.reduce(0) { $0 + ($1.del ?? 0) }
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "plusminus").foregroundStyle(.secondary).frame(width: 18)
                    Text(LN(files.count, "{count} file changed", "{count} files changed")).font(.callout.weight(.medium))
                    Text("+\(add)").foregroundStyle(.green).font(.caption.monospacedDigit())
                    Text("−\(del)").foregroundStyle(.red).font(.caption.monospacedDigit())
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary).rotationEffect(.degrees(open ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if open {
                ForEach(files, id: \.path) { f in
                    // A changed file opens in Melon's file view, as on the desktop (a deleted one is gone).
                    Button {
                        if f.kind != "delete", let url = AgentFileLink.url(forPath: f.path) { openURL(url) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: f.kind == "create" ? "doc.badge.plus" : f.kind == "delete" ? "trash" : "doc").foregroundStyle(.secondary)
                            Text(AgentPresentation.shortPath(f.path, cwd: cwd)).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle)
                                .foregroundStyle(f.kind == "delete" ? Color.secondary : Color.accentColor)
                            Spacer(minLength: 4)
                            Text("+\(f.add ?? 0)").foregroundStyle(.green)
                            Text("−\(f.del ?? 0)").foregroundStyle(.red)
                        }
                        .font(.caption.monospacedDigit())
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(f.kind == "delete")
                }
                if let diff, !diff.isEmpty {
                    // Its own box: as tall as the diff up to 360pt, scrolling both ways inside and clipped, so a long
                    // diff never spills over the file list or the rest of the conversation. A very long one is cut.
                    let all = UnifiedPatch.shown(diff)
                    let shown = Array(all.prefix(Self.maxLines))
                    ScrollView([.horizontal, .vertical]) {
                        VStack(alignment: .leading, spacing: 0) {
                            DiffLines(lines: shown)
                            if all.count > shown.count {
                                Text(LN(all.count - shown.count, "{count} more line", "{count} more lines"))
                                    .font(.caption).foregroundStyle(.secondary).padding(8)
                            }
                        }
                    }
                    .frame(height: min(360, CGFloat(shown.count + (all.count > shown.count ? 2 : 0)) * lineHeight + 4))
                    .clipShape(.rect(cornerRadius: 8, style: .continuous))
                    .background(.background.opacity(0.4), in: .rect(cornerRadius: 8, style: .continuous))
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 14, style: .continuous))
    }
}

/// What the agent is doing right now: the running action with its clock, and the latest thought's last lines.
private struct LiveRow: View {
    var action: AgentTimelineRow.LiveAction?
    var thought: AgentTimelineRow.LiveThought?
    var openOutput: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let action {
                Button {
                    if action.item.type == "command_execution" || action.item.type == "background_task" { openOutput(action.item.itemId) }
                } label: {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        Text(action.label).font(.callout.weight(.medium)).lineLimit(1).truncationMode(.middle).modifier(Shimmer(active: true))
                        Spacer(minLength: 4)
                        if let ms = action.elapsedMs, action.item.startedAt == nil {
                            Text(AgentPresentation.formatElapsed(ms)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                        } else if let since = action.item.startedAt {
                            ElapsedText(since: since).font(.caption).foregroundStyle(.secondary)
                        }
                        if action.item.type == "command_execution" { Image(systemName: "text.alignleft").font(.caption).foregroundStyle(.secondary) }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityHint(action.item.type == "command_execution" ? L("Shows the command's output") : "")
            }
            if let thought, !thought.lines.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Image(systemName: "brain").font(.caption)
                        if thought.live, let since = thought.startedAt { ElapsedText(since: since, prefix: L("Thinking · ")).font(.caption) }
                        else { Text(thought.live ? L("Thinking") : L("Thought")).font(.caption) }
                    }
                    .foregroundStyle(.secondary)
                    ForEach(Array(thought.lines.enumerated()), id: \.offset) { i, line in
                        Text(line).font(.caption.italic()).foregroundStyle(.secondary).lineLimit(2)
                            .opacity(0.55 + 0.45 * Double(i + 1) / Double(thought.lines.count))
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .leading) { Capsule().fill(Color.accentColor.opacity(0.6)).frame(width: 3).padding(.vertical, 6) }
    }
}

/// "Working for 1m 05s · Compacting context".
private struct WorkingRow: View {
    var since: Double?
    var hint: String?

    var body: some View {
        HStack(spacing: 8) {
            WorkingDot()
            Group {
                if let since { ElapsedText(since: since, prefix: L("Working for "), suffix: hint.map { " · \($0)" } ?? "") }
                else { Text(L("Working") + (hint.map { " · \($0)" } ?? "")) }
            }
            .font(.callout.weight(.medium))
            .foregroundStyle(.secondary)
            .modifier(Shimmer(active: true))
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
    }
}

struct WorkingDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var on = false
    var body: some View {
        Circle().fill(Color.accentColor).frame(width: 8, height: 8)
            .scaleEffect(on && !reduceMotion ? 1.35 : 1).opacity(on && !reduceMotion ? 0.55 : 1)
            .onAppear { withAnimation(.easeInOut(duration: 0.8).repeatForever()) { on = true } }
            .accessibilityHidden(true)
    }
}

// MARK: - Around the composer

/// One banner: title, detail, and its actions (ownership handoff, retries, a held queue).
struct AgentBannerView: View {
    let banner: AgentBanner
    var perform: (AgentBanner.Action) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if banner.busy { ProgressView().controlSize(.mini) } else { Image(systemName: AgentRowText.bannerSymbol(banner.tone)).foregroundStyle(tint) }
                Text(banner.title).font(.subheadline.weight(.semibold)).lineLimit(2)
            }
            if let d = banner.detail {
                Text(d).font(banner.buttons.contains { if case .copyCommand = $0.action { true } else { false } } ? .caption.monospaced() : .caption)
                    .foregroundStyle(.secondary).textSelection(.enabled)
            }
            if !banner.buttons.isEmpty {
                WrapLayout(spacing: 6) {
                    ForEach(banner.buttons, id: \.label) { b in
                        if b.primary {
                            Button(b.label) { perform(b.action) }.font(.caption.weight(.semibold)).buttonStyle(.glassProminent).controlSize(.small)
                        } else {
                            Button(b.label) { perform(b.action) }.font(.caption.weight(.semibold)).buttonStyle(.glass).controlSize(.small)
                        }
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(tint.opacity(0.14)), in: .rect(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    private var tint: Color {
        switch banner.tone {
        case .accent: .accentColor
        case .warn: .orange
        case .danger: .red
        case .info: .secondary
        }
    }
}

/// Lays children out in rows, wrapping when a row is full.
struct WrapLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, maxX: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += rowH + spacing; rowH = 0 }
            x += size.width + spacing
            maxX = max(maxX, x - spacing)
            rowH = max(rowH, size.height)
        }
        return CGSize(width: min(maxX, width), height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowH: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += rowH + spacing; rowH = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowH = max(rowH, size.height)
        }
    }
}

/// Live subagents and background tasks above the composer, each with its clock and Stop.
struct SubagentBar: View {
    let items: [AgentThreadItem]
    var stop: ((String) -> Void)?

    var body: some View {
        if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(items) { it in
                        let p = it.payload
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text(p.subagentType ?? (it.type == "background_task" ? L("Background") : L("Subagent"))).font(.caption.weight(.semibold))
                            if let what = p.summary ?? p.description ?? p.lastTool {
                                Text(what).font(.caption).foregroundStyle(.secondary).lineLimit(1).frame(maxWidth: 160, alignment: .leading)
                            }
                            if let n = p.toolUses { Text(LN(n, "{count} tool", "{count} tools")).font(.caption2).foregroundStyle(.tertiary) }
                            if let since = it.startedAt { ElapsedText(since: since).font(.caption2).foregroundStyle(.tertiary) }
                            if let stop {
                                Button { stop(it.itemId) } label: { Image(systemName: "stop.fill").font(.caption2) }
                                    .buttonStyle(.plain).foregroundStyle(.red)
                                    .accessibilityLabel(L("Stop {subagentType}", ["subagentType": p.subagentType ?? "subagent"]))
                            }
                        }
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .glassEffect(.regular, in: .capsule)
                    }
                }
                .padding(.horizontal, 12)
            }
            .accessibilityLabel(L("Subagents"))
        }
    }
}

/// Queued messages: what gates each, and Edit, Steer now / Send now, Move, Remove.
struct QueueStrip: View {
    let model: AgentConversationModel
    @State private var editing: AgentTurn?
    @State private var editText = ""

    var body: some View {
        let queue = model.queue
        if !queue.isEmpty {
            VStack(spacing: 4) {
                ForEach(Array(queue.enumerated()), id: \.element.turnId) { i, q in
                    HStack(spacing: 8) {
                        Text(AgentPresentation.gateLabel(q, holder: model.thread?.availability?.holder?.label))
                            .font(.caption2.weight(.semibold)).foregroundStyle(q.gate == "external_free" ? Color.accentColor : .secondary)
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(.quaternary.opacity(0.6), in: .capsule)
                        Text(q.text).font(.footnote).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                        Menu {
                            if model.canEditQueue { Button(L("Edit…"), systemImage: "pencil") { editText = q.text; editing = q } }
                            if q.gate != "external_free" {
                                if model.isBusy { Button(L("Steer Now"), systemImage: "arrow.up.forward.circle") { Task { await model.steerNow(q.turnId) } } }
                                else if model.canEditQueue { Button(L("Send Now"), systemImage: "paperplane") { Task { await model.sendNow(q.turnId) } } }
                            }
                            if model.canEditQueue && queue.count > 1 {
                                Button(L("Move Up"), systemImage: "arrow.up") { Task { await model.moveQueued(q.turnId, by: -1) } }.disabled(i == 0)
                                Button(L("Move Down"), systemImage: "arrow.down") { Task { await model.moveQueued(q.turnId, by: 1) } }.disabled(i == queue.count - 1)
                            }
                            Button(L("Remove"), systemImage: "xmark", role: .destructive) { Task { await model.cancelQueued(q.turnId) } }
                        } label: {
                            Image(systemName: "ellipsis").font(.footnote.weight(.semibold)).frame(width: 30, height: 30).contentShape(.rect)
                        }
                        .accessibilityLabel(L("Queued message actions"))
                    }
                    .padding(.leading, 10).padding(.trailing, 2).padding(.vertical, 2)
                    .glassEffect(.regular, in: .rect(cornerRadius: 14, style: .continuous))
                }
            }
            .padding(.horizontal, 12)
            .alert(L("Edit Queued Message"), isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
                TextField(L("Message"), text: $editText)
                Button(L("Save")) {
                    let id = editing?.turnId, text = editText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let id, !text.isEmpty { Task { await model.editQueued(id, text: text) } }
                    editing = nil
                }
                Button(L("Cancel"), role: .cancel) { editing = nil }
            }
        }
    }
}

/// "Waiting on 2 background tasks · for 3m 05s" with the tasks by name under it (at most 4, then "+N more"): the turn
/// ended, but work the agent started still runs and it comes back when that finishes.
struct BackgroundWaitLine: View {
    let background: AgentBackground

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                let title = AgentPresentation.waitingTitle(background.tasks.count)
                if background.since > 0 {
                    ElapsedText(since: background.since, prefix: title + " · ").lineLimit(1)
                } else {
                    Text(title).lineLimit(1)
                }
            }
            WrapLayout(spacing: 4) {
                ForEach(Array(AgentPresentation.backgroundChips(background.tasks).enumerated()), id: \.offset) { _, name in
                    Text(name)
                        .font(.caption2.weight(.medium))
                        .lineLimit(1)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(.quaternary.opacity(0.6), in: .capsule)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The line over the composer: needs you, working with its clock, held elsewhere, or cut short (with Continue).
struct AgentStatusLine: View {
    let model: AgentConversationModel

    var body: some View {
        HStack(spacing: 6) {
            switch model.statusLine {
            case .needs(let text):
                Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
                Text(text).lineLimit(1)
            case let .working(since, hint):
                WorkingDot()
                if let since {
                    ElapsedText(since: since, prefix: L("Working for "), suffix: hint.map { " · \($0)" } ?? "").lineLimit(1)
                } else {
                    Text(L("Working") + (hint.map { " · \($0)" } ?? "")).lineLimit(1)
                }
            case .background(let bg):
                BackgroundWaitLine(background: bg)
            case let .now(external, text):
                Image(systemName: external ? "rectangle.portrait.and.arrow.right" : "gearshape.2").foregroundStyle(Color.accentColor)
                Text(text).lineLimit(1)
            case let .ended(text, failed, canContinue):
                Image(systemName: failed ? "exclamationmark.triangle.fill" : "stop.circle").foregroundStyle(failed ? .red : .secondary)
                Text(text).lineLimit(1)
                if canContinue {
                    Button(L("Continue")) { Task { await model.continueTurn() } }.font(.caption.weight(.semibold)).buttonStyle(.borderless)
                }
            case .none:
                EmptyView()
            }
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Command output

/// A command's output, live while it runs (ANSI colors kept), with its exit code and time, and Stop for background tasks.
struct CommandOutputSheet: View {
    let itemId: String
    let model: AgentConversationModel
    @State private var output: AgentCommandOutput?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let item = model.view.items[itemId]
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView([.vertical]) {
                    VStack(alignment: .leading, spacing: 12) {
                        if let item {
                            header(item)
                            let text = output?.text ?? item.payload.output ?? ""
                            ScrollView(.horizontal) {
                                Text(text.isEmpty ? AttributedString(item.isActive ? L("Waiting for output…") : L("No output")) : AnsiText.attributed(text))
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(text.isEmpty ? .secondary : .primary)
                                    .fixedSize()
                                    .textSelection(.enabled)
                                    .padding(12)
                            }
                            .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 12, style: .continuous))
                            if let bytes = item.payload.outputBytes, bytes > text.utf8.count {
                                Text(L("Showing the start and end of {size}.", ["size": L10n.bytes(Int64(bytes))]))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(16)
                }
                .onChange(of: output?.text) { proxy.scrollTo("end", anchor: .bottom) }
            }
            .navigationTitle(L("Command"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } }
                if let item, item.isActive, item.payload.background || item.type == "background_task", model.client.mode == .v2 {
                    ToolbarItem(placement: .destructiveAction) {
                        Button(L("Stop"), systemImage: "stop.fill", role: .destructive) { Task { await model.stopTask(itemId) } }
                    }
                }
                ToolbarItem(placement: .secondaryAction) {
                    Button(L("Copy Output"), systemImage: "doc.on.doc") { UIPasteboard.general.string = output?.text ?? item?.payload.output ?? "" }
                }
            }
        }
        .task {
            guard let item, output == nil else { return }
            let o = model.output(of: item)
            output = o
            await o.start()
        }
        .onDisappear { output?.stop() }
    }

    private func header(_ item: AgentThreadItem) -> some View {
        let p = item.payload
        return VStack(alignment: .leading, spacing: 6) {
            Text(p.command ?? AgentPresentation.describeItem(item).target).font(.callout.monospaced()).textSelection(.enabled)
            HStack(spacing: 8) {
                if item.isActive {
                    ProgressView().controlSize(.mini)
                    if let since = item.startedAt { ElapsedText(since: since, prefix: L("Running · ")) } else { Text(L("Running")) }
                } else {
                    if let c = p.exitCode {
                        Label(c == 0 ? L("Exit 0") : L("Exit {c}", ["c": c]), systemImage: c == 0 ? "checkmark.circle.fill" : "xmark.circle.fill")
                            .foregroundStyle(c == 0 ? .green : .red)
                    } else if item.status == "failed" {
                        Label(L("Failed"), systemImage: "xmark.circle.fill").foregroundStyle(.red)
                    } else if item.status == "interrupted" {
                        Label(L("Stopped"), systemImage: "stop.circle")
                    }
                    if let ms = p.durationMs { Text(AgentPresentation.formatElapsed(ms)).monospacedDigit() }
                }
                if let cwd = p.cwd { Text(cwd).lineLimit(1).truncationMode(.head) }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }
}

/// Terminal output (AnsiParser.swift) as an AttributedString.
enum AnsiText {
    static func attributed(_ s: String) -> AttributedString {
        var out = AttributedString()
        let palette: [Color] = [.primary, .red, .green, .orange, .blue, .purple, .cyan, .secondary]
        for span in AnsiParser.spans(s) {
            var a = AttributedString(span.text)
            switch span.color {
            case .basic(let n): a.foregroundColor = palette[n]
            case .rgb(let r, let g, let b): a.foregroundColor = Color(red: Double(r) / 255, green: Double(g) / 255, blue: Double(b) / 255)
            case nil: if span.dim { a.foregroundColor = .secondary }
            }
            if span.bold || span.italic {
                var font = Font.system(.caption, design: .monospaced)
                if span.bold { font = font.bold() }
                if span.italic { font = font.italic() }
                a.font = font
            }
            if span.underline { a.underlineStyle = .single }
            out += a
        }
        return out
    }
}
