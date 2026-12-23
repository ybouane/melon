import SwiftUI
import MelonKit

/// The agent run as a conversation: bubbles, collapsible tool work, approvals, a composer and Stop. A tab without a run
/// (or after New Session) starts one here (model, reasoning effort, extended thinking and attachments) or carries on an
/// existing one (this Space's recent sessions, or a Claude Code / Codex session started outside Melon), as on the desktop.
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
                AgentConversationView(model: conversation(runId), catalog: catalog, newSession: { self.runId = nil })
                    .id(runId)
            } else {
                NewAgentSessionView(ctx: ctx, catalog: catalog) { id in
                    AgentTabRuns.set(id, for: ctx.tab.id)
                    runId = id
                }
            }
        }
        // Other sessions on the machine report usage too: look again now and then while the conversation is open.
        .task(id: runId) {
            while runId != nil, !Task.isCancelled {
                await catalog.refreshPlan()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .task { await catalog.load() }
        .task { await catalog.watch() }
    }

    private func conversation(_ id: String) -> AgentConversationModel {
        let m = AgentConversationModel(ctx: ctx, runId: id, catalog: catalog)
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
    /// The model and effort this phone last started a session with (the fallback when the Core has no defaults).
    @AppStorage("agent.model") private var storedModel = ""
    @AppStorage("agent.effort") private var storedEffort = ""
    @AppStorage("agent.thinking") private var thinking = true
    @State private var prompt: String
    @State private var attachments: [AgentAttachment] = []
    @State private var error: String?
    @State private var starting = false
    /// Chosen here (until then the defaults decide).
    @State private var pickedModel: String?
    @State private var pickedEffort: String?
    @State private var focused = false
    /// Where the session runs: "" is the Space's folder.
    @State private var folder = ""
    @State private var choosingFolder = false

    init(ctx: ToolContext, catalog: AgentCatalog, started: @escaping (String) -> Void) {
        self.ctx = ctx
        self.catalog = catalog
        self.started = started
        // What was typed here survives leaving the tab or the app.
        _prompt = State(initialValue: UserDefaults.standard.string(forKey: Self.promptKey(ctx.tab.id)) ?? "")
    }

    static func promptKey(_ tabId: String) -> String { "melon.agentNewPrompt.\(tabId)" }

    /// The provider a new session uses: the one of the model picked here, else of the model this phone last used, else
    /// the first one installed.
    private var providerId: String? {
        if let p = catalog.provider(of: pickedModel ?? storedModel), p.available { return p.id }
        return catalog.providers.first(where: \.available)?.id
    }

    /// The Core's defaults for that provider (the last model/effort used with it on any device), else this phone's.
    private var defaults: AgentModelChoice {
        guard let providerId else { return AgentModelChoice(model: storedModel.isEmpty ? nil : storedModel, effort: storedEffort.isEmpty ? nil : storedEffort) }
        return AgentModelDefaults.forNewThread(provider: providerId, server: catalog.defaults, phone: catalog.phone.all)
            .filled(from: AgentModelChoice(model: catalog.provider(of: storedModel)?.id == providerId ? storedModel : nil,
                                           effort: storedEffort.isEmpty ? nil : storedEffort))
    }

    private var modelId: String? {
        if let pickedModel { return pickedModel }
        if let m = defaults.model { return m }
        return catalog.providers.first(where: \.available)?.models.first(where: { $0.available && !$0.hidden })?.id
    }

    private var effort: String { pickedEffort ?? defaults.effort ?? "high" }

    var body: some View {
        let caps = AgentCatalog.caps(for: catalog.model(id: modelId), current: effort)
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 4) {
                    Label("New Agent", systemImage: "sparkles").font(.title2.weight(.semibold))
                    Text("Runs on \(ctx.computer), in \(folder.isEmpty ? "this Space's folder" : folder).").font(.subheadline).foregroundStyle(.secondary)
                }
                VStack(spacing: 0) {
                    row("Model") {
                        Menu {
                            AgentModelMenuItems(catalog: catalog, selected: modelId) { pickedModel = $0.id }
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
                    row("Folder") {
                        Button { choosingFolder = true } label: {
                            HStack(spacing: 4) {
                                Text(folder.isEmpty ? "Space's folder" : (folder as NSString).lastPathComponent)
                                Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                            }
                        }
                        .accessibilityLabel("Folder, \(folder.isEmpty ? "the Space's folder" : folder)")
                    }
                    Divider().padding(.leading, 14)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Reasoning Effort").font(.subheadline)
                        Picker("Reasoning Effort", selection: Binding(get: { effort }, set: { pickedEffort = $0 })) {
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
                AgentTrustCard(ctx: ctx)
                // Or carry on a session: this Space's recent ones, or one started outside Melon (as on the desktop).
                AgentResumeSections(ctx: ctx, open: started) { anything in
                    // The keyboard would cover the sessions to carry on: it comes up by itself only when there are none.
                    if !anything { focused = true }
                }
                .padding(.top, 6)
            }
            .padding(16)
        }
        .scrollDismissesKeyboard(.interactively)
        .sheet(isPresented: $choosingFolder) { AgentFolderPicker(ctx: ctx, folder: $folder) }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            AgentComposerBar(text: $prompt, attachments: $attachments, error: $error, placeholder: "Ask the agent to…",
                             busy: false, sending: starting, focused: $focused, send: start, stop: nil)
        }
        .onChange(of: prompt) { _, t in
            if t.isEmpty { UserDefaults.standard.removeObject(forKey: Self.promptKey(ctx.tab.id)) }
            else { UserDefaults.standard.set(t, forKey: Self.promptKey(ctx.tab.id)) }
        }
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
        let caps = AgentCatalog.caps(for: catalog.model(id: modelId), current: effort)
        let level = effort
        let provider = catalog.provider(of: modelId)?.id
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
                    "request": ["cwd": .string(folder.isEmpty ? "." : folder), "prompt": .string(message), "extra": .object(extra)],
                ])
                guard let id = run["id"]?.string else { throw MelonKitError.server(code: "agent", message: "The agent didn't start.") }
                attachments = []
                prompt = ""
                storedModel = modelId
                storedEffort = level
                if let provider { catalog.phone.note(provider: provider, model: modelId, effort: level) }
                started(id)
            } catch {
                self.error = "Couldn't start the session: \(error.localizedDescription)"
            }
        }
    }
}

