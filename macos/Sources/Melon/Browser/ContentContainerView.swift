import AppKit
import SwiftUI

/// The center region: a dark backing canvas holding the `TabHostView` (which renders one or two
/// panes, each with its own toolbar) plus the hovered-link preview pill. `BrowserModel.hostView`
/// points at the embedded `TabHostView`.
@MainActor
final class ContentContainerView: NSView {
    let tabHost = TabHostView()
    private let hoverHost: NSView

    init(browser: BrowserModel,
         openCommandBar: @escaping (CommandBarMode, UUID) -> Void,
         toggleSplit: @escaping () -> Void) {
        self.hoverHost = NSHostingView(rootView: HoverLabel(browser: browser))
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = Theme.nsCardBackground.cgColor

        tabHost.browser = browser
        tabHost.openCommandBar = openCommandBar
        tabHost.toggleSplit = toggleSplit
        addSubview(tabHost)
        addSubview(hoverHost)
    }

    required init?(coder: NSCoder) { fatalError() }

    /// Tint the backing canvas with the active Space's accent (Arc per-space color).
    func setAccent(_ accent: NSColor) {
        let base = Theme.nsCardBackground
        layer?.backgroundColor = (base.blended(withFraction: 0.03, of: accent) ?? base).cgColor
    }

    override func layout() {
        super.layout()
        tabHost.frame = bounds
        let inset = Theme.cardInset
        hoverHost.frame = NSRect(x: inset, y: inset, width: min(560, bounds.width - inset * 2), height: 26)
    }
}

extension Theme {
    /// Backing canvas behind the floating pane cards — slightly DARKER than the sidebar so the
    /// sidebar reads as a distinct surface (Arc separates them; they're not one flat tone).
    static var nsCardBackground: NSColor { NSColor(srgbRed: 0x10/255, green: 0x10/255, blue: 0x12/255, alpha: 1) }
}

/// Bottom-left hovered-link pill (Arc/Chrome). Hidden when nothing is hovered.
private struct HoverLabel: View {
    @ObservedObject var browser: BrowserModel
    var body: some View {
        ZStack(alignment: .bottomLeading) {
            Color.clear
            if !browser.hoveredLink.isEmpty {
                Text(browser.hoveredLink)
                    .font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                    .lineLimit(1).truncationMode(.middle)
                    .padding(.horizontal, 9).padding(.vertical, 4)
                    .background(Theme.sidebarBottom)
                    .clipShape(.rect(topTrailingRadius: 8))
                    .overlay(alignment: .top) { Rectangle().fill(Theme.separator).frame(height: 1) }
            }
        }
        .allowsHitTesting(false)
    }
}
