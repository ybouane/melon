import SwiftUI

/// Settings ▸ About: the running version, what the updater is doing, and Restart to Update once a release is staged.
struct UpdatesCard: View {
    @ObservedObject var updater = Updater.shared

    var body: some View {
        DialogCard {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Melon \(updater.currentVersion)").font(.system(size: 13, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    status.font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                }
                Spacer()
                action
            }
            .padding(14)
            if let notes = updater.release?.notes, !notes.isEmpty, updater.phase != .upToDate {
                Text((try? AttributedString(markdown: notes, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(notes))
                    .font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).lineLimit(8)
                    .padding(14)
            }
            if case .disabled = updater.phase {} else {
                DialogRow(icon: "arrow.down.circle", title: "Download updates automatically") {
                    Toggle("", isOn: $updater.autoDownload).labelsHidden().toggleStyle(.switch).controlSize(.small)
                }
                if let v = updater.notApplied {
                    DialogRow(icon: "exclamationmark.triangle.fill", iconTint: Color(hex: 0xFFB86B), title: "Melon \(v) didn't install",
                              detail: "It was downloaded but didn't install. Melon will try again when you ask.")
                }
            }
        }
    }

    @ViewBuilder private var status: some View {
        switch updater.phase {
        case .disabled(let why): Text(why)
        case .idle:
            if let r = updater.release { Text("Melon \(r.version) is available.") }
            else if let at = updater.checkedAt { Text("Checked \(at.formatted(.relative(presentation: .named))).") }
            else { Text("Melon checks for updates automatically.") }
        case .checking: Text("Checking for updates…")
        case .upToDate: Text("Melon is up to date.")
        case .downloading(let f):
            Text("Downloading Melon \(updater.release?.version ?? "")\(f.map { " · \(Int($0 * 100))%" } ?? "")…")
        case .verifying: Text("Verifying Melon \(updater.release?.version ?? "")…")
        case .ready: Text("Melon \(updater.release?.version ?? "") is ready. It installs the next time Melon restarts.")
        case .failed(let msg): Text(msg).foregroundStyle(Color(hex: 0xFFB86B))
        }
    }

    @ViewBuilder private var action: some View {
        switch updater.phase {
        case .disabled: EmptyView()
        case .checking, .verifying: ProgressView().controlSize(.small)
        case .downloading(let f): ProgressView(value: f).progressViewStyle(.linear).frame(width: 90)
        case .ready: Button("Restart to Update") { updater.restartToUpdate() }.buttonStyle(SoftButton(prominent: true))
        case .idle where updater.release != nil: Button("Download") { updater.check(userInitiated: true) }.buttonStyle(SoftButton(prominent: false))
        default: Button("Check Now") { updater.check(userInitiated: true) }.buttonStyle(SoftButton(prominent: false))
        }
    }
}
