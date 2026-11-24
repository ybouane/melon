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
                AgentConversationView(model: conversation(runId), catalog: catalog)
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

    private func conversation(_ id: String) -> AgentConversationModel {
        let m = AgentConversationModel(ctx: ctx, runId: id)
        // Fork now opens the new session in this tab.
        m.openThread = { newId in
            AgentTabRuns.set(newId, for: ctx.tab.id)
            runId = newId
        }
        return m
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
/// (Stop while the agent works and nothing is typed). While a turn runs, Send does the follow-up setting (queue by
/// default); holding Send (or ⌘Return) does the other, and its menu changes the setting.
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
    /// The other follow-up ("Steer Now" / "Queue After This Turn") while a turn runs.
    var alternate: (String, () -> Void)? = nil
    var followUp: Binding<String>? = nil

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
                            // Return sends on a hardware keyboard; Shift-Return makes a new line; ⌘Return does the other follow-up.
                            guard !press.modifiers.contains(.shift) else { return .ignored }
                            if press.modifiers.contains(.command), let alternate { alternate.1(); return .handled }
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
                    } else if let alternate, canSend {
                        Menu {
                            Button(alternate.0, systemImage: alternate.0.hasPrefix("Steer") ? "arrow.up.forward.circle" : "text.append", action: alternate.1)
                            if let followUp {
                                Picker("Send While the Agent Works", selection: followUp) {
                                    Label("Queues It", systemImage: "text.append").tag("queue")
                                    Label("Steers the Turn", systemImage: "arrow.up.forward.circle").tag("steer")
                                }
                                .pickerStyle(.menu)
                            }
                        } label: {
                            Image(systemName: followUp?.wrappedValue == "steer" ? "arrow.up.forward" : "arrow.up").font(.body.weight(.bold))
                                .frame(width: 46, height: 46)
                        } primaryAction: {
                            send()
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.tint(Color.accentColor).interactive(), in: .circle)
                        .accessibilityLabel(followUp?.wrappedValue == "steer" ? "Steer" : "Queue")
                        .accessibilityHint("Hold for \(alternate.0)")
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
    @State private var outputItem: OutputItem?
    @FocusState private var composerFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    struct OutputItem: Identifiable { var id: String }

    var body: some View {
        // The Working clock lives in the status line over the composer (always in view), not as the timeline's last row.
        let rows = model.rows.filter { if case .working = $0.kind { false } else { true } }
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if model.hasEarlier {
                        Button("Load Earlier Messages") { Task { await model.loadEarlier() } }
                            .font(.footnote.weight(.medium)).frame(maxWidth: .infinity)
                    }
                    ForEach(rows) { row in
                        AgentRowView(row: row, model: model) { outputItem = OutputItem(id: $0) }
                            .id(row.id)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: rows.last) {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
        .overlay {
            if !model.loaded { ProgressView() }
            else if rows.isEmpty, let e = model.error {
                StateView(symbol: "sparkles", title: "Can't Load the Conversation", message: e, actionTitle: "Try Again") { Task { await model.start() } }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .sheet(item: $outputItem) { o in
            CommandOutputSheet(itemId: o.id, model: model).presentationDetents([.medium, .large])
        }
        .toolbar {
            if model.client.supportsHandoff, model.thread?.availability?.availability == "melon" || model.thread?.availability?.availability == "idle" {
                ToolbarItem(placement: .secondaryAction) {
                    Button("Continue in Terminal", systemImage: "terminal") { Task { await model.release() } }
                        .disabled(model.isBusy)
                }
            }
            if model.client.supportsHandoff {
                ToolbarItem(placement: .secondaryAction) {
                    Button("Fork Session", systemImage: "arrow.triangle.branch") { Task { await model.perform(.forkNow) } }
                }
            }
        }
        .task { await model.start() }
        .onDisappear { model.stop() }
        .onAppear { openDemoOutputIfAsked() }
    }

    // MARK: Composer

    private var composer: some View {
        VStack(spacing: 6) {
            ForEach(model.banners) { b in
                AgentBannerView(banner: b) { action in
                    if action == .queueWhenFree { composerFocused = true }
                    Task { await model.perform(action) }
                }
                .padding(.horizontal, 12)
            }
            SubagentBar(items: model.subagents, stop: model.client.supportsHandoff ? { id in Task { await model.stopTask(id) } } : nil)
            QueueStrip(model: model)
            HStack(spacing: 8) {
                AgentStatusLine(model: model)
                Spacer(minLength: 0)
                modelChip
            }
            .padding(.horizontal, 12)
            if let e = attachError ?? model.note {
                Label(e, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
            }
            AgentComposerBar(text: $draft, attachments: $attachments, error: $attachError,
                             placeholder: model.placeholder,
                             busy: model.isBusy, sending: model.sending, focused: $composerFocused, send: { send(alternate: false) },
                             stop: { Task { await model.interrupt() } },
                             alternate: model.isBusy && !model.isExternal
                                 ? (model.followUp == "queue" ? "Steer Now" : "Queue After This Turn", { send(alternate: true) }) : nil,
                             followUp: model.isBusy && !model.isExternal ? $model.followUp : nil)
        }
        .padding(.top, 4)
    }

    /// The session's model and reasoning effort; a change applies from the next turn on.
    private var modelChip: some View {
        let caps = AgentCatalog.caps(for: catalog.model(id: model.modelId))
        let level = model.effort.flatMap { caps.efforts.contains($0) ? $0 : nil } ?? caps.efforts.last ?? "high"
        return Menu {
            AgentModelMenuItems(catalog: catalog, selected: model.modelId, onlyProvider: model.provider) { m in Task { await model.setModel(m.id) } }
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

    private func send(alternate: Bool) {
        let text = draft
        let files = attachments
        guard !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) else { return }
        draft = ""
        attachments = []
        attachError = nil
        Task {
            // Nothing typed is lost: a refused message goes back into the composer, with the reason.
            if !(await model.send(text, attachments: files, alternate: alternate)), draft.isEmpty {
                draft = text
                attachments = files
            }
        }
    }

    /// `MELON_DEMO_AGENT_OUTPUT=1` (screenshots): open the running command's output sheet.
    private func openDemoOutputIfAsked() {
        #if DEBUG
        guard ProcessInfo.processInfo.environment["MELON_DEMO_AGENT_OUTPUT"] == "1" else { return }
        Task {
            try? await Task.sleep(for: .milliseconds(900))
            if let it = model.view.items.values.first(where: { $0.type == "command_execution" && $0.isActive }) { outputItem = OutputItem(id: it.itemId) }
        }
        #endif
    }
}

// MARK: - Shared pieces

enum EntryHelpers {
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

struct ApprovalCard: View {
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

struct QuestionCard: View {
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

struct TypingDots: View {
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
