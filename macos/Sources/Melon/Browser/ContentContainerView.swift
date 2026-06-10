import AppKit
import SwiftUI

/// The center region: a dark backing canvas holding the `TabHostView` (which renders one or two
/// panes, each with its own toolbar) plus the hovered-link preview pill. `BrowserModel.hostView`
/// points at the embedded `TabHostView`.
@MainActor
final class ContentContainerView: NSView {
    let tabHost = TabHostView()
    private let hoverHost: NSView
    /// Arc's top bar over the content: nav + centered URL + actions. Its empty gaps drag the window.
    private let topBar: BrowserTopBarHost

    init(browser: BrowserModel,
         openCommandBar: @escaping (CommandBarMode, UUID) -> Void,
         openEditURL: @escaping () -> Void,
         toggleSidebar: @escaping () -> Void,
         toggleSplit: @escaping () -> Void) {
        self.hoverHost = NSHostingView(rootView: HoverLabel(browser: browser))
        self.topBar = BrowserTopBarHost(browser: browser, openCommandBar: openEditURL,
                                        toggleSidebar: toggleSidebar, toggleSplit: toggleSplit)
        super.init(frame: .zero)
        wantsLayer = true
        // The margin around the web card is the SAME space-color frame as the sidebar (Arc) — the page
        // reads as a card floating in the space's color. Updated per active Space via setAccent.
        layer?.backgroundColor = Theme.nsFrame(nil).cgColor

        tabHost.browser = browser
        tabHost.openCommandBar = openCommandBar
        tabHost.toggleSplit = toggleSplit
        addSubview(tabHost)
        addSubview(topBar)      // above tabHost; over the empty top gap, not the card
        addSubview(hoverHost)
    }

    required init?(coder: NSCoder) { fatalError() }

    /// Tint the backing canvas with the active Space's accent (Arc per-space color).
    func setAccent(_ accent: NSColor) {
        layer?.backgroundColor = Theme.nsFrame(accent).cgColor
    }

    override func layout() {
        super.layout()
        tabHost.frame = bounds
        let inset = Theme.cardInset
        hoverHost.frame = NSRect(x: inset, y: inset, width: min(560, bounds.width - inset * 2), height: 26)
        // The top bar sits in the top strip above the card (the card starts ~topSafeArea down).
        topBar.frame = NSRect(x: 0, y: bounds.height - 44, width: bounds.width, height: 44)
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
