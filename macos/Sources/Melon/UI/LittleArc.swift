import AppKit
import SwiftUI

/// "Little Arc" (PLAN.md §UX / Arc parity): a lightweight floating peek window for a single URL —
/// opened from the command bar ("Open in Little Arc") or for external/target=_blank links — that you
/// can dismiss with ⎋ or promote into a real tab. It hosts its own Chromium `WebContents` (via the
/// same `TabFactory` as a tab), independent of the main tab strip, so peeking never clutters the
/// sidebar. Centered, rounded, ~72% of the parent window, on a dimmed backdrop.
@MainActor
final class LittleArcController: NSObject, NSWindowDelegate {
    private var panel: KeyPeekPanel?
    private var dim: NSPanel?
    private var host: WebTabHosting?
    private var url: URL = URL(string: "about:blank")!
    private var onPromote: ((URL) -> Void)?
    private let titleLabel = NSTextField(labelWithString: "")
    /// Shown when the peeked content is a DIRTY editor (window.__melonDirty) — a quick-view edit can be
    /// saved without promoting it to a full tab. Polled while the peek is open.
    private let saveButton = NSButton(title: "Save", target: nil, action: nil)
    private var dirtyTimer: Timer?
    /// Whether the peek closes when it loses key focus. True for normal peeks (click-away to dismiss);
    /// FALSE for an adopted extension tab (chrome.tabs.create) — that peek hosts a real tab, so it must
    /// persist until explicitly closed (✕ / ⎋ / Open as Tab) or the extension removes the tab, not vanish
    /// the moment the user clicks the main window.
    private var autoCloseOnBlur = true

    func present(url: URL, over parent: NSWindow, spaceId: String?, onPromote: @escaping (URL) -> Void) {
        // Its own WebContents (same backend as a tab) — not added to the BrowserModel tab strip.
        let host = TabFactory.make(spaceId: spaceId)
        host.load(url)
        presentHost(host, url: url, over: parent, autoCloseOnBlur: true, onPromote: onPromote)
    }

    /// Peek an ALREADY-built host (no new WebContents, no reload) — used to ADOPT an extension-created tab
    /// (chrome.tabs.create) so its underlying tab + chrome.tabs id are preserved while it shows as a peek.
    /// It does NOT auto-close on blur (it's a real tab — only ✕/⎋/promote/extension-remove close it).
    func present(adopting host: WebTabHosting, url: URL, over parent: NSWindow, onPromote: @escaping (URL) -> Void) {
        presentHost(host, url: url, over: parent, autoCloseOnBlur: false, onPromote: onPromote)
    }

    /// Close the live peek IFF it is hosting `view`; returns true if it did. Used when a peeked tab's
    /// WebContents asks to close (extension chrome.tabs.remove / window.close()).
    @discardableResult
    func dismissIfHosting(_ view: NSView) -> Bool {
        guard host?.view === view else { return false }
        dismiss()
        return true
    }

