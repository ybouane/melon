import AppKit
import SwiftUI

/// The native Agent console: start an agent for the active Space, watch its normalized
/// event stream live, and answer tool-permission prompts — all talking to the Core's `agents.*` RPCs.
/// Complements the right-rail Activity panel (which only shows status) with a place to actually RUN one.
struct AgentsPanel: View {
    @ObservedObject var model: AppModel
    @ObservedObject private var logs = AgentLogStore.shared   // the console redraws with its log, the rest of the app doesn't
    @State private var prompt = ""
    @State private var selectedModel = ""

    private var runsForSpace: [AgentRunInfo] {
        model.agentRuns.filter { $0.spaceId == nil || $0.spaceId == model.activeSpaceId }
    }
    private var activeLog: [AgentLogEntry] { model.activeRunId.flatMap { model.agentLog[$0] } ?? [] }
    private var activeState: String? { model.agentRuns.first { $0.id == model.activeRunId }?.state }

    var body: some View {
        HStack(spacing: 0) {
            runSidebar
            Divider().overlay(Theme.separator)
            conversation
        }
        .frame(minWidth: 640, minHeight: 460)
        .background(Theme.sidebarTop)
        .onAppear {
            model.loadAgentModels()
            if selectedModel.isEmpty { selectedModel = model.agentModels.first(where: { $0.available })?.id ?? model.agentModels.first?.id ?? "" }
        }
        .onChange(of: model.agentModels) { models in
            if selectedModel.isEmpty { selectedModel = models.first(where: { $0.available })?.id ?? models.first?.id ?? "" }
        }
    }

    // MARK: - Left: run list

