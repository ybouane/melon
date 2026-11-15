import SwiftUI
import MelonKit

/// The agent run as a conversation: bubbles, collapsible tool work, approvals, a composer and Stop.
struct AgentToolView: View {
    let ctx: ToolContext

    var body: some View {
        if let runId = ctx.tab.content.agentRunId {
            AgentConversationView(model: AgentConversationModel(ctx: ctx, runId: runId))
        } else {
            StateView(symbol: "sparkles", title: "No Agent Run", message: "This agent tab hasn't started a conversation yet. Start it on \(ctx.computer).")
        }
    }
}

private struct AgentConversationView: View {
    @State var model: AgentConversationModel
    @State private var draft = ""
    @FocusState private var composerFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(model.entries) { entry in
                        EntryView(entry: entry, model: model)
                            .id(entry.id)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: model.entries.last) {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
        .overlay {
            if !model.loaded { ProgressView() }
            else if model.entries.isEmpty, let e = model.error {
                StateView(symbol: "sparkles", title: "Can't Load the Conversation", message: e, actionTitle: "Try Again") { Task { await model.start() } }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .task { await model.start() }
        .onDisappear { model.stop() }
    }

    // MARK: Composer

    private var composer: some View {
        VStack(spacing: 6) {
            StatusLine(state: model.state, lastTool: lastToolName)
            GlassEffectContainer(spacing: 8) {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField(model.isBusy ? "Queue a follow-up" : "Reply to the agent", text: $draft, axis: .vertical)
                        .lineLimit(1...6)
                        .focused($composerFocused)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22, style: .continuous))
                        .onKeyPress(.return, phases: .down) { press in
                            // Return sends on a hardware keyboard; Shift-Return makes a new line.
                            guard !press.modifiers.contains(.shift) else { return .ignored }
                            send(); return .handled
                        }
                    if model.isBusy && draft.isEmpty {
                        Button { Task { await model.interrupt() } } label: {
                            Image(systemName: "stop.fill").font(.body.weight(.bold)).frame(width: 46, height: 46)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.tint(.red.opacity(0.5)).interactive(), in: .circle)
                        .accessibilityLabel("Stop the agent")
                        .keyboardShortcut(".", modifiers: .command)
                    } else {
                        Button(action: send) {
                            Image(systemName: "arrow.up").font(.body.weight(.bold)).frame(width: 46, height: 46)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.tint(draft.isEmpty ? nil : Color.accentColor).interactive(), in: .circle)
                        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.sending)
                        .accessibilityLabel("Send")
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .padding(.top, 4)
    }

    private var lastToolName: String? {
        for e in model.entries.reversed() { if case .tool(_, let name, _, nil, _) = e.kind { return name } }
        return nil
    }

    private func send() {
        let text = draft
        draft = ""
        Task { await model.send(text) }
    }
}

private struct StatusLine: View {
    var state: String
    var lastTool: String?

    var body: some View {
        HStack(spacing: 6) {
            switch state {
            case "thinking":
                ProgressView().controlSize(.mini)
                Text("Thinking…")
            case "running":
                ProgressView().controlSize(.mini)
                Text(lastTool.map { "Running \($0)…" } ?? "Working…")
            case "waiting":
                Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
                Text("Waiting for you")
            case "error":
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                Text("Stopped with an error")
            default:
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

// MARK: - Entries

private struct EntryView: View {
    let entry: AgentConversationModel.Entry
    let model: AgentConversationModel

    var body: some View {
        switch entry.kind {
        case .user(let text):
            HStack {
                Spacer(minLength: 48)
                Text(text)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(Color.accentColor.opacity(0.22), in: .rect(cornerRadius: 18, style: .continuous))
                    .textSelection(.enabled)
            }
            .accessibilityLabel("You: \(text)")
        case .assistant(let text, let streaming):
            VStack(alignment: .leading, spacing: 4) {
                MarkdownText(text)
                if streaming { TypingDots() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .thinking(let text, let streaming):
            Collapsible(symbol: "brain", title: streaming ? "Thinking…" : "Thought", subtitle: nil, startsOpen: false) {
                Text(text).font(.callout.italic()).foregroundStyle(.secondary).textSelection(.enabled)
            }
        case .tool(_, let name, let summary, let result, let isError):
            Collapsible(symbol: isError ? "exclamationmark.triangle" : ToolGlyph.symbol(name), title: name,
                        subtitle: summary.isEmpty ? nil : summary, startsOpen: false, running: result == nil && model.isBusy, error: isError) {
                if let result, !result.isEmpty {
                    ScrollView(.horizontal) {
                        Text(result).font(.system(.caption, design: .monospaced)).fixedSize().textSelection(.enabled)
                    }
                    .frame(maxHeight: 260)
                } else {
                    Text(result == nil ? "Running…" : "No output").font(.caption).foregroundStyle(.secondary)
                }
            }
        case .permission(let requestId, let tool, let summary, let reason):
            ApprovalCard(tool: tool, summary: summary, reason: reason, pending: model.isPending(requestId)) { allow in
                Task { await model.decide(requestId, allow: allow) }
            }
        case .question(let requestId, let questions):
            QuestionCard(questions: questions, pending: model.isPending(requestId)) { answers in
                Task { await model.answer(requestId, answers: answers) }
            }
        case .diff(let patch):
            Collapsible(symbol: "plusminus", title: "Changes", subtitle: DiffStats(patch).text, startsOpen: true) {
                ScrollView(.horizontal) {
                    DiffLines(lines: DiffLines.parse(patch).filter { $0.kind != "meta" || $0.content.hasPrefix("+++") })
                }
                .frame(maxHeight: 360)
            }
        case .plan(let steps):
            VStack(alignment: .leading, spacing: 6) {
                Label("Plan", systemImage: "checklist").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(Array(steps.enumerated()), id: \.offset) { _, s in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: s.status == "completed" ? "checkmark.circle.fill" : (s.status == "in_progress" ? "circle.dotted.circle" : "circle"))
                            .foregroundStyle(s.status == "completed" ? .green : .secondary)
                        Text(s.text).strikethrough(s.status == "completed", color: .secondary)
                            .foregroundStyle(s.status == "completed" ? .secondary : .primary)
                    }
                    .font(.callout)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 14, style: .continuous))
        case .notice(let text):
            Text(text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
        }
    }
}

private struct DiffStats {
    var added = 0, removed = 0, files = 0
    init(_ patch: String) {
        for line in patch.split(separator: "\n") {
            if line.hasPrefix("+++") { files += 1 }
            else if line.hasPrefix("+") { added += 1 }
            else if line.hasPrefix("-"), !line.hasPrefix("---") { removed += 1 }
        }
    }
    var text: String { "\(max(files, 1)) file\(files == 1 ? "" : "s") · +\(added) −\(removed)" }
}

enum ToolGlyph {
    static func symbol(_ name: String) -> String {
        switch name.lowercased() {
        case "bash", "shell", "exec", "command": "terminal"
        case "read", "view", "cat": "doc.text"
        case "edit", "write", "multiedit", "apply_patch", "patch": "pencil"
        case "grep", "glob", "search", "find": "magnifyingglass"
        case "webfetch", "websearch", "fetch": "globe"
        case "task", "agent": "person.2"
        case "todowrite": "checklist"
        default: "wrench.and.screwdriver"
        }
    }
}

/// A one-line header that expands to its detail.
private struct Collapsible<Detail: View>: View {
    var symbol: String
    var title: String
    var subtitle: String?
    var startsOpen: Bool
    var running = false
    var error = false
    @ViewBuilder var detail: Detail
    @State private var open: Bool?

    var body: some View {
        let isOpen = open ?? startsOpen
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { open = !isOpen }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: symbol).foregroundStyle(error ? .red : .secondary).frame(width: 18)
                    Text(title).font(.callout.weight(.medium))
                    if let subtitle {
                        Text(subtitle).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: 4)
                    if running { ProgressView().controlSize(.mini) }
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            if isOpen {
                detail.transition(.opacity)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 14, style: .continuous))
    }
}

private struct ApprovalCard: View {
    var tool: String
    var summary: String
    var reason: String?
    var pending: Bool
    var decide: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("\(tool) needs your permission", systemImage: "hand.raised.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.orange)
            if !summary.isEmpty {
                Text(summary).font(.callout.monospaced()).lineLimit(6).textSelection(.enabled)
            }
            if let reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
            if pending {
                HStack(spacing: 10) {
                    Button("Deny", role: .destructive) { decide(false) }
                        .buttonStyle(.glass)
                        .frame(maxWidth: .infinity)
                    Button("Allow") { decide(true) }
                        .buttonStyle(.glassProminent)
                        .frame(maxWidth: .infinity)
                }
                .controlSize(.large)
            } else {
                Text("Answered").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .glassEffect(.regular.tint(pending ? .orange.opacity(0.18) : nil), in: .rect(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}

private struct QuestionCard: View {
    var questions: [AgentConversationModel.Question]
    var pending: Bool
    var submit: ([String: [String]]) -> Void
    @State private var picks: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(questions) { q in
                VStack(alignment: .leading, spacing: 8) {
                    if let h = q.header { Text(h.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
                    Text(q.text).font(.callout.weight(.medium))
                    ForEach(q.options, id: \.label) { o in
                        let on = picks[q.id, default: []].contains(o.label)
                        Button {
                            var set = picks[q.id, default: []]
                            if q.multiSelect { if on { set.remove(o.label) } else { set.insert(o.label) } } else { set = [o.label] }
                            picks[q.id] = set
                            if !q.multiSelect && questions.count == 1 { send() }
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: on ? "checkmark.circle.fill" : "circle").foregroundStyle(on ? Color.accentColor : .secondary)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(o.label)
                                    if let d = o.description { Text(d).font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer(minLength: 0)
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .disabled(!pending)
                    }
                    if q.allowOther, pending {
                        TextField("Other…", text: Binding(get: { other[q.id] ?? "" }, set: { other[q.id] = $0 }))
                            .textFieldStyle(.roundedBorder)
                    }
                }
            }
            if pending, questions.count > 1 || questions.contains(where: \.multiSelect) || !other.values.allSatisfy(\.isEmpty) {
                Button("Send Answers", action: send).buttonStyle(.glassProminent).frame(maxWidth: .infinity)
            } else if !pending {
                Text("Answered").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .glassEffect(.regular.tint(pending ? Color.accentColor.opacity(0.15) : nil), in: .rect(cornerRadius: 18, style: .continuous))
    }

    private func send() {
        var out: [String: [String]] = [:]
        for q in questions {
            var a = Array(picks[q.id, default: []])
            if let o = other[q.id]?.trimmingCharacters(in: .whitespacesAndNewlines), !o.isEmpty { a.append(o) }
            out[q.id] = a
        }
        submit(out)
    }
}

private struct TypingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        if reduceMotion {
            Text("…").foregroundStyle(.secondary)
        } else {
            TimelineView(.animation(minimumInterval: 0.3)) { t in
                let phase = Int(t.date.timeIntervalSinceReferenceDate / 0.3) % 3
                HStack(spacing: 4) {
                    ForEach(0..<3) { i in
                        Circle().fill(.secondary).frame(width: 6, height: 6).opacity(i == phase ? 1 : 0.35)
                    }
                }
            }
            .accessibilityLabel("Writing")
        }
    }
}
