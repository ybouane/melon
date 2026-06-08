import AppKit

/// The content area (PLAN.md §1.3, §11): an AppKit container that shows the active tab's view,
/// or two views side by side when split. It owns no tab state — `BrowserModel` drives it by
/// handing in the NSViews to display. Web views are reused across show() calls (never recreated),
/// so navigation/scroll state is preserved when switching tabs.
@MainActor
final class TabHostView: NSView {
    private let divider = NSView()
    private var primaryView: NSView?
    private var secondaryView: NSView?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.06, alpha: 1).cgColor
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor(calibratedWhite: 0, alpha: 0.35).cgColor
    }

    required init?(coder: NSCoder) { fatalError() }

    /// Display `primary` alone, or `primary | secondary` split when `secondary` is non-nil.
    func show(primary: NSView?, secondary: NSView?) {
        // Detach views that are no longer shown.
        for v in [primaryView, secondaryView] where v != nil && v !== primary && v !== secondary {
            v?.removeFromSuperview()
        }
        primaryView = primary
        secondaryView = secondary
        for v in [primary, secondary].compactMap({ $0 }) where v.superview !== self {
            v.removeFromSuperview()
            addSubview(v)
        }
        if secondary != nil, divider.superview == nil { addSubview(divider) }
        if secondary == nil { divider.removeFromSuperview() }
        layoutContents()
    }

    override func layout() {
        super.layout()
        layoutContents()
    }

    private func layoutContents() {
        guard let primary = primaryView else { return }
        if let secondary = secondaryView {
            let dw: CGFloat = 1
            let half = (bounds.width - dw) / 2
            primary.frame = NSRect(x: 0, y: 0, width: half, height: bounds.height)
            divider.frame = NSRect(x: half, y: 0, width: dw, height: bounds.height)
            secondary.frame = NSRect(x: half + dw, y: 0, width: bounds.width - half - dw, height: bounds.height)
        } else {
            primary.frame = bounds
        }
    }
}
