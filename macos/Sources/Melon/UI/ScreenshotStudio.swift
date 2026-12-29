import AppKit

/// Opens the capture editors (screenshot, recording) in the browser window's Little Melon peek, which can become a tab.
/// Fallback when there's no browser window: the Screenshot Studio modal — a floating window that hosts the WEB editor
/// (an engine WebContents loading ?tool=screenshot&shot=<id>) instead of opening a tab. Centered over
/// the main window on a dimmed backdrop, rounded card, a thin title bar with a close control, ⎋ to
/// dismiss. The heavy, premium, shareable editor UI lives in the web app; this is just its frame.
@MainActor
final class ScreenshotStudio: NSObject, NSWindowDelegate {
    static let shared = ScreenshotStudio()

    private var panel: StudioPanel?
    private var dim: WindowScrim?
    private var host: WebTabHosting?
    /// The browser window whose Little Melon shows the editor.
    private weak var peekOwner: MainWindowController?

    /// Present the screenshot editor for a stashed capture `shotId`.
    func present(shotId: String, kind: String = "viewport", radius: Int = 0, spaceId: String?, over parent: NSWindow) {
        var params = ["shot": shotId, "kind": kind]
        if radius > 0 { params["radius"] = String(radius) }
        present(tool: "screenshot", params: params, title: t("Screenshot"), spaceId: spaceId, over: parent)
    }
    /// Present the video studio for a stashed recording `clipId`. `fps` is the recording's frame rate. A Glass window
    /// recorded with transparency passes `alphaStacked` (each frame W×2H: the color, premultiplied, on top and the
    /// alpha as grey below) and `tint`, the glass's sRGB `RRGGBBAA` (its alpha: how strongly it covers what's behind).
    func presentVideo(clipId: String, camId: String? = nil, camOffset: Double = 0, camPlace: String? = nil,
                      camCutoutId: String? = nil, radius: Int = 0, fps: Int = 30,
                      alphaStacked: Bool = false, tint: String? = nil, spaceId: String?, over parent: NSWindow) {
        var params = ["clip": clipId, "fps": String(fps)]
        if radius > 0 { params["radius"] = String(radius) }
        if alphaStacked {
            params["alpha"] = "stacked"
            if let tint { params["tint"] = tint }
        }
        if let camId {
            params["cam"] = camId; params["camOffset"] = String(format: "%.3f", camOffset)
            if let camPlace { params["camAt"] = camPlace }
            if let camCutoutId { params["camCutout"] = camCutoutId }
        }
        present(tool: "videostudio", params: params, title: t("Recording"), spaceId: spaceId, over: parent)
    }

