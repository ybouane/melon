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

    var body: some View {
        VStack(spacing: 0) {
            widget(title: "Agents", value: "\(runningCount)", color: .primary)
            Divider()
            widget(title: "Needs", value: "\(needsCount)", color: needsCount > 0 ? .orange : .primary)
            Divider()
            widget(title: "Git", value: "⎇", color: .secondary)
            Divider()
            widget(title: "Tasks", value: "☐", color: .secondary)
            Spacer()
            Circle()
                .fill(model.connected ? Color.green : Color.red)
                .frame(width: 8, height: 8)
                .padding(.bottom, 8)
                .help(model.connected ? "Core connected" : "Core offline")
        }
        .frame(width: 52)
        .background(Color(nsColor: .underPageBackgroundColor))
    }

    private func widget(title: String, value: String, color: Color) -> some View {
        VStack(spacing: 2) {
            Text(value).font(.system(size: 14)).foregroundStyle(color)
            Text(title).font(.system(size: 9)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }
}
