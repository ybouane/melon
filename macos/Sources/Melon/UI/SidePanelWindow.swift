import AppKit

/// A right-docked panel hosting an extension's SIDE PANEL page (Bucket A). Unlike the action popup it's
/// PERSISTENT — it stays until the user closes it — and it's a child of the main window so it moves with it
/// and re-docks to the right edge on resize. The hosted NSView is the engine's side-panel WebContents.
@MainActor
final class SidePanelWindow: NSObject {
    static let shared = SidePanelWindow()
    private var panel: NSPanel?
    private weak var parent: NSWindow?
    private var hosted: NSView?
    private var onClose: (() -> Void)?
    private let width: CGFloat = 380
    private let headerH: CGFloat = 34

    /// Currently showing a panel for this extension id (so a second "open" toggles it closed).
    private(set) var currentExtId: String?

    static func toggle(_ view: NSView, extId: String, title: String, over parent: NSWindow,
                       onClose: @escaping () -> Void) {
        if shared.currentExtId == extId { shared.close(); return }
        shared.present(view, extId: extId, title: title, over: parent, onClose: onClose)
    }
    static func close() { shared.close() }

    /// Open `extId`'s side panel over `window` (chrome.sidePanel.open(), or a toolbar click on an extension whose button
    /// opens its panel). Already open: left as it is.
    static func open(extId: String, browser: BrowserModel, over window: NSWindow) {
        guard shared.currentExtId != extId,
              let activeView = browser.activeTabId.flatMap({ browser.host(for: $0)?.view }),
              let v = EngineBridge.shared.engine?.makeExtensionSidePanelView?(forId: extId, inActiveView: activeView) ?? nil
        else { return }
        var title = t("Side Panel")
        if #available(macOS 15.4, *), let name = WebExtensionsManager.shared.items.first(where: { $0.id == extId })?.name { title = name }
        shared.present(v, extId: extId, title: title, over: window) { EngineBridge.shared.engine?.dismissExtensionSidePanel?() }
    }

    private func present(_ view: NSView, extId: String, title: String, over parent: NSWindow,
                         onClose: @escaping () -> Void) {
        close()
        self.onClose = onClose
        self.parent = parent
        self.hosted = view
        self.currentExtId = extId

        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: width, height: 600),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.hasShadow = true
        p.isOpaque = true
        p.backgroundColor = NSColor(srgbRed: 0x1a / 255, green: 0x1b / 255, blue: 0x1e / 255, alpha: 1)

        let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: 600))
        container.autoresizingMask = [.width, .height]

        // Header: extension name + a close button.
        let header = NSView(frame: NSRect(x: 0, y: 600 - headerH, width: width, height: headerH))
        header.autoresizingMask = [.width, .minYMargin]
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: 12, weight: .semibold)
        label.textColor = .white
        label.frame = NSRect(x: 12, y: (headerH - 18) / 2, width: width - 48, height: 18)
        label.autoresizingMask = [.width]
        header.addSubview(label)
        let close = NSButton(frame: NSRect(x: width - 30, y: (headerH - 22) / 2, width: 22, height: 22))
        close.bezelStyle = .regularSquare
        close.isBordered = false
        close.title = "✕"
        close.contentTintColor = .secondaryLabelColor
        close.target = self
        close.action = #selector(closeClicked)
        close.autoresizingMask = [.minXMargin]
        header.addSubview(close)
        container.addSubview(header)

        view.frame = NSRect(x: 0, y: 0, width: width, height: 600 - headerH)
        view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        p.contentView = container

        parent.addChildWindow(p, ordered: .above)
        self.panel = p
        reposition()

        NotificationCenter.default.addObserver(self, selector: #selector(reposition),
                                               name: NSWindow.didResizeNotification, object: parent)
        NotificationCenter.default.addObserver(self, selector: #selector(reposition),
                                               name: NSWindow.didMoveNotification, object: parent)
    }

    @objc private func closeClicked() { close() }

    /// Dock to the right edge of the parent window, full height.
    @objc private func reposition() {
        guard let p = panel, let parent else { return }
        let pf = parent.frame
        p.setFrame(NSRect(x: pf.maxX - width, y: pf.minY, width: width, height: pf.height), display: true)
    }

    func close() {
        NotificationCenter.default.removeObserver(self, name: NSWindow.didResizeNotification, object: parent)
        NotificationCenter.default.removeObserver(self, name: NSWindow.didMoveNotification, object: parent)
        currentExtId = nil
        hosted = nil
        guard let p = panel else { return }
        p.parent?.removeChildWindow(p); p.orderOut(nil); panel = nil
        let cb = onClose; onClose = nil; cb?()
    }
}
