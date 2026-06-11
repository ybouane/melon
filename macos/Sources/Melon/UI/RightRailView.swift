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

    var body: some View {
        VStack(spacing: 0) {
            widget(title: "Agents", value: "\(runningCount)", color: Theme.frameText(accentHex))
            widget(title: "Needs", value: "\(needsCount)", color: needsCount > 0 ? Theme.needsYou : Theme.frameText(accentHex))
            widget(title: "Git", value: "⎇", color: Theme.frameTextMuted(accentHex))
            widget(title: "Tasks", value: "☐", color: Theme.frameTextMuted(accentHex))
            Spacer()
            Circle()
                .fill(model.connected ? Color.green : Color.red)
                .frame(width: 8, height: 8)
                .padding(.bottom, 8)
                .help(model.connected ? "Core connected" : "Core offline")
        }
        .frame(width: 52)
        // Transparent: the SeamlessSplitView paints the shared space-color frame + grain behind it.
    }

    private func widget(title: String, value: String, color: Color) -> some View {
        VStack(spacing: 2) {
            Text(value).font(.system(size: 14)).foregroundStyle(color)
            Text(title).font(.system(size: 9)).foregroundStyle(Theme.frameTextFaint(accentHex))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }
}
