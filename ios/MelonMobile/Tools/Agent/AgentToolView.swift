import SwiftUI
import MelonKit

/// The agent run as a conversation: bubbles, collapsible tool work, approvals, a composer and Stop. A tab without a run
/// (or after New Session) starts one here: model, reasoning effort, extended thinking and attachments, as on the desktop.
struct AgentToolView: View {
    let ctx: ToolContext
    @State private var runId: String?
    @State private var catalog: AgentCatalog

    init(ctx: ToolContext) {
        self.ctx = ctx
        _runId = State(initialValue: AgentTabRuns.run(for: ctx.tab.id) ?? ctx.tab.content.agentRunId)
        _catalog = State(initialValue: AgentCatalog(session: ctx.session, spaceId: ctx.spaceId))
    }

    var body: some View {
        Group {
            if let runId {
                AgentConversationView(model: AgentConversationModel(ctx: ctx, runId: runId), catalog: catalog)
                    .id(runId)
            } else {
                NewAgentSessionView(ctx: ctx, catalog: catalog) { id in
                    AgentTabRuns.set(id, for: ctx.tab.id)
                    runId = id
                }
            }
        }
        .toolbar {
            if runId != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New Session", systemImage: "square.and.pencil") { runId = nil }
                }
            }
        }
        .task { await catalog.load() }
    }
}

/// The run a tab shows when the phone started a new session in it (the desktop's tab keeps its own).
enum AgentTabRuns {
    private static let key = "melon.agentTabRuns"
    static func run(for tabId: String) -> String? { (UserDefaults.standard.dictionary(forKey: key) as? [String: String])?[tabId] }
    static func set(_ runId: String, for tabId: String) {
        var all = (UserDefaults.standard.dictionary(forKey: key) as? [String: String]) ?? [:]
        all[tabId] = runId
        UserDefaults.standard.set(all, forKey: key)
    }
}

/// Starts a session on the Space's computer.
private struct NewAgentSessionView: View {
    let ctx: ToolContext
    let catalog: AgentCatalog
    let started: (String) -> Void
    @AppStorage("agent.model") private var storedModel = ""
    @AppStorage("agent.effort") private var effort = "high"
    @AppStorage("agent.thinking") private var thinking = true
    @State private var prompt = ""
    @State private var attachments: [AgentAttachment] = []
    @State private var error: String?
    @State private var starting = false
    @FocusState private var focused: Bool

    private var modelId: String? {
        if let m = catalog.model(id: storedModel), catalog.provider(of: m.id)?.available ?? false { return m.id }
        return catalog.providers.first(where: \.available)?.models.first(where: { $0.available && !$0.hidden })?.id
            ?? (storedModel.isEmpty ? nil : storedModel)
    }

