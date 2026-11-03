import SwiftUI

/// Downloads tray popover (top-bar tray icon). Lists active + finished downloads with progress,
/// reveal-in-Finder, and open. Real WKWebView downloads via `DownloadsManager`.
struct DownloadsPopover: View {
    @ObservedObject var model: DownloadsManager

    private static let panelOwner = "downloads"
    static func toggle(from anchor: PanelAnchor, model: DownloadsManager) {
        if InWindowPanel.isShowing(panelOwner) { InWindowPanel.dismiss(); return }
        guard let view = anchor.view else { return }
        InWindowPanel.show(owner: panelOwner, from: view) { DownloadsPopover(model: model) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Downloads").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                if model.items.contains(where: { $0.state != .active }) {
                    Button("Clear") { model.clearFinished() }
                        .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 8)
            Divider().overlay(Theme.separator)

            if model.items.isEmpty {
                Text("No downloads yet")
                    .font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                    .frame(maxWidth: .infinity).padding(.vertical, 26)
            } else {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(model.items) { row($0) }
                    }.padding(6)
                }.frame(maxHeight: 320)
            }
        }
        .frame(width: 320)
        .background(Theme.sidebarTop)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Downloads")
    }

    private func row(_ d: DownloadItem) -> some View {
        Button { d.state == .done ? model.open(d) : model.reveal(d) } label: {
            HStack(spacing: 10) {
                Image(systemName: icon(d)).font(.system(size: 14)).foregroundStyle(color(d)).frame(width: 18)
                VStack(alignment: .leading, spacing: 3) {
                    Text(d.filename).font(.system(size: 12)).foregroundStyle(Theme.text).lineLimit(1)
                    if d.state == .active || d.state == .paused {
                        ProgressView(value: d.progress).controlSize(.small)
                        if d.state == .paused { Text("Paused").font(.system(size: 10)).foregroundStyle(Theme.textFaint) }
                    } else {
                        Text(d.state == .done ? "Completed" : "Failed" + (d.error.map { " — \($0)" } ?? ""))
                            .font(.system(size: 10)).foregroundStyle(d.state == .failed ? Theme.needsYou : Theme.textFaint)
                            .lineLimit(2)
                    }
                }
                Spacer()
                if d.guid != nil, d.state == .active || d.state == .paused {
                    Button { model.control(d, d.state == .paused ? "resume" : "pause") } label: {
                        Image(systemName: d.state == .paused ? "play.fill" : "pause.fill").font(.system(size: 10)).foregroundStyle(Theme.textMuted)
                    }.buttonStyle(.plain).accessibilityLabel(d.state == .paused ? "Resume \(d.filename)" : "Pause \(d.filename)")
                    Button { model.control(d, "cancel") } label: {
                        Image(systemName: "xmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textMuted)
                    }.buttonStyle(.plain).accessibilityLabel("Cancel \(d.filename)")
                } else if d.state != .active, d.state != .paused {
                    Button { model.control(d, "remove") } label: {
                        Image(systemName: "xmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
                    }.buttonStyle(.plain).help("Remove from list").accessibilityLabel("Remove \(d.filename) from list")
                }
                Button { model.reveal(d) } label: {
                    Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                }.buttonStyle(.plain).accessibilityLabel("Show \(d.filename) in Finder")
            }
            .padding(.horizontal, 8).padding(.vertical, 7)
            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(d.filename)
        .accessibilityValue(d.state == .active ? "Downloading, \(Int(d.progress * 100)) percent"
                            : d.state == .paused ? "Paused"
                            : d.state == .done ? "Completed" : "Failed" + (d.error.map { ", \($0)" } ?? ""))
        .accessibilityHint(d.state == .done ? "Opens the file" : "Shows the file in Finder")
    }

    private func icon(_ d: DownloadItem) -> String {
        switch d.state { case .active: return "arrow.down.circle"; case .paused: return "pause.circle"; case .done: return "checkmark.circle.fill"; case .failed: return "exclamationmark.circle.fill" }
    }
    private func color(_ d: DownloadItem) -> Color {
        switch d.state { case .active, .paused: return Theme.textMuted; case .done: return Theme.doneUnseen; case .failed: return Theme.needsYou }
    }
}
