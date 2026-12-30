import SwiftUI

/// Settings ▸ About: the running version, what the updater is doing, and Restart to Update once a release is staged.
struct UpdatesCard: View {
    @ObservedObject var updater = Updater.shared

    var body: some View {
        DialogCard {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(t("Melon {currentVersion}", ["currentVersion": updater.currentVersion])).font(.system(size: 13, weight: .semibold)).foregroundStyle(DialogTheme.text)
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
                DialogRow(icon: "arrow.down.circle", title: t("Download updates automatically")) {
                    Toggle("", isOn: $updater.autoDownload).labelsHidden().toggleStyle(.switch).controlSize(.small)
                }
                if let v = updater.notApplied {
                    DialogRow(icon: "exclamationmark.triangle.fill", iconTint: Color(hex: 0xFFB86B), title: t("Melon {v} didn't install", ["v": v]),
                              detail: t("It was downloaded but didn't install. Melon will try again when you ask."))
                }
            }
        }
    }

    @ViewBuilder private var status: some View {
        switch updater.phase {
        case .disabled(let why): Text(why)
        case .idle:
            if let r = updater.release { Text(t("Melon {version} is available.", ["version": r.version])) }
            else if let at = updater.checkedAt { Text(t("Checked {relative}.", ["relative": at.formatted(.relative(presentation: .named).locale(L10n.locale))])) }
            else { Text(t("Melon checks for updates automatically.")) }
        case .checking: Text(t("Checking for updates…"))
        case .upToDate: Text(t("Melon is up to date."))
        case .downloading(let f):
            Text(t("Downloading Melon {version}{map}…", ["version": updater.release?.version ?? "", "map": f.map { " · \(Int($0 * 100))%" } ?? ""]))
        case .verifying: Text(t("Verifying Melon {version}…", ["version": updater.release?.version ?? ""]))
        case .ready: Text(t("Melon {version} is ready. It installs the next time Melon restarts.", ["version": updater.release?.version ?? ""]))
        case .failed(let msg): Text(msg).foregroundStyle(Color(hex: 0xFFB86B))
        }
    }

    @ViewBuilder private var action: some View {
        switch updater.phase {
        case .disabled: EmptyView()
        case .checking, .verifying: ProgressView().controlSize(.small)
        case .downloading(let f): ProgressView(value: f).progressViewStyle(.linear).frame(width: 90)
        case .ready: Button(t("Restart to Update")) { updater.restartToUpdate() }.buttonStyle(SoftButton(prominent: true))
        case .idle where updater.release != nil: Button(t("Download")) { updater.check(userInitiated: true) }.buttonStyle(SoftButton(prominent: false))
        default: Button(t("Check Now")) { updater.check(userInitiated: true) }.buttonStyle(SoftButton(prominent: false))
        }
    }
}