    var body: some View {
        let caps = AgentCatalog.caps(for: catalog.model(id: modelId))
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 4) {
                    Label("New Agent", systemImage: "sparkles").font(.title2.weight(.semibold))
                    Text("Runs on \(ctx.computer), in this Space's folder.").font(.subheadline).foregroundStyle(.secondary)
                }
                VStack(spacing: 0) {
                    row("Model") {
                        Menu {
                            AgentModelMenuItems(catalog: catalog, selected: modelId) { storedModel = $0.id }
                        } label: {
                            HStack(spacing: 4) {
                                if catalog.loading && catalog.providers.isEmpty { ProgressView().controlSize(.small) }
                                Text(catalog.loading && catalog.providers.isEmpty ? "Finding models…" : catalog.label(for: modelId))
                                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
                            }
                        }
                        .accessibilityLabel("Model, \(catalog.label(for: modelId))")
                    }
                    Divider().padding(.leading, 14)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Reasoning Effort").font(.subheadline)
                        Picker("Reasoning Effort", selection: Binding(get: { caps.efforts.contains(effort) ? effort : caps.efforts.last ?? "high" },
                                                                      set: { effort = $0 })) {
                            ForEach(caps.efforts, id: \.self) { Text(AgentCatalog.effortTitle($0)).tag($0) }
                        }
                        .pickerStyle(.segmented)
                    }
                    .padding(14)
                    if caps.thinking {
                        Divider().padding(.leading, 14)
                        Toggle("Extended Thinking", isOn: $thinking).padding(14)
                    }
                }
                .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
                if let p = catalog.provider(of: modelId), !p.available {
                    Label("\(p.label) isn't installed on \(ctx.computer). Install it there to use it.", systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if let e = error ?? catalog.error {
                    Label(e, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
            }
            .padding(16)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            AgentComposerBar(text: $prompt, attachments: $attachments, error: $error, placeholder: "Ask the agent to…",
                             busy: false, sending: starting, focused: $focused, send: start, stop: nil)
        }
        .onAppear { focused = true }
    }

    private func row(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        HStack {
            Text(title).font(.subheadline)
            Spacer()
            content()
        }
        .padding(14)
    }

    private func start() {
        guard let modelId, !starting else { return }
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !attachments.isEmpty else { return }
        let caps = AgentCatalog.caps(for: catalog.model(id: modelId))
        let level = caps.efforts.contains(effort) ? effort : caps.efforts.last ?? "high"
        starting = true
        error = nil
        Task {
            defer { starting = false }
            do {
                let message = try await AgentAttachment.message(text, with: attachments, session: ctx.session, spaceId: ctx.spaceId)
                var extra: [String: JSON] = ["permissionMode": "auto", "effort": .string(level)]
                if caps.thinking { extra["thinking"] = .bool(thinking) }
                let run = try await ctx.session.call("agents.start", [
                    "spaceId": .string(ctx.spaceId), "model": .string(modelId),
                    "request": ["cwd": ".", "prompt": .string(message), "extra": .object(extra)],
                ])
                guard let id = run["id"]?.string else { throw MelonKitError.server(code: "agent", message: "The agent didn't start.") }
                attachments = []
                prompt = ""
                started(id)
            } catch {
                self.error = "Couldn't start the session: \(error.localizedDescription)"
            }
        }
    }
}

/// The composer row shared by a new session and a conversation: attachments above, the paperclip, the field, and Send
/// (Stop while the agent works and nothing is typed).
private struct AgentComposerBar: View {
    @Binding var text: String
    @Binding var attachments: [AgentAttachment]
    @Binding var error: String?
    var placeholder: String
    var busy: Bool
    var sending: Bool
    var focused: FocusState<Bool>.Binding
    var send: () -> Void
    var stop: (() -> Void)?