    private var runSidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(t("AGENT RUNS")).font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
                .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 6)
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(runsForSpace) { run in
                        Button { model.activeRunId = run.id } label: {
                            HStack(spacing: 8) {
                                Circle().fill(stateColor(run.state)).frame(width: 7, height: 7)
                                Text(run.title).font(.system(size: 12)).foregroundStyle(Theme.text).lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 10).padding(.vertical, 7)
                            .background(model.activeRunId == run.id ? Theme.elevated : Color.clear, in: RoundedRectangle(cornerRadius: 7))
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                    if runsForSpace.isEmpty {
                        Text(t("No runs yet")).font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                            .padding(.horizontal, 12).padding(.top, 8)
                    }
                }.padding(8)
            }
        }.frame(width: 200)
    }

    // MARK: - Right: conversation + composer

    private var conversation: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(activeLog) { entry in row(entry) }
                    }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
                    Color.clear.frame(height: 1).id("bottom")
                }
                .onChange(of: activeLog.count) { _ in Motion.with { proxy.scrollTo("bottom", anchor: .bottom) } }
            }
            Divider().overlay(Theme.separator)
            composer
        }
    }

    @ViewBuilder private func row(_ e: AgentLogEntry) -> some View {
        switch e.kind {
        case .message:
            let mine = e.role == "user"
            HStack {
                if mine { Spacer(minLength: 40) }
                Text(e.text).font(.system(size: 13)).foregroundStyle(Theme.text).textSelection(.enabled)
                    .padding(.horizontal, 11).padding(.vertical, 8)
                    .background(mine ? Theme.accent(nil).opacity(0.22) : Theme.elevated, in: RoundedRectangle(cornerRadius: 10))
                    .frame(maxWidth: 460, alignment: mine ? .trailing : .leading)
                if !mine { Spacer(minLength: 40) }
            }.frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        case .toolCall:
            label(icon: "wrench.and.screwdriver", tint: Theme.textMuted, title: e.tool ?? "tool", body: e.text)
        case .toolResult:
            label(icon: e.isError ? "xmark.octagon" : "arrow.turn.down.right",
                  tint: e.isError ? Theme.needsYou : Theme.textFaint, title: e.isError ? "error" : "result", body: e.text)
        case .file:
            label(icon: "doc.badge.gearshape", tint: Theme.running, title: "file", body: e.text)
        case .usage:
            label(icon: "gauge", tint: Theme.textFaint, title: "usage", body: e.text)
        case .status:
            HStack(spacing: 6) {
                Circle().fill(stateColor(e.state ?? "")).frame(width: 6, height: 6)
                Text(e.text).font(.system(size: 10, weight: .medium)).foregroundStyle(Theme.textMuted)
            }.frame(maxWidth: .infinity, alignment: .center).padding(.vertical, 2)
        case .permission:
            permissionRow(e)
        case .session:
            EmptyView()
        }
    }

    private func label(icon: String, tint: Color, title: String, body: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).font(.system(size: 11)).foregroundStyle(tint).frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(title.uppercased()).font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                if !body.isEmpty {
                    Text(body).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.textMuted)
                        .textSelection(.enabled).lineLimit(6).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
    }

    private func permissionRow(_ e: AgentLogEntry) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill").font(.system(size: 11)).foregroundStyle(Theme.needsYou)
                Text(t("Permission · {tool}", ["tool": e.tool ?? t("tool")])).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
            }
            if !e.text.isEmpty {
                Text(e.text).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.textMuted)
                    .lineLimit(4).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if !e.resolved {
                HStack(spacing: 8) {
                    Button(t("Allow")) { respond(e, allow: true) }.buttonStyle(.borderedProminent).controlSize(.small)
                    Button(t("Deny")) { respond(e, allow: false) }.buttonStyle(.bordered).controlSize(.small)
                }
            } else {
                Text(t("Answered")).font(.system(size: 10)).foregroundStyle(Theme.textFaint)
            }
        }
        .padding(11).frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.needsYou.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.needsYou.opacity(0.4), lineWidth: 1))
    }

    private func respond(_ e: AgentLogEntry, allow: Bool) {
        guard let runId = model.activeRunId, let rid = e.requestId else { return }
        model.respondPermission(runId: runId, requestId: rid, allow: allow)
    }

    // MARK: - Composer

    private var composer: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Picker("", selection: $selectedModel) {
                    ForEach(model.agentModels) { m in
                        Text(m.available ? m.label : t("{label} (not installed)", ["label": m.label])).tag(m.id)
                    }
                }.labelsHidden().frame(maxWidth: 220)
                Spacer()
                if let s = activeState, s == "running" || s == "thinking" || s == "waiting" {
                    Button(role: .destructive) {
                        if let id = model.activeRunId { model.interruptAgent(runId: id) }
                    } label: { Label(t("Stop"), systemImage: "stop.fill") }.controlSize(.small)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField(t("Describe a task for the agent…"), text: $prompt, axis: .vertical)
                    .textFieldStyle(.plain).font(.system(size: 13)).lineLimit(1...5)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
                    .onSubmit(run)
                Button(action: run) {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 24))
                        .foregroundStyle(canRun ? Theme.accent(nil) : Theme.textFaint)
                }.buttonStyle(.plain).disabled(!canRun)
            }
        }.padding(12)
    }

    private var canRun: Bool {
        !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !selectedModel.isEmpty && model.activeSpaceId != nil
    }
    private func run() {
        guard canRun else { return }
        let p = prompt; prompt = ""
        Task { await model.startAgent(model: selectedModel, prompt: p) }
    }

    private func stateColor(_ s: String) -> Color {
        switch s { case "waiting", "error": return Theme.needsYou; case "running", "thinking": return Theme.running
        case "done": return Theme.doneUnseen; default: return Theme.textFaint }
    }
}

/// Hosts the Agent console in a standalone window, opened from the right rail. One shared window.
@MainActor
final class AgentsWindow: NSObject, NSWindowDelegate {
    static let shared = AgentsWindow()
    private var window: NSWindow?

    static func show(model: AppModel) { shared.present(model) }

    private func present(_ model: AppModel) {
        if let w = window { w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return }
        let host = NSHostingView(rootView: AgentsPanel(model: model))
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 560),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable],
                           backing: .buffered, defer: false)
        win.title = t("Agents")
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.contentView = host
        win.center()
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        window = win
    }
    func windowWillClose(_ notification: Notification) { window = nil }
}