/// "Trust this folder?": the project has settings that can run commands, which agents leave out until it is trusted
/// (on the computer the Space is on).
private struct AgentTrustCard: View {
    let ctx: ToolContext
    @State private var risks: [String] = []
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !risks.isEmpty {
                Label("Trust this folder?", systemImage: "lock.shield").font(.subheadline.weight(.semibold))
                Text("Its settings (\(risks.joined(separator: ", "))) can run commands on \(ctx.computer). Agents leave them out until you trust it.")
                    .font(.footnote).foregroundStyle(.secondary)
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                Button("Trust Folder") { Task { await trust() } }.buttonStyle(.glass)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task {
            // An older computer has no trust list: nothing to ask.
            let r = try? await ctx.session.call("trust.status", ["spaceId": .string(ctx.spaceId)])
            risks = r?["risks"]?.array?.compactMap(\.string) ?? []
        }
    }

    private func trust() async {
        do {
            _ = try await ctx.session.call("trust.set", ["spaceId": .string(ctx.spaceId), "trusted": true])
            risks = []
        } catch {
            self.error = error.localizedDescription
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
    @Binding var focused: Bool
    var send: () -> Void
    var stop: (() -> Void)?
    /// The other follow-up ("Steer Now" / "Queue After This Turn") while a turn runs.
    var alternate: (String, () -> Void)? = nil
    var followUp: Binding<String>? = nil
    /// The model pill next to +, in a conversation.
    var chip: AnyView? = nil

    private var canSend: Bool { !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty) && !sending }

    var body: some View {
        let _ = PerfProbe.body("ComposerBar")
        // One card, as in the Claude app: attachments, the prompt, then + · model … send.
        VStack(alignment: .leading, spacing: 0) {
            AttachmentStrip(attachments: $attachments)
                .padding(.horizontal, 10)
            PromptTextView(text: $text, placeholder: placeholder, focused: $focused,
                           pasteImages: { images in AttachButton.add(images: images, to: $attachments, error: $error) },
                           send: send, alternate: alternate?.1)
                .padding(.horizontal, 18)
                .padding(.top, attachments.isEmpty ? 16 : 10)
                .padding(.bottom, 10)
            HStack(spacing: 8) {
                AttachButton(attachments: $attachments, error: $error)
                if let chip { chip }
                Spacer(minLength: 0)
                trailing
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 28, style: .continuous))
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .padding(.top, 4)
    }

    @ViewBuilder private var trailing: some View {
        if let stop, busy && text.isEmpty && attachments.isEmpty {
            Button(action: stop) {
                Image(systemName: "stop.fill").font(.system(size: 15, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 40, height: 40)
                    .background(Color.red.opacity(0.85), in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop the agent")
            .keyboardShortcut(".", modifiers: .command)
        } else if let alternate, canSend {
            // A plain button (tap sends the follow-up setting) with the other choices on a press and hold. A Menu with a
            // primary action did nothing on a tap in the iPad's window.
            Button(action: send) {
                sendCircle(followUp?.wrappedValue == "steer" ? "arrow.up.forward" : "arrow.up", enabled: true)
            }
            .contextMenu {
                Button(alternate.0, systemImage: alternate.0.hasPrefix("Steer") ? "arrow.up.forward.circle" : "text.append", action: alternate.1)
                if let followUp {
                    Picker("Send While the Agent Works", selection: followUp) {
                        Label("Queues It", systemImage: "text.append").tag("queue")
                        Label("Steers the Turn", systemImage: "arrow.up.forward.circle").tag("steer")
                    }
                    .pickerStyle(.inline)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(followUp?.wrappedValue == "steer" ? "Steer" : "Queue")
            .accessibilityHint("Hold for \(alternate.0)")
        } else {
            Button(action: send) {
                if sending {
                    ProgressView().tint(.white).frame(width: 40, height: 40).background(Color.accentColor, in: .circle)
                } else {
                    sendCircle("arrow.up", enabled: canSend)
                }
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel("Send")
        }
    }

    private func sendCircle(_ symbol: String, enabled: Bool) -> some View {
        Image(systemName: symbol).font(.system(size: 17, weight: .semibold))
            .foregroundStyle(.white.opacity(enabled ? 1 : 0.55))
            .frame(width: 40, height: 40)
            .background(Color.accentColor.opacity(enabled ? 1 : 0.38), in: .circle)
            .contentShape(.circle)
    }
}

/// The conversation: the timeline, and the composer with its banners, queue and status under it. The parts are separate
/// views reading separate parts of the model, so streamed text redraws the timeline's changing row and nothing else.
private struct AgentConversationView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State var model: AgentConversationModel
    let catalog: AgentCatalog
    /// Start a new session in this tab (in the ⋯ menu: the header keeps room for the title).
    var newSession: () -> Void = {}
    @State private var attachments: [AgentAttachment] = []
    @State private var attachError: String?
    @State private var outputItem: OutputItem?
    /// Bumped on every send: the timeline follows to the end to show it.
    @State private var sent = 0
    @State private var composerFocused = false

    struct OutputItem: Identifiable { var id: String }
    /// A file a link in the conversation names, opened here in Melon's file view.
    struct FileLink: Identifiable { var id: String { path }; var path: String; var fallbacks: [String] = [] }
    @State private var fileLink: FileLink?

    var body: some View {
        let _ = PerfProbe.body("Conversation")
        AgentTimelineList(model: model, sent: sent) { outputItem = OutputItem(id: $0) }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                AgentComposerSection(model: model, catalog: catalog, attachments: $attachments, attachError: $attachError,
                                     focused: $composerFocused) { sent &+= 1 }
            }
            .sheet(item: $outputItem) { o in
                CommandOutputSheet(itemId: o.id, model: model).presentationDetents([.medium, .large])
            }
            // A link to a file opens it in Melon, its path taken relative to the conversation's folder (the agent's
            // working directory), not the Space's; web links open as before.
            .environment(\.openURL, OpenURLAction { url in
                guard let target = AgentFileLink.target(url.absoluteString) else { return .systemAction }
                // Agents also write paths from the Space's folder while working in a subfolder: that reading is tried next.
                let resolved = AgentFileLink.resolve(target.path, cwd: model.thread?.cwd)
                fileLink = FileLink(path: resolved, fallbacks: resolved == target.path ? [] : [target.path])
                return .handled
            })
            .sheet(item: $fileLink) { f in
                NavigationStack {
                    FileEditorView(ctx: model.ctx, path: f.path, fallbacks: f.fallbacks)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { fileLink = nil } } }
                }
            }
            .toolbar {
                // Plan usage as a small ring; tapping it shows this conversation's context too (the desktop's usage panel).
                if !catalog.planLimits(for: model.provider).isEmpty || model.thread?.contextTokens != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        AgentPlanMeter(limits: catalog.planLimits(for: model.provider),
                                       contextTokens: model.thread?.contextTokens, contextWindow: model.thread?.contextWindow,
                                       usage: model.thread?.usage, categories: model.thread?.contextCategories ?? [],
                                       provider: model.provider,
                                       refresh: { await catalog.refreshPlan(force: true) },
                                       compact: model.canCompact ? { Task { await model.compact() } } : nil)
                    }
                }
                ToolbarItem(placement: .secondaryAction) {
                    Button("New Session", systemImage: "square.and.pencil", action: newSession)
                }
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
            .onAppear { model.client.setForeground(scenePhase == .active) }
            .onChange(of: scenePhase) { _, phase in model.client.setForeground(phase == .active) }
            // Any touch is the person working here (it keeps their other devices quiet while they do).
            .simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { _ in model.client.touched() })
            .onDisappear {
                model.client.draft.focused = false
                model.client.setForeground(false)
                model.stop()
            }
            .onAppear { openDemoOutputIfAsked() }
            .onChange(of: composerFocused) { _, f in model.client.draft.focused = f }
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

/// The timeline. It sticks to the newest content while you're at the end (streamed text, new rows, new turns, your
/// own message), lets go when you scroll up to read (the arrow button then brings you back), and pages older turns in
/// as the top nears without moving what's on screen.
private struct AgentTimelineList: View {
    let model: AgentConversationModel
    /// Bumped on every send.
    let sent: Int
    var openOutput: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var position = ScrollPosition(edge: .bottom)
    /// Mirrors `tracker.follow.following` (only written when it flips, so scrolling doesn't redraw the list).
    @State private var following = true
    /// Rows are being added above: the bottom stays where it is so what's on screen doesn't move.
    @State private var prepending = false
    @State private var nearTop = false
    @State private var tracker = Tracker()

    /// Per-frame scroll bookkeeping, kept out of SwiftUI's state so it doesn't invalidate the view.
    @MainActor private final class Tracker {
        var follow = AgentScrollFollow()
        var phase: ScrollPhase = .idle
        var distance: CGFloat = 0
        /// A scroll to the end is queued for the next main-loop turn.
        var scrollPending = false
    }

    private struct Metrics: Equatable {
        var offset: CGFloat
        /// How far the end of the content (above the composer) is below the visible area.
        var distance: CGFloat
        var fromTop: CGFloat
        var height: CGFloat
        var insetTop: CGFloat
    }

    var body: some View {
        let _ = PerfProbe.body("List")
        let rows = model.rows
        let cwd = model.thread?.cwd
        ScrollViewReader { proxy in
            ScrollView {
                // Not lazy: a lazy stack estimates the height of rows it hasn't laid out, and agent rows vary from a line to
                // a long answer, so its estimate (and with it the scroll position) kept jumping as rows came into view —
                // a small scroll landed far up the conversation. The rows are already windowed (the newest few dozen,
                // more as the top nears), so laying them all out is affordable and every height is exact.
                VStack(alignment: .leading, spacing: 12) {
                    if model.hasEarlier {
                        // Older turns come in on their own as the top nears (no button).
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Loading earlier messages…").font(.footnote).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .opacity(model.loadingEarlier || prepending ? 1 : 0.6)
                        .id("earlier")
                        .accessibilityLabel("Loading earlier messages")
                    }
                    ForEach(rows) { row in
                        AgentRowView(row: row, cwd: cwd, model: model, openOutput: openOutput)
                            .equatable()
                            .id(row.id)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom)
            // Following, growing content keeps the end in view; while rows are added above, what's on screen stays put.
            .defaultScrollAnchor(following || prepending ? .bottom : nil, for: .sizeChanges)
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { _, phase in
                PerfProbe.scroll("phase \(phase) distance \(tracker.distance)")
                tracker.phase = phase
                switch phase {
                case .tracking, .interacting:
                    if !tracker.follow.userScrolling { tracker.follow.userBegan() }
                case .decelerating:
                    break
                case .idle, .animating:
                    if tracker.follow.userScrolling { perform(tracker.follow.userEnded(distance: tracker.distance)) }
                @unknown default:
                    break
                }
            }
            .onScrollGeometryChange(for: Metrics.self) { g in
                // `visibleRect` spans the insets too (the content under the composer), and the end rests above the composer.
                Metrics(offset: g.contentOffset.y,
                        distance: g.contentSize.height + g.contentInsets.bottom - g.visibleRect.maxY,
                        fromTop: g.contentOffset.y + g.contentInsets.top,
                        height: g.contentSize.height,
                        insetTop: g.contentInsets.top)
            } action: { old, m in
                PerfProbe.scroll("geo offset \(Int(m.offset)) height \(Int(m.height)) Δoffset \(Int(m.offset - old.offset)) Δheight \(Int(m.height - old.height)) phase \(tracker.phase) following \(tracker.follow.following) prepending \(prepending)")
                tracker.distance = m.distance
                // Older rows went in above (paging, the list at rest): keep what's on screen where it was. The scroll
                // position holds the raw offset once the reader has scrolled, so the bottom anchor alone left the view
                // showing the new rows (thousands of points up). Once per change: the next pass sees no height change.
                if prepending, !tracker.follow.following, m.height > old.height + 1, abs(m.offset - old.offset) < 1 {
                    var t = Transaction()
                    t.disablesAnimations = true
                    // `scrollTo(y:)` counts from the content's top; `contentOffset` from under the top inset.
                    withTransaction(t) { position.scrollTo(y: m.offset + m.insetTop + (m.height - old.height)) }
                    PerfProbe.scroll("kept the view: +\(Int(m.height - old.height)) above")
                }
                // Our own animated scroll to the end (the button) runs undisturbed.
                if tracker.phase != .animating || tracker.follow.userScrolling {
                    // Asked for here, done on the next turn of the main loop: moving the scroll position from inside a
                    // geometry change re-ran layout in the same pass, and with lazy rows whose real heights move the end
                    // that never settled (the app froze until the watchdog killed it).
                    if tracker.follow.geometry(offset: m.offset, distance: m.distance) == .scrollToEnd { scheduleScrollToEnd() }
                    else { syncFollowing() }
                }
                // Near the top from 700 pt, no longer from 1100 pt: paging can't flip it back and forth.
                let top = nearTop ? m.fromTop < 1100 : m.fromTop < 700
                if top != nearTop { nearTop = top }
            }
            // Runs again when the top comes near, the thread finishes loading, or a page added rows.
            // (Also when the saved copy gives way to the live conversation: older pages can't be fetched before that, so a
            // try made while the copy showed found nothing and paging stopped for good.)
            .task(id: nearTop && model.loaded && model.hasEarlier ? model.visibleTurns * 2 + (model.status.refreshing ? 1 : 0) : -1) { await pageWhileNearTop() }
            .onChange(of: sent) {
                // Sending something: show where it goes, and keep following to the answer.
                perform(tracker.follow.jumpToEnd())
            }
            .overlay(alignment: .bottom) {
                Group {
                    if !following, !rows.isEmpty {
                        Button { jumpToLatest() } label: {
                            Image(systemName: "arrow.down").font(.body.weight(.semibold)).frame(width: 40, height: 40)
                                // The whole circle takes the tap (a plain button's empty frame doesn't: only the glyph did).
                                .contentShape(.circle)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.interactive(), in: .circle)
                        .padding(.bottom, 8)
                        .transition(.scale(scale: 0.6).combined(with: .opacity))
                        .accessibilityLabel("Scroll to the latest message")
                    }
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: following)
            }
            .overlay(alignment: .top) {
                if model.status.refreshing {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Updating").font(.caption.weight(.medium)).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.top, 8)
                    .transition(.opacity)
                    .accessibilityLabel("Updating the conversation")
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.status.refreshing)
            .overlay {
                if !model.loaded {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading conversation…").font(.footnote).foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
                else if rows.isEmpty, let e = model.error {
                    StateView(symbol: "sparkles", title: "Can't Load the Conversation", message: e, actionTitle: "Try Again") { Task { await model.start() } }
                }
            }
            .task { await demoScrollIfAsked(proxy) }
        }
    }

    /// The arrow button: to the very end. An animated scroll to the end of a long list stops where the rows not yet laid
    /// out were estimated to end, and the list then grew past it (the button seemed to do nothing). So it jumps like
    /// sending a message does, and looks again as the rows settle, until the end is really in view.
    private func jumpToLatest() {
        perform(tracker.follow.jumpToEnd())
        Task { @MainActor in
            for ms in [60, 160, 320, 640] {
                try? await Task.sleep(for: .milliseconds(ms))
                guard tracker.follow.following, !tracker.follow.userScrolling, tracker.distance > 2 else { return }
                perform(.scrollToEnd)
            }
        }
    }

    /// One scroll to the end on the next main-loop turn, however many geometry changes asked for it meanwhile.
    private func scheduleScrollToEnd() {
        guard !tracker.scrollPending else { return }
        tracker.scrollPending = true
        Task { @MainActor in
            tracker.scrollPending = false
            // A finger came down meanwhile (the first frames of a drag arrive before the scroll phase says so): the person
            // is scrolling, and pulling the list back to the end would undo it.
            guard !tracker.follow.userScrolling, tracker.phase == .idle || tracker.phase == .animating, tracker.follow.following else { return }
            perform(.scrollToEnd)
        }
    }

    /// Scroll to the end at once (no animation: streamed text must not animate every batch).
    private func perform(_ action: AgentScrollFollow.Action) {
        syncFollowing()
        guard action == .scrollToEnd else { return }
        PerfProbe.scroll("to end, distance \(tracker.distance)")
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t) { position.scrollTo(edge: .bottom) }
    }

    private func syncFollowing() {
        let f = tracker.follow.following
        if f != following {
            PerfProbe.scroll("following \(f) distance \(tracker.distance)")
            following = f
        }
    }

    /// Near the top: add older turns above, one step at a time, while it stays near the top and there are more.
    private func pageWhileNearTop() async {
        PerfProbe.scroll("paging start nearTop \(nearTop) loaded \(model.loaded) hasEarlier \(model.hasEarlier)")
        defer { PerfProbe.scroll("paging end") }
        while nearTop, model.loaded, model.hasEarlier, !Task.isCancelled {
            let added = await model.revealEarlier(whenSettled: {
                // Rows go in above only while the list is at rest (no finger, no coasting), with the bottom anchored.
                while tracker.phase != .idle && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(80)) }
                prepending = true
                // A frame for the bottom anchor to take hold before the rows change.
                try? await Task.sleep(for: .milliseconds(20))
            })
            // Let the new rows lay out with the bottom anchored before letting go of it.
            try? await Task.sleep(for: .milliseconds(350))
            prepending = false
            guard added else { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// `MELON_DEMO_AGENT_SCROLL=up` (screenshots): scroll to the top once loaded, as a person reading back would.
    private func demoScrollIfAsked(_ proxy: ScrollViewProxy) async {
        #if DEBUG
        guard ProcessInfo.processInfo.environment["MELON_DEMO_AGENT_SCROLL"] == "up" else { return }
        try? await Task.sleep(for: .milliseconds(Int(ProcessInfo.processInfo.environment["MELON_DEMO_AGENT_SCROLL_AFTER"] ?? "") ?? 1500))
        tracker.follow.release()
        syncFollowing()
        // To the very top a few times: the hidden turns render, then the next page is fetched.
        for _ in 0..<(Int(ProcessInfo.processInfo.environment["MELON_DEMO_AGENT_SCROLL_STEPS"] ?? "") ?? 3) {
            proxy.scrollTo(model.hasEarlier ? "earlier" : (model.rows.first?.id ?? "earlier"), anchor: .top)
            try? await Task.sleep(for: .milliseconds(1200))
        }
        #endif
    }
}

/// Banners, subagents, the queue, the status line with the model chip, and the composer.
private struct AgentComposerSection: View {
    let model: AgentConversationModel
    let catalog: AgentCatalog
    @Binding var attachments: [AgentAttachment]
    @Binding var attachError: String?
    @Binding var focused: Bool
    var didSend: () -> Void

    var body: some View {
        let _ = PerfProbe.body("Composer")
        VStack(spacing: 6) {
            ForEach(model.banners) { b in
                AgentBannerView(banner: b) { action in
                    if action == .queueWhenFree { focused = true }
                    Task { await model.perform(action) }
                }
                .padding(.horizontal, 12)
            }
            SubagentBar(items: model.subagents, stop: model.client.supportsHandoff ? { id in Task { await model.stopTask(id) } } : nil)
            QueueStrip(model: model)
            AgentStatusLine(model: model)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
            if let e = attachError ?? model.note {
                Label(e, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
            }
            AgentComposerBar(text: Binding(get: { model.client.draft.text }, set: { model.client.draft.text = $0 }),
                             attachments: $attachments, error: $attachError,
                             placeholder: model.placeholder,
                             busy: model.isBusy, sending: model.sending, focused: $focused, send: { send(alternate: false) },
                             stop: { Haptics.tap(); Task { await model.interrupt() } },
                             alternate: model.isBusy
                                 ? (model.followUp == "queue" ? "Steer Now" : "Queue After This Turn", { send(alternate: true) }) : nil,
                             followUp: model.isBusy ? Binding(get: { model.followUp }, set: { model.followUp = $0 }) : nil,
                             chip: AnyView(modelChip))
        }
        .padding(.top, 4)
    }

    /// The session's model and reasoning effort; a change applies from the next turn on.
    private var modelChip: some View {
        let caps = AgentCatalog.caps(for: catalog.model(id: model.modelId), current: model.effort)
        // The thread's own level; "Default" only when nothing (thread, defaults, this phone) says one.
        let level = model.effort
        return Menu {
            AgentModelMenuItems(catalog: catalog, selected: model.modelId, onlyProvider: model.provider) { m in Task { await model.setModel(m.id) } }
            Section("Reasoning Effort") {
                Picker("Reasoning Effort", selection: Binding(get: { level ?? "" }, set: { e in Task { await model.setEffort(e) } })) {
                    ForEach(caps.efforts, id: \.self) { Text(AgentCatalog.effortTitle($0)).tag($0) }
                }
                .pickerStyle(.inline)
            }
        } label: {
            HStack(spacing: 6) {
                Text(catalog.label(for: model.modelId)).foregroundStyle(.primary)
                Text(level.map(AgentCatalog.effortTitle) ?? "Default").foregroundStyle(.secondary)
            }
            .font(.subheadline.weight(.medium))
            .lineLimit(1)
            .padding(.horizontal, 14)
            .frame(height: 40)
            .background(Color.primary.opacity(0.08), in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Model, \(catalog.label(for: model.modelId))")
        .accessibilityHint("Changes the model from the next turn")
    }

    private func send(alternate: Bool) {
        let draft = model.client.draft
        let text = draft.text
        let files = attachments
        guard !(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) else { return }
        Haptics.tap()
        draft.sent()
        attachments = []
        attachError = nil
        didSend()
        Task {
            // Nothing typed is lost: a refused message goes back into the composer, with the reason.
            if !(await model.send(text, attachments: files, alternate: alternate)), draft.text.isEmpty {
                draft.text = text
                attachments = files
            }
        }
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
    /// Once answered: each question's answer (by id or text), and whether it was skipped.
    var answers: [String: [String]]? = nil
    var skipped = false
    var submit: ([String: [String]]) -> Void
    @State private var picks: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(questions) { q in
                VStack(alignment: .leading, spacing: 8) {
                    if let h = q.header { Text(h.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
                    Text(q.text).font(.callout.weight(.medium))
                    // Once answered: what was answered, in place of the choices.
                    if !pending {
                        let got = answers?[q.id] ?? answers?[q.text] ?? []
                        Text(got.isEmpty ? (skipped ? "Skipped" : "No answer yet") : got.joined(separator: ", "))
                            .font(.callout)
                            .foregroundStyle(got.isEmpty ? .secondary : .primary)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 10, style: .continuous))
                    }
                    ForEach(pending ? q.options : [], id: \.label) { o in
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

/// The plan's usage in the header, compact: a small ring filled to the weekly window's share (the 5-hour one when there's no
/// weekly), its percentage inside, amber from 80 %, red from 90 %. Tapping it shows what the desktop's usage panel does:
/// this conversation's context window, then every plan window and when it resets.
struct AgentPlanMeter: View {
    let limits: [AgentCatalog.PlanLimit]
    var contextTokens: Int? = nil
    var contextWindow: Int? = nil
    var usage: AgentThreadUsage? = nil
    var categories: [AgentContextPart] = []
    var provider: String? = nil
    /// Ask for the latest usage (opening the panel does).
    var refresh: (() async -> Void)? = nil
    var compact: (() -> Void)? = nil
    @State private var open = false
    @State private var refreshing = false

    static let names: [String: String] = [
        "five_hour": "5-hour limit", "primary": "5-hour limit", "seven_day": "Weekly limit", "secondary": "Weekly limit",
        "seven_day_opus": "Weekly · Opus", "seven_day_sonnet": "Weekly · Sonnet", "monthly": "Monthly limit",
    ]
    static let order = ["five_hour", "primary", "seven_day", "secondary", "seven_day_opus", "seven_day_sonnet", "monthly"]

    /// The one the ring shows: weekly first, else monthly, else the 5-hour window.
    private var headline: AgentCatalog.PlanLimit? {
        for w in ["seven_day", "secondary", "monthly", "five_hour", "primary"] { if let l = limits.first(where: { $0.window == w }) { return l } }
        return limits.first
    }

    /// The context window's share (0–1), when this conversation reported it.
    private var contextUsed: Double? {
        guard let t = contextTokens, t > 0 else { return nil }
        return min(1, Double(t) / Double(max(1, contextWindow ?? 200_000)))
    }

    static func tint(_ used: Double) -> Color { used >= 0.9 ? .red : used >= 0.8 ? .orange : .accentColor }
    static func pct(_ used: Double) -> Int { Int((used * 100).rounded()) }
    static func k(_ n: Int) -> String { n >= 1000 ? "\(Int((Double(n) / 1000).rounded()))k" : "\(n)" }

    var body: some View {
        // The ring: the plan's weekly share, else (no plan reported) the context window's.
        let shown = headline?.used ?? contextUsed ?? 0
        Button {
            open = true
            guard let refresh, !refreshing else { return }
            refreshing = true
            Task { await refresh(); refreshing = false }
        } label: {
            ZStack {
                Circle().stroke(Color.secondary.opacity(0.25), lineWidth: 2.5)
                Circle().trim(from: 0, to: max(0.02, min(1, shown)))
                    .stroke(Self.tint(shown), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Text("\(Self.pct(shown))").font(.system(size: 9, weight: .bold).monospacedDigit())
                    .foregroundStyle(shown >= 0.8 ? Self.tint(shown) : .primary)
                    .minimumScaleFactor(0.7)
            }
            .frame(width: 24, height: 24)
            .padding(.horizontal, 2)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(headline.map { "\(Self.names[$0.window] ?? "Usage"): \(Self.pct($0.used)) percent used" } ?? "Context: \(Self.pct(shown)) percent used")
        .popover(isPresented: $open) {
            ScrollView {
                panel.padding(16)
            }
            .frame(minWidth: 290, idealHeight: 460)
            .presentationCompactAdaptation(.popover)
        }
    }

    /// The desktop's usage panel: the context window and what fills it, this session's tokens, the plan's windows and
    /// when they were reported, and Compact.
    @ViewBuilder private var panel: some View {
        VStack(alignment: .leading, spacing: 14) {
            section("Context window")
            if let used = contextUsed, let t = contextTokens {
                row(title: "\(Self.k(t)) / \(Self.k(contextWindow ?? 200_000))", detail: "\(Self.pct(used))% used", used: used, foot: nil)
                if !categories.isEmpty {
                    VStack(spacing: 4) {
                        ForEach(categories) { c in
                            HStack { Text(c.name); Spacer(); Text(Self.k(c.tokens)).monospacedDigit() }
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } else {
                Text("Shows after the first reply.").font(.caption).foregroundStyle(.secondary)
            }
            if let u = usage {
                Divider()
                section("This session")
                VStack(spacing: 4) {
                    pair("Input", Self.k(u.input))
                    if let c = u.cached, c > 0 { pair("from cache", Self.k(c), dim: true) }
                    pair("Output", Self.k(u.output))
                    if let r = u.reasoning, r > 0 { pair("reasoning", Self.k(r), dim: true) }
                    if let cost = u.costUsd, cost > 0 { pair("Cost", String(format: "$%.2f", cost)) }
                }
            }
            if !limits.isEmpty {
                Divider()
                HStack {
                    section(provider == "codex" ? "ChatGPT plan" : "Claude plan")
                    Spacer()
                    if refreshing { ProgressView().controlSize(.mini) }
                }
                ForEach(limits.sorted { (Self.order.firstIndex(of: $0.window) ?? 99) < (Self.order.firstIndex(of: $1.window) ?? 99) }, id: \.window) { l in
                    row(title: Self.names[l.window] ?? l.window, detail: "\(Self.pct(l.used))% used", used: l.used, foot: l.resetsAt.map(Self.resets))
                }
                if let at = limits.compactMap(\.at).max() {
                    Text(Self.updated(at)).font(.caption).foregroundStyle(.secondary)
                }
            }
            if let compact {
                Divider()
                Button {
                    open = false
                    compact()
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Compact the conversation")
                        Text("Summarise it to free up context").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func section(_ t: String) -> some View {
        Text(t).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)
    }

    private func pair(_ a: String, _ b: String, dim: Bool = false) -> some View {
        HStack { Text(a); Spacer(); Text(b).monospacedDigit() }
            .font(dim ? .caption : .subheadline).foregroundStyle(dim ? .secondary : .primary)
    }

    /// "Updated just now" / "Updated 12 min ago" / "Updated at 3:40 PM".
    static func updated(_ at: Date) -> String {
        let d = -at.timeIntervalSinceNow
        if d < 60 { return "Updated just now" }
        if d < 3600 { return "Updated \(Int(d / 60)) min ago" }
        if d < 86_400 { return "Updated at \(at.formatted(date: .omitted, time: .shortened))" }
        return "Updated \(at.formatted(.dateTime.weekday(.abbreviated).hour().minute()))"
    }

    private func row(title: String, detail: String, used: Double, foot: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).font(.subheadline)
                Spacer()
                Text(detail).font(.subheadline.monospacedDigit()).foregroundStyle(used >= 0.8 ? Self.tint(used) : .secondary)
            }
            ProgressView(value: min(1, used)).tint(Self.tint(used))
            if let foot { Text(foot).font(.caption).foregroundStyle(.secondary) }
        }
    }

    static func resets(_ at: Date) -> String {
        let d = at.timeIntervalSinceNow
        if d <= 0 { return "Resets now" }
        if d < 3600 { return "Resets in \(max(1, Int(d / 60))) min" }
        if d < 86_400 { return "Resets at \(at.formatted(date: .omitted, time: .shortened))" }
        return "Resets \(at.formatted(.dateTime.weekday(.abbreviated).hour().minute()))"
    }
}