    private var canSend: Bool { !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty) && !sending }

    var body: some View {
        VStack(spacing: 4) {
            AttachmentStrip(attachments: $attachments)
            GlassEffectContainer(spacing: 8) {
                HStack(alignment: .bottom, spacing: 8) {
                    AttachButton(attachments: $attachments, error: $error)
                    TextField(placeholder, text: $text, axis: .vertical)
                        .lineLimit(1...6)
                        .focused(focused)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22, style: .continuous))
                        .onKeyPress(.return, phases: .down) { press in
                            // Return sends on a hardware keyboard; Shift-Return makes a new line.
                            guard !press.modifiers.contains(.shift) else { return .ignored }
                            send(); return .handled
                        }
                    if let stop, busy && text.isEmpty && attachments.isEmpty {
                        Button(action: stop) {
                            Image(systemName: "stop.fill").font(.body.weight(.bold)).frame(width: 46, height: 46)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.tint(.red.opacity(0.5)).interactive(), in: .circle)
                        .accessibilityLabel("Stop the agent")
                        .keyboardShortcut(".", modifiers: .command)
                    } else {
                        Button(action: send) {
                            Group {
                                if sending { ProgressView() } else { Image(systemName: "arrow.up").font(.body.weight(.bold)) }
                            }
                            .frame(width: 46, height: 46)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.tint(canSend ? Color.accentColor : nil).interactive(), in: .circle)
                        .disabled(!canSend)
                        .accessibilityLabel("Send")
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .padding(.top, 4)
    }
}

private struct AgentConversationView: View {
    @State var model: AgentConversationModel
    let catalog: AgentCatalog
    @State private var draft = ""
    @State private var attachments: [AgentAttachment] = []
    @State private var attachError: String?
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
            HStack(spacing: 8) {
                StatusLine(state: model.state, lastTool: lastToolName)
                Spacer(minLength: 0)
                modelChip
            }
            .padding(.horizontal, 12)
            if let e = attachError {
                Label(e, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
            }
            AgentComposerBar(text: $draft, attachments: $attachments, error: $attachError,
                             placeholder: model.isBusy ? "Queue a follow-up" : "Reply to the agent",
                             busy: model.isBusy, sending: model.sending, focused: $composerFocused, send: send,
                             stop: { Task { await model.interrupt() } })
        }
        .padding(.top, 4)
    }

    /// The session's model and reasoning effort; a change applies from the next turn on.
    private var modelChip: some View {
        let caps = AgentCatalog.caps(for: catalog.model(id: model.modelId))
        let level = model.effort.flatMap { caps.efforts.contains($0) ? $0 : nil } ?? caps.efforts.last ?? "high"
        return Menu {
            AgentModelMenuItems(catalog: catalog, selected: model.modelId, onlyProvider: model.conversation.run?.adapter) { m in Task { await model.setModel(m.id) } }
            Section("Reasoning Effort") {
                Picker("Reasoning Effort", selection: Binding(get: { level }, set: { e in Task { await model.setEffort(e) } })) {
                    ForEach(caps.efforts, id: \.self) { Text(AgentCatalog.effortTitle($0)).tag($0) }
                }
                .pickerStyle(.inline)
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "cpu").font(.caption2)
                Text("\(catalog.label(for: model.modelId)) · \(AgentCatalog.effortTitle(level))").lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .bold))
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .frame(height: 28)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityLabel("Model, \(catalog.label(for: model.modelId))")
        .accessibilityHint("Changes the model from the next turn")
    }

    private var lastToolName: String? {
        for e in model.entries.reversed() { if case .tool(_, let name, _, nil, _) = e.kind { return name } }
        return nil
    }

    private func send() {
        let text = draft
        let files = attachments
        guard !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) else { return }
        draft = ""
        attachments = []
        attachError = nil
        Task { await model.send(text, attachments: files) }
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
        case .user(let raw):
            let (text, files) = Self.splitAttachments(raw)
            HStack {
                Spacer(minLength: 48)
                VStack(alignment: .trailing, spacing: 6) {
                    if !text.isEmpty {
                        Text(text)
                            .padding(.horizontal, 14).padding(.vertical, 10)
                            .background(Color.accentColor.opacity(0.22), in: .rect(cornerRadius: 18, style: .continuous))
                            .textSelection(.enabled)
                    }
                    ForEach(files, id: \.path) { f in
                        Label((f.path as NSString).lastPathComponent.replacingOccurrences(of: #"^\d+-"#, with: "", options: .regularExpression),
                              systemImage: f.image ? "photo" : "doc")
                            .font(.caption).foregroundStyle(.secondary)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(.quaternary.opacity(0.5), in: .capsule)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("You: \(text)\(files.isEmpty ? "" : ", \(files.count) attached")")
        case .assistant(let text, let streaming):
            VStack(alignment: .leading, spacing: 4) {
                MarkdownText(text)
                if streaming { TypingDots() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .thinking(let text, let streaming):
            Collapsible(symbol: "brain", title: streaming ? "Thinking…" : "Thought", subtitle: nil, startsOpen: streaming) {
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

extension EntryView {
    /// A message's text and the attachments it references (`[Attached image: …]` lines, as the desktop writes them).
    static func splitAttachments(_ raw: String) -> (String, [(path: String, image: Bool)]) {
        var files: [(path: String, image: Bool)] = []
        var lines: [Substring] = []
        for line in raw.split(separator: "\n", omittingEmptySubsequences: false) {
            let l = line.trimmingCharacters(in: .whitespaces)
            if l.hasPrefix("[Attached image: "), l.hasSuffix("]") { files.append((String(l.dropFirst(17).dropLast()), true)) }
            else if l.hasPrefix("[Attached file: "), l.hasSuffix("]") { files.append((String(l.dropFirst(16).dropLast()), false)) }
            else { lines.append(line) }
        }
        var text = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if text == "(see attached image)" || text == "(see attached file)" { text = "" }
        return (text, files)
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
                AdaptiveStack(spacing: 10) {
                    Button(role: .destructive) { decide(false) } label: { Text("Deny").frame(maxWidth: .infinity) }
                        .buttonStyle(.glass)
                    Button { decide(true) } label: { Text("Allow").frame(maxWidth: .infinity) }
                        .buttonStyle(.glassProminent)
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