    /// Generic: host a studio tool (`?tool=…`) in the modal over `parent`.
    func present(tool: String, params: [String: String], title: String, spaceId: String?, over parent: NSWindow) {
        dismiss()
        // A Little Melon peek over the browser window, like any page opened from a link: Open as Tab (or Split) keeps the
        // live editor, unsaved edits and all. The modal panel below is only for a window that isn't a browser window.
        var browserWindow: NSWindow? = parent
        while let w = browserWindow, !(w.windowController is MainWindowController) { browserWindow = w.parent }
        if let wc = browserWindow?.windowController as? MainWindowController {
            peekOwner = wc
            wc.openLittleArc(BrowserModel.toolURL(tool, params: params))
            return
        }
        let host = TabFactory.make(spaceId: spaceId)
        self.host = host
        host.load(BrowserModel.toolURL(tool, params: params))   // its Space is the host's (TabFactory above)

        let pf = parent.frame

        // Dim backdrop inside the window, so it keeps the window's round corners (click to dismiss).
        dim = WindowScrim.show(over: parent, alpha: 0.42) { [weak self] in self?.closeTapped() }

        let w = min(1180, (pf.width * 0.86).rounded())
        let h = min(800, (pf.height * 0.86).rounded())
        let container = StudioContainer(title: title, content: host.view, onClose: { [weak self] in self?.dismiss() })
        container.frame = NSRect(x: 0, y: 0, width: w, height: h)

        let panel = StudioPanel(contentRect: container.frame,
                                styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = true
        panel.contentView = container; panel.delegate = self
        panel.onCancel = { [weak self] in self?.dismiss() }
        panel.setFrameOrigin(NSPoint(x: pf.minX + (pf.width - w) / 2, y: pf.minY + (pf.height - h) / 2))
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        // Focus the web editor so it receives keystrokes AND ⌘-key edit shortcuts (the modal otherwise
        // swallows them — copy/paste/select-all in a field stop working).
        panel.makeFirstResponder(host.view)
        self.panel = panel
    }

    @objc private func closeTapped() { dismiss() }

    func dismiss() {
        peekOwner?.closeLittleArcIfTool(["screenshot", "videostudio"])
        peekOwner = nil
        if let panel { panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil }
        dim?.remove(); dim = nil
        host = nil
    }
    func windowDidResignKey(_ notification: Notification) { /* keep open while interacting */ }
}

/// Borderless panel that closes on ⎋ and can take key (so the web editor receives ⌘Z etc.).
private final class StudioPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onCancel?() }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { onCancel?() } else { super.keyDown(with: event) }
    }
    // Route the standard edit shortcuts to the focused web view (a child modal panel doesn't get them
    // from the main menu, so ⌘C/⌘V/⌘X/⌘A stopped working inside the editor's text fields).
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.contains(.command), !event.modifierFlags.contains(.option),
           !event.modifierFlags.contains(.control) {
            let sel: Selector?
            switch event.charactersIgnoringModifiers {
            case "c": sel = #selector(NSText.copy(_:))
            case "v": sel = #selector(NSText.paste(_:))
            case "x": sel = #selector(NSText.cut(_:))
            case "a": sel = #selector(NSText.selectAll(_:))
            default: sel = nil
            }
            if let sel, NSApp.sendAction(sel, to: nil, from: self) { return true }
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// Rounded card: a slim title bar (label + close) on top, the editor web view filling the rest.
private final class StudioContainer: NSView {
    private let bar = NSView()
    private let card = NSView()
    private let content: NSView
    private let barH: CGFloat = 38
    private let onClose: () -> Void

    init(title titleText: String, content: NSView, onClose: @escaping () -> Void) {
        self.content = content; self.onClose = onClose
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = Theme.nsCardBackground.cgColor
        layer?.cornerRadius = 14; layer?.masksToBounds = true
        layer?.borderWidth = 1; layer?.borderColor = NSColor(white: 1, alpha: 0.08).cgColor

        let title = NSTextField(labelWithString: titleText)
        title.font = .systemFont(ofSize: 12.5, weight: .semibold)
        title.textColor = .secondaryLabelColor
        let close = NSButton(title: "✕", target: nil, action: nil)
        close.bezelStyle = .circular; close.controlSize = .small
        close.target = self; close.action = #selector(closeClicked)
        let stack = NSStackView(views: [close, title, NSView()])
        stack.orientation = .horizontal; stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 0, left: 12, bottom: 0, right: 12)
        stack.alignment = .centerY
        stack.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            stack.topAnchor.constraint(equalTo: bar.topAnchor),
            stack.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
        ])
        addSubview(bar); addSubview(card)
        card.wantsLayer = true; card.layer?.cornerRadius = 10; card.layer?.masksToBounds = true
        content.frame = card.bounds; content.autoresizingMask = [.width, .height]
        card.addSubview(content)
    }
    required init?(coder: NSCoder) { fatalError() }
    @objc private func closeClicked() { onClose() }

    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        bar.frame = NSRect(x: 0, y: h - barH, width: w, height: barH)
        card.frame = NSRect(x: 8, y: 8, width: max(0, w - 16), height: max(0, h - barH - 12))
        content.frame = card.bounds
    }
}
