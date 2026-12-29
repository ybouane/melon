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
        // The window is the capsule plus a transparent margin its own shadow fits in. A window shadow (`hasShadow`) or a
        // SwiftUI shadow clipped at the window's edge both trace the RECTANGULAR window, which showed as a dark square
        // frame around the rounded bar; drawn inside the margin, the shadow follows the rounded shape.
        let m = FindBarView.margin
        let w = FindBarView.size.width + m.leading + m.trailing
        let h = FindBarView.size.height + m.top + m.bottom
        let host = NSHostingView(rootView: root)
        if #available(macOS 13, *) { host.sizingOptions = [] } // the panel keeps its size; SwiftUI doesn't resize it
        host.frame = NSRect(x: 0, y: 0, width: w, height: h)
        let panel = FindPanel(contentRect: host.frame, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        // Over Little Melon too, which floats higher than the bar does.
        panel.level = NSWindow.Level(rawValue: max(NSWindow.Level.floating.rawValue, parent.level.rawValue))
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = host; panel.delegate = self
        let a = anchor ?? parent.frame
        // The capsule sits 18pt from the pane's right edge and 18pt below its top, as before.
        panel.setFrameOrigin(NSPoint(x: a.maxX - 18 - FindBarView.size.width - m.leading,
                                     y: a.maxY - 18 - FindBarView.size.height - m.bottom))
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
    /// The capsule itself, and the transparent room around it for its shadow (more below: the shadow falls down).
    static let size = CGSize(width: 360, height: 40)
    static let margin = EdgeInsets(top: 10, leading: 18, bottom: 26, trailing: 18)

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
            TextField(L10n.t("Find on page"), text: $text)
                .textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(Theme.text)
                .focused($focused)
                .onChange(of: text) { onChange($0) }
                .onSubmit(onNext)
            btn("chevron.up", onPrev)
            btn("chevron.down", onNext)
            btn("xmark", onClose)
        }
        .padding(.horizontal, 12)
        .frame(width: Self.size.width, height: Self.size.height)
        .glassSurface(cornerRadius: 12, veil: 0.84, shadow: false)
        // A tighter shadow than the big floating panels', so it stays inside the margin (it follows the rounded shape).
        .shadow(color: .black.opacity(Theme.isLight ? 0.16 : 0.32), radius: 9, y: 5)
        .padding(Self.margin)
        .onAppear { text = initial; DispatchQueue.main.async { focused = true } }
        .onExitCommand(perform: onClose)
    }

    private func btn(_ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Theme.textMuted).frame(width: 22, height: 22)
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .accessibilityLabel(icon == "chevron.up" ? L10n.t("Previous match")
                            : icon == "chevron.down" ? L10n.t("Next match") : icon == "xmark" ? L10n.t("Close find bar") : icon)
    }
}
