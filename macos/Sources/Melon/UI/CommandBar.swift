import AppKit
import SwiftUI

/// The command bar (PLAN.md §6B): ⌘T to go somewhere, ⌘L to edit the current URL. A floating
/// panel centered over the window with smart routing — a URL navigates, anything else searches.
@MainActor
final class CommandBarController: NSObject, NSWindowDelegate {
    private var panel: KeyPanel?

    func present(mode: CommandBarMode, initialText: String, over parent: NSWindow,
                 onSubmit: @escaping (URL) -> Void) {
        dismiss()
        let root = CommandBarView(
            mode: mode,
            initialText: initialText,
            onRun: { [weak self] url in self?.dismiss(); onSubmit(url) },
            onCancel: { [weak self] in self?.dismiss() }
        )
        let hosting = NSHostingView(rootView: root)
        let width: CGFloat = 620
        hosting.frame = NSRect(x: 0, y: 0, width: width, height: 220)

        let panel = KeyPanel(contentRect: hosting.frame,
                             styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.level = .modalPanel
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.contentView = hosting
        panel.delegate = self

        // Center horizontally over the parent, biased to the upper third.
        let pf = parent.frame
        let x = pf.minX + (pf.width - width) / 2
        let y = pf.minY + pf.height * 0.62
        panel.setFrameOrigin(NSPoint(x: x, y: y))

        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
    }

    func dismiss() {
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
        self.panel = nil
    }

    func windowDidResignKey(_ notification: Notification) { dismiss() }
}

/// A borderless panel that can still become key (so the text field receives typing).
private final class KeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct CommandBarView: View {
    let mode: CommandBarMode
    let initialText: String
    var onRun: (URL) -> Void
    var onCancel: () -> Void

    @State private var text: String = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14))
                    .foregroundStyle(Theme.textMuted)
                TextField(mode == .newTab ? "Search or enter address…" : "Edit address…", text: $text)
                    .textFieldStyle(.plain)
                    .font(.system(size: 16))
                    .foregroundStyle(Theme.text)
                    .focused($focused)
                    .onSubmit(run)
            }
            .padding(.horizontal, 16).padding(.vertical, 14)

            if !suggestions.isEmpty {
                Divider().overlay(Theme.separator)
                VStack(spacing: 0) {
                    ForEach(Array(suggestions.enumerated()), id: \.offset) { _, s in
                        SuggestionRow(suggestion: s) { onRun(s.url) }
                    }
                }
                .padding(6)
            }
        }
        .background(VisualEffect(material: .hudWindow))
        .background(Theme.sidebarTop.opacity(0.6))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.separator, lineWidth: 1))
        .frame(width: 620)
        .onAppear {
            text = initialText
            DispatchQueue.main.async { focused = true }
        }
        .onExitCommand(perform: onCancel) // Esc
    }

    private func run() {
        if let first = suggestions.first { onRun(first.url) }
    }

    private var suggestions: [Suggestion] {
        let q = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        var out: [Suggestion] = []
        if looksLikeURL(q) {
            out.append(Suggestion(icon: "arrow.up.right", label: "Go to \(q)", url: BrowserModel.resolve(q)))
        }
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        out.append(Suggestion(icon: "magnifyingglass", label: "Search the web for “\(q)”",
                              url: URL(string: "https://www.google.com/search?q=\(enc)")!))
        return out
    }

    private func looksLikeURL(_ q: String) -> Bool {
        if let s = URL(string: q)?.scheme, s == "http" || s == "https" || s == "melon" { return true }
        return !q.contains(" ") && q.contains(".")
    }
}

private struct Suggestion { let icon: String; let label: String; let url: URL }

private struct SuggestionRow: View {
    let suggestion: Suggestion
    var run: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: run) {
            HStack(spacing: 10) {
                Image(systemName: suggestion.icon).font(.system(size: 12)).foregroundStyle(Theme.textMuted).frame(width: 18)
                Text(suggestion.label).font(.system(size: 13)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 9)
            .background(hover ? Theme.elevatedHover : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}
