import AppKit
import SwiftUI

/// The center region: a dark backing canvas holding the `TabHostView` (which renders 1…N panes, each
/// with its OWN integrated header/address bar) plus the hovered-link preview pill. `BrowserModel.hostView`
/// points at the embedded `TabHostView`. The address bar is no longer a separate top component — it's
/// the per-pane header inside each pane (PLAN.md §4/§8), so in a split each pane shows its own.
@MainActor
final class ContentContainerView: NSView {
    let tabHost = TabHostView()
    private let hoverHost: NSView

    init(browser: BrowserModel,
         openCommandBar: @escaping (CommandBarMode, UUID) -> Void,
         openEditURL: @escaping () -> Void,
         toggleSidebar: @escaping () -> Void,
         toggleSplit: @escaping () -> Void) {
        self.hoverHost = PassthroughHostingView(rootView: HoverLabel(browser: browser))
        super.init(frame: .zero)
        wantsLayer = true
        // Transparent: the SeamlessSplitView behind us paints the shared space-color frame + grain, so
        // the card margin matches the sidebar/rail seamlessly (no per-region fill, no seam).
        layer?.backgroundColor = NSColor.clear.cgColor

        tabHost.browser = browser
        tabHost.openCommandBar = openCommandBar
        tabHost.toggleSplit = toggleSplit
        addSubview(tabHost)
        addSubview(hoverHost)
    }

    required init?(coder: NSCoder) { fatalError() }

    private var layoutObserver: NSObjectProtocol?
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        // The page margin changes from Settings: re-lay out at once.
        guard layoutObserver == nil else { return }
        layoutObserver = NotificationCenter.default.addObserver(forName: .melonChromeLayoutChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.needsLayout = true }
        }
    }

    /// The shared space-color frame is now painted by the SeamlessSplitView behind every region, so the
    /// content canvas stays transparent. (Kept for API compatibility; the accent is applied on the split
    /// view + window by MainWindowController.)
    func setAccent(_ accent: NSColor) {}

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

/// An NSHostingView that NEVER intercepts mouse events — its content is a passive overlay (the hovered-
/// link pill). Without this, the host view sits over the bottom-left of the web area and swallows clicks
/// there even though the SwiftUI content sets `allowsHitTesting(false)` (the AppKit wrapper still hit-tests).
private final class PassthroughHostingView<Content: View>: NSHostingView<Content> {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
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
