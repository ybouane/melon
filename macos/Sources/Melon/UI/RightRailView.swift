import SwiftUI

/// The right widget rail — NATIVE SwiftUI (PLAN.md §4, §13). Thin status tiles that expand into
/// the Activity view. Counts roll up from the Core's activity snapshot.
struct RightRailView: View {
    @ObservedObject var model: AppModel

    private var runningCount: Int {
        model.spaceStatus.values.filter { $0 == .running }.count
    }
    private var needsCount: Int {
        model.spaceStatus.values.filter { $0 == .needsYou }.count
    }

    private var accentHex: String? { model.spaces.first { $0.id == model.activeSpaceId }?.accent }

    @State private var showActivity = false

    var body: some View {
        VStack(spacing: 0) {
            // The Agents tile opens the native Agent console (start + stream + permissions); the rest
            // expand the read-only Activity panel.
            widget(title: "Agents", value: "\(model.agentRuns.count)", color: Theme.frameText(accentHex)) {
                AgentsWindow.show(model: model)
            }
            widget(title: "Needs", value: "\(needsCount)", color: needsCount > 0 ? Theme.needsYou : Theme.frameText(accentHex))
            widget(title: "Term", value: "\(model.terminalCount)", color: Theme.frameTextMuted(accentHex))
            widget(title: "Tasks", value: "☐", color: Theme.frameTextMuted(accentHex))
            Spacer()
            Circle()
                .fill(model.connected ? Color.green : Color.red)
                .frame(width: 8, height: 8)
                .padding(.bottom, 8)
                .help(model.connected ? "Core connected" : "Core offline")
        }
        .frame(width: 52)
        .popover(isPresented: $showActivity, arrowEdge: .leading) { ActivityPanel(model: model) }
        // Transparent: the SeamlessSplitView paints the shared space-color frame + grain behind it.
    }

    private func widget(title: String, value: String, color: Color, action: (() -> Void)? = nil) -> some View {
        Button { if let action { action() } else { showActivity = true } } label: {
            VStack(spacing: 2) {
                Text(value).font(.system(size: 14)).foregroundStyle(color)
                Text(title).font(.system(size: 9)).foregroundStyle(Theme.frameTextFaint(accentHex))
            }
            .frame(maxWidth: .infinity).padding(.vertical, 8).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

/// The Activity panel (PLAN.md §13.1): cross-Space agent runs + their status, surfaced from the Core's
/// live activity snapshot. Expands from the right rail.
private struct ActivityPanel: View {
    @ObservedObject var model: AppModel
    private func spaceName(_ id: String?) -> String { model.spaces.first { $0.id == id }?.name ?? "—" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Activity").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Circle().fill(model.connected ? Color.green : Color.red).frame(width: 7, height: 7)
                Text(model.connected ? "Core connected" : "Core offline")
                    .font(.system(size: 10)).foregroundStyle(Theme.textMuted)
            }.padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 8)
            Divider().overlay(Theme.separator)
            if model.agentRuns.isEmpty && model.terminalCount == 0 {
                VStack(spacing: 6) {
                    Image(systemName: "bolt.horizontal.circle").font(.system(size: 24)).foregroundStyle(Theme.textFaint)
                    Text("No running agents").font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                    Text("Agent runs across your Spaces show here.").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                        .multilineTextAlignment(.center)
                }.frame(maxWidth: .infinity).padding(.vertical, 24).padding(.horizontal, 16)
            } else {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(model.agentRuns) { run in
                            HStack(spacing: 9) {
                                Circle().fill(stateColor(run.state)).frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(run.title).font(.system(size: 12)).foregroundStyle(Theme.text).lineLimit(1)
                                    Text("\(spaceName(run.spaceId)) · \(run.state)").font(.system(size: 10)).foregroundStyle(Theme.textMuted)
                                }
                                Spacer()
                            }.padding(.horizontal, 10).padding(.vertical, 6)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
                        }
                        if model.terminalCount > 0 {
                            HStack(spacing: 9) {
                                Image(systemName: "terminal").font(.system(size: 11)).foregroundStyle(Theme.textMuted).frame(width: 8)
                                Text("\(model.terminalCount) terminal\(model.terminalCount == 1 ? "" : "s") running")
                                    .font(.system(size: 12)).foregroundStyle(Theme.text)
                                Spacer()
                            }.padding(.horizontal, 10).padding(.vertical, 6)
                        }
                    }.padding(8)
                }.frame(maxHeight: 320)
            }
        }
        .frame(width: 300).background(Theme.sidebarTop)
    }
    private func stateColor(_ s: String) -> Color {
        switch s { case "waiting", "error": return Theme.needsYou; case "running", "thinking": return Theme.running
        case "done": return Theme.doneUnseen; default: return Theme.textFaint }
    }
}
