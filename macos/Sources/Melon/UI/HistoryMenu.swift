import AppKit

/// Back / Forward's history menu (right-click on either button), as Chrome has it: click an entry to go there; middle-click
/// or ⌘-click it to open it in a new tab behind this one, with the menu staying put for more.
///
/// The entries are item VIEWS: a menu only reports which item was chosen, never with which button, and nothing else sees
/// the mouse while a menu is open. A view inside the menu gets the clicks itself.
@MainActor
enum HistoryMenu {
    static func make(entries: [HistoryNavEntry], emptyText: String,
                     go: @escaping (Int) -> Void, openInNewTab: @escaping (Int) -> Void) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if entries.isEmpty {
            let item = NSMenuItem(title: emptyText, action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
            return menu
        }
        for e in entries {
            let item = NSMenuItem()
            let title = e.title.isEmpty ? e.url : e.title
            let icon = FaviconCache.shared.image(for: e.url) ?? NSImage(systemSymbolName: "globe", accessibilityDescription: nil)
            FaviconCache.shared.warm(for: e.url)
            item.view = HistoryItemView(title: title, url: e.url, icon: icon,
                                        go: { go(e.offset) }, openInNewTab: { openInNewTab(e.offset) })
            item.toolTip = e.url
            menu.addItem(item)
        }
        return menu
    }
}

/// One history entry in the menu: icon and title, highlighted under the pointer like a menu item.
private final class HistoryItemView: NSView {
    private let go: () -> Void
    private let openInNewTab: () -> Void
    private let label = NSTextField(labelWithString: "")
    private let iconView = NSImageView()
    private var tracking: NSTrackingArea?
    private var highlighted = false { didSet { if highlighted != oldValue { restyle() } } }

    init(title: String, url: String, icon: NSImage?, go: @escaping () -> Void, openInNewTab: @escaping () -> Void) {
        self.go = go
        self.openInNewTab = openInNewTab
        let width = min(420, max(220, (title as NSString).size(withAttributes: [.font: NSFont.menuFont(ofSize: 0)]).width + 64))
        super.init(frame: NSRect(x: 0, y: 0, width: width, height: 24))
        iconView.image = icon
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.frame = NSRect(x: 14, y: 4, width: 16, height: 16)
        label.stringValue = title
        label.font = .menuFont(ofSize: 0)
        label.lineBreakMode = .byTruncatingTail
        label.frame = NSRect(x: 38, y: 3, width: width - 50, height: 18)
        label.autoresizingMask = [.width]
        addSubview(iconView)
        addSubview(label)
        setAccessibilityRole(.menuItem)
        setAccessibilityLabel(title)
        restyle()
    }
    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let t = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(t)
        tracking = t
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        // Reopened menus start un-highlighted (the pointer may be elsewhere).
        if window != nil, let w = window {
            let p = convert(w.mouseLocationOutsideOfEventStream, from: nil)
            highlighted = bounds.contains(p)
        }
    }
    override func mouseEntered(with event: NSEvent) { highlighted = true }
    override func mouseExited(with event: NSEvent) { highlighted = false }

    override func mouseUp(with event: NSEvent) {
        if event.modifierFlags.contains(.command) { openInNewTab(); return }   // ⌘-click: a new tab, menu stays
        enclosingMenuItem?.menu?.cancelTracking()
        go()
    }
    override func otherMouseUp(with event: NSEvent) {
        guard event.buttonNumber == 2 else { return super.otherMouseUp(with: event) }
        openInNewTab()   // middle-click: a new tab behind this one; the menu stays open for more
        flash()
    }

    /// A short blink so a middle-click (which leaves the menu open) visibly did something.
    private func flash() {
        highlighted = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in self?.highlighted = true }
    }

    private func restyle() {
        label.textColor = highlighted ? .selectedMenuItemTextColor : .labelColor
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        guard highlighted else { return }
        NSColor.selectedContentBackgroundColor.setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 0), xRadius: 4, yRadius: 4).fill()
    }
}