    private func presentHost(_ host: WebTabHosting, url: URL, over parent: NSWindow,
                             autoCloseOnBlur: Bool, onPromote: @escaping (URL) -> Void) {
        dismiss()
        self.autoCloseOnBlur = autoCloseOnBlur
        self.url = url
        self.onPromote = onPromote
        self.host = host
        host.onChange = { [weak self] info in
            self?.url = URL(string: info.url) ?? (self?.url ?? url)
            self?.titleLabel.stringValue = info.title.isEmpty ? info.url : info.title
        }

        let pf = parent.frame

        // Dimming backdrop behind the peek (Arc) — click it to dismiss.
        let dim = NSPanel(contentRect: NSRect(origin: .zero, size: pf.size),
                          styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        dim.isFloatingPanel = true; dim.level = .modalPanel
        dim.backgroundColor = NSColor.black.withAlphaComponent(0.30); dim.isOpaque = false; dim.hasShadow = false
        let dimClick = NSClickGestureRecognizer(target: self, action: #selector(closeTapped))
        dim.contentView?.addGestureRecognizer(dimClick)
        dim.setFrameOrigin(pf.origin)
        parent.addChildWindow(dim, ordered: .above)
        self.dim = dim

        let w = (pf.width * 0.72).rounded(), h = (pf.height * 0.78).rounded()
        let container = PeekContainer(toolbar: makeToolbar(), content: host.view)
        container.frame = NSRect(x: 0, y: 0, width: w, height: h)

        let panel = KeyPeekPanel(contentRect: container.frame,
                                 styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = true
        panel.contentView = container; panel.delegate = self
        panel.onCancel = { [weak self] in self?.dismiss() }
        panel.setFrameOrigin(NSPoint(x: pf.minX + (pf.width - w) / 2, y: pf.minY + (pf.height - h) / 2))
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel

        // Surface a Save button while the peeked content reports unsaved editor changes.
        dirtyTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.host?.evaluateJS("window.__melonDirty===true") { r in
                    self.saveButton.isHidden = (r != "true")
                }
            }
        }
    }

    @objc private func saveTapped() { host?.evaluateJS("window.__melonSave&&window.__melonSave();true") { _ in } }

    private func makeToolbar() -> NSView {
        titleLabel.font = .systemFont(ofSize: 12, weight: .medium)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingMiddle
        let promote = NSButton(title: "Open as Tab", target: self, action: #selector(promoteTapped))
        promote.bezelStyle = .rounded; promote.controlSize = .small
        saveButton.target = self; saveButton.action = #selector(saveTapped)
        saveButton.bezelStyle = .rounded; saveButton.controlSize = .small
        saveButton.keyEquivalent = "s"; saveButton.keyEquivalentModifierMask = .command
        saveButton.isHidden = true   // shown only when the peeked editor is dirty
        let close = NSButton(title: "✕", target: self, action: #selector(closeTapped))
        close.bezelStyle = .circular; close.controlSize = .small
        let stack = NSStackView(views: [close, titleLabel, NSView(), saveButton, promote])
        stack.orientation = .horizontal; stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 10, bottom: 6, right: 10)
        stack.setHuggingPriority(.defaultLow, for: .horizontal)
        return stack
    }

    @objc private func promoteTapped() { let u = url; dismiss(); onPromote?(u) }
    @objc private func closeTapped() { dismiss() }

    func dismiss() {
        dirtyTimer?.invalidate(); dirtyTimer = nil
        if let panel { panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil }
        if let dim { dim.parent?.removeChildWindow(dim); dim.orderOut(nil); self.dim = nil }
        host = nil   // release the peek's WebContents
    }
    func windowDidResignKey(_ notification: Notification) { if autoCloseOnBlur { dismiss() } }
}

/// Borderless panel that closes on ⎋.
private final class KeyPeekPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onCancel?() }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { onCancel?() } else { super.keyDown(with: event) }
    }
}

/// A rounded card: a thin toolbar on top, the peeked web view filling the rest.
private final class PeekContainer: NSView {
    private let toolbar: NSView
    private let card = NSView()
    private let content: NSView
    private let toolbarH: CGFloat = 34

    init(toolbar: NSView, content: NSView) {
        self.toolbar = toolbar; self.content = content
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = Theme.nsCardBackground.cgColor
        layer?.cornerRadius = 12; layer?.masksToBounds = true
        layer?.borderWidth = 1; layer?.borderColor = NSColor(white: 1, alpha: 0.08).cgColor
        addSubview(toolbar); addSubview(card)
        card.wantsLayer = true; card.layer?.cornerRadius = 10; card.layer?.masksToBounds = true
        content.frame = card.bounds; content.autoresizingMask = [.width, .height]
        card.addSubview(content)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        toolbar.frame = NSRect(x: 0, y: h - toolbarH, width: w, height: toolbarH)
        card.frame = NSRect(x: 8, y: 8, width: max(0, w - 16), height: max(0, h - toolbarH - 12))
        content.frame = card.bounds
    }
}
