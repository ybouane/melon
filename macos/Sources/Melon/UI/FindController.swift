import AppKit
import SwiftUI

/// Find-in-page bar (⌘F): a small floating panel at the top-right of the window with live
/// find-as-you-type, next/prev, and close (Esc). Drives `WKWebView.find` via the callback.
@MainActor
final class FindController: NSObject, NSWindowDelegate {
    private var panel: FindPanel?
    private var lastText = ""

    func present(over parent: NSWindow,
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
        let pf = parent.frame
        panel.setFrameOrigin(NSPoint(x: pf.maxX - w - 28, y: pf.maxY - h - 64))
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
            Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.textMuted)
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
        .background(VisualEffect(material: .hudWindow))
        .background(Theme.sidebarTop.opacity(0.5))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.separator, lineWidth: 1))
        .onAppear { text = initial; DispatchQueue.main.async { focused = true } }
        .onExitCommand(perform: onClose)
    }

    private func btn(_ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.textMuted).frame(width: 22, height: 22)
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}
