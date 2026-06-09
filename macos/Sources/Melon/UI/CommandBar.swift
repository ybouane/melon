import AppKit
import SwiftUI

/// A pickable candidate in the command bar (an open tab, a history entry, or a URL/search action).
struct CommandCandidate: Identifiable {
    let id = UUID()
    var icon: String
    var faviconURL: String?
    var title: String
    var subtitle: String
    var run: () -> Void
}

/// The command bar (PLAN.md §6B): ⌘T to go somewhere, ⌘L to edit the current URL. A floating panel
/// centered over the window. Arc-grade: matches your open tabs + history as you type, plus smart
/// URL/search routing.
@MainActor
final class CommandBarController: NSObject, NSWindowDelegate {
    private var panel: KeyPanel?

    func present(mode: CommandBarMode, initialText: String, candidates: [CommandCandidate],
                 over parent: NSWindow, onRun: @escaping (URL) -> Void) {
        dismiss()
        let root = CommandBarView(
            mode: mode, initialText: initialText, candidates: candidates,
            onRun: { [weak self] url in self?.dismiss(); onRun(url) },
            onPick: { [weak self] run in self?.dismiss(); run() },
            onCancel: { [weak self] in self?.dismiss() }
        )
        let hosting = NSHostingView(rootView: root)
        let width: CGFloat = 640
        hosting.frame = NSRect(x: 0, y: 0, width: width, height: 360)

        let panel = KeyPanel(contentRect: hosting.frame,
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = true
        panel.contentView = hosting; panel.delegate = self

        let pf = parent.frame
        panel.setFrameOrigin(NSPoint(x: pf.minX + (pf.width - width) / 2, y: pf.minY + pf.height * 0.52))
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
    }

    func dismiss() {
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil
    }
    func windowDidResignKey(_ notification: Notification) { dismiss() }
}

private final class KeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct CommandBarView: View {
    let mode: CommandBarMode
    let initialText: String
    let candidates: [CommandCandidate]
    var onRun: (URL) -> Void
    var onPick: (@escaping () -> Void) -> Void
    var onCancel: () -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.system(size: 14)).foregroundStyle(Theme.textMuted)
                TextField(mode == .newTab ? "Search or enter address…" : "Edit address…", text: $text)
                    .textFieldStyle(.plain).font(.system(size: 16)).foregroundStyle(Theme.text)
                    .focused($focused).onSubmit(runFirst)
            }
            .padding(.horizontal, 16).padding(.vertical, 14)

            let rows = allRows
            if !rows.isEmpty {
                Divider().overlay(Theme.separator)
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { idx, r in
                            Row(candidate: r, highlighted: idx == 0) { activate(r) }
                        }
                    }.padding(6)
                }.frame(maxHeight: 300)
            }
        }
        .background(VisualEffect(material: .hudWindow))
        .background(Theme.sidebarTop.opacity(0.55))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.separator, lineWidth: 1))
        .frame(width: 640)
        .onAppear { text = initialText; DispatchQueue.main.async { focused = true } }
        .onExitCommand(perform: onCancel)
    }

    /// Order: a literal URL first; then matching open-tabs/history; then a web-search action.
    private var allRows: [CommandCandidate] {
        let q = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        var rows: [CommandCandidate] = []
        if looksLikeURL(q) {
            let url = BrowserModel.resolve(q)
            rows.append(CommandCandidate(icon: "arrow.up.right", title: "Go to \(q)", subtitle: url.host ?? "",
                                         run: { onRun(url) }))
        }
        let lc = q.lowercased()
        let matches = candidates.filter { $0.title.lowercased().contains(lc) || $0.subtitle.lowercased().contains(lc) }
        rows.append(contentsOf: matches.prefix(6))
        rows.append(CommandCandidate(icon: "magnifyingglass", title: "Search the web for “\(q)”", subtitle: "",
                                     run: { onRun(Prefs.shared.searchURL(q)) }))
        return rows
    }

    private func runFirst() { allRows.first.map(activate) }
    private func activate(_ r: CommandCandidate) { onPick(r.run) }

    private func looksLikeURL(_ q: String) -> Bool {
        if let s = URL(string: q)?.scheme, s == "http" || s == "https" || s == "melon" { return true }
        return !q.contains(" ") && q.contains(".")
    }
}

private struct Row: View {
    let candidate: CommandCandidate
    let highlighted: Bool
    var run: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: run) {
            HStack(spacing: 11) {
                if let s = candidate.faviconURL, let url = URL(string: s) {
                    AsyncImage(url: url) { $0.resizable().scaledToFit() } placeholder: { icon }
                        .frame(width: 16, height: 16).clipShape(RoundedRectangle(cornerRadius: 3))
                } else { icon.frame(width: 18) }
                Text(candidate.title).font(.system(size: 13)).foregroundStyle(Theme.text).lineLimit(1)
                if !candidate.subtitle.isEmpty {
                    Text(candidate.subtitle).font(.system(size: 12)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 9)
            .background((highlighted || hover) ? Theme.elevatedHover : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
    }

    private var icon: some View {
        Image(systemName: candidate.icon).font(.system(size: 12)).foregroundStyle(Theme.textMuted)
    }
}
