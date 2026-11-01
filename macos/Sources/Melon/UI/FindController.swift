import AppKit
import SwiftUI

/// Find-in-page bar (⌘F): a small floating panel at the top-right of the window with live
/// find-as-you-type, next/prev, and close (Esc). Drives `WKWebView.find` via the callback.
@MainActor
final class FindController: NSObject, NSWindowDelegate {
    private var panel: FindPanel?
    private var lastText = ""

    /// `anchor` (screen coords) is the active PANE's rect — the bar floats at its top-right so it tracks
    /// the focused pane in a split and never collides with the right sidebar/rail. Falls back to the
    /// window frame if no pane rect is given.
    func present(over parent: NSWindow,
                 anchor: NSRect? = nil,
                 onFind: @escaping (String, Bool) -> Void,
                 onClose: @escaping () -> Void) {
        dismiss(runClose: false, onClose: onClose)
        let root = FindBarView(
            initial: lastText,
            onChange: { t in self.lastText = t; if !t.isEmpty { onFind(t, true) } },
            onNext: { onFind(self.lastText, true) },
            onPrev: { onFind(self.lastText, false) },
            onClose: { self.dismiss(runClose: true, onClose: onClose) }
        )
        let host = NSHostingView(rootView: root)
        let w: CGFloat = 360, h: CGFloat = 48
        host.frame = NSRect(x: 0, y: 0, width: w, height: h)
        let panel = FindPanel(contentRect: host.frame, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .floating
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = true
        panel.contentView = host; panel.delegate = self
        let a = anchor ?? parent.frame
        panel.setFrameOrigin(NSPoint(x: a.maxX - w - 18, y: a.maxY - h - 14))
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
    }

    func repeatLast(forward: Bool, _ cb: (String, Bool) -> Void) {
        guard !lastText.isEmpty else { return }
        cb(lastText, forward)
    }

    private var pendingClose: (() -> Void)?
    func dismiss(runClose: Bool = false, onClose: (() -> Void)? = nil) {
        if let panel { panel.parent?.removeChildWindow(panel); panel.orderOut(nil) }
        panel = nil
        if runClose { (onClose ?? pendingClose)?() }
        pendingClose = onClose
    }

    func windowDidResignKey(_ notification: Notification) { /* keep open while typing in page */ }
}

private final class FindPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct FindBarView: View {
    let initial: String
    var onChange: (String) -> Void
    var onNext: () -> Void
    var onPrev: () -> Void
    var onClose: () -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text)
            TextField("Find on page", text: $text)
                .textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(Theme.text)
                .focused($focused)
                .onChange(of: text) { onChange($0) }
                .onSubmit(onNext)
            btn("chevron.up", onPrev)
            btn("chevron.down", onNext)
            btn("xmark", onClose)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        // Opaque so it stays legible over light pages.
        .background(Theme.raised)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.raisedBorder, lineWidth: 1))
        .shadow(color: .black.opacity(0.4), radius: 18, y: 6)
        .onAppear { text = initial; DispatchQueue.main.async { focused = true } }
        .onExitCommand(perform: onClose)
    }

    private func btn(_ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Theme.textMuted).frame(width: 22, height: 22)
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .accessibilityLabel(icon == "chevron.up" ? "Previous match"
                            : icon == "chevron.down" ? "Next match" : icon == "xmark" ? "Close find bar" : icon)
    }
}
