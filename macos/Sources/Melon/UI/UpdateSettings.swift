import SwiftUI

/// Settings ▸ Updates: the running version, what the updater is doing, and Restart to Update once a release is staged.
struct UpdatesSection: View {
    @ObservedObject var updater = Updater.shared

    var body: some View {
        Section("Updates") {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Melon \(updater.currentVersion)").font(.system(size: 13, weight: .medium))
                    status.font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer()
                action
            }
            if let notes = updater.release?.notes, !notes.isEmpty, updater.phase != .upToDate {
                Text((try? AttributedString(markdown: notes, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(notes))
                    .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(8)
            }
            if case .disabled = updater.phase {} else {
                Toggle("Download updates automatically", isOn: $updater.autoDownload)
                if let v = updater.notApplied {
                    Label("Melon \(v) was downloaded but didn't install. Melon will try again when you ask.", systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11)).foregroundStyle(.orange)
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
        case .failed(let msg): Text(msg).foregroundStyle(.orange)
        }
    }

    @ViewBuilder private var action: some View {
        switch updater.phase {
        case .disabled: EmptyView()
        case .checking, .verifying: ProgressView().controlSize(.small)
        case .downloading(let f): ProgressView(value: f ?? 0).frame(width: 90)
        case .ready: Button("Restart to Update") { updater.restartToUpdate() }.buttonStyle(.borderedProminent)
        case .idle where updater.release != nil: Button("Download") { updater.check(userInitiated: true) }
        default: Button("Check Now") { updater.check(userInitiated: true) }
        }
    }
}
