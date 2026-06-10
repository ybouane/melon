import AppKit
import SwiftUI

/// The content area (PLAN.md §11): shows one pane, or two side-by-side when split. Each pane is a
/// `PaneView` with its OWN toolbar (address + nav) and a focus ring — click a pane to focus it.
@MainActor
final class TabHostView: NSView {
    weak var browser: BrowserModel?
    var openCommandBar: ((CommandBarMode, UUID) -> Void)?
    var toggleSplit: (() -> Void)?

    private var panes: [UUID: PaneView] = [:]
    private var order: [UUID] = []
    private let divider = NSView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = Theme.nsCardBackground.cgColor
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor(white: 1, alpha: 0.06).cgColor
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(panes newPanes: [(UUID, NSView)], focused: UUID?) {
        guard let browser else { return }
        let ids = newPanes.map { $0.0 }
        for (id, pv) in panes where !ids.contains(id) { pv.removeFromSuperview(); panes[id] = nil }
        for (id, content) in newPanes {
            let pv = panes[id] ?? {
                let p = PaneView(browser: browser, tabId: id,
                                 openCommandBar: { [weak self] in self?.openCommandBar?(.editURL, id) },
                                 toggleSplit: { [weak self] in self?.toggleSplit?() })
                panes[id] = p; addSubview(p, positioned: .below, relativeTo: divider); return p
            }()
            pv.setContent(content)
            pv.setFocused(id == focused, split: ids.count == 2)
            // Arc keeps ALL panes chrome-free (even in split) — the sidebar address bar drives the
            // focused pane; click a pane to focus it (accent ring shows which). No per-pane toolbars.
            pv.setChrome(false)
        }
        order = ids
        if ids.count == 2 { if divider.superview == nil { addSubview(divider) } }
        else { divider.removeFromSuperview() }
        layoutPanes()
    }

    override func layout() { super.layout(); layoutPanes() }

    /// Dock/undock DevTools (bottom split) for a tab's pane — Develop ▸ Toggle Developer Tools (⌥⌘I).
    func toggleDevTools(for id: UUID) {
        guard let pv = panes[id] else { return }
        if pv.hasDevTools { pv.setDevTools(nil); return }
        guard let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView,
              let dt = engine.makeDevToolsView?(forInspectedView: inspected, dockSide: "bottom") ?? nil else {
            NSLog("[Melon] toggleDevTools: engine returned no docked DevTools view")
            return
        }
        pv.setDevTools(dt)
    }

    private func layoutPanes() {
        let w = bounds.width, h = bounds.height
        if order.count == 2, let a = panes[order[0]], let b = panes[order[1]] {
            let dw: CGFloat = 1
            let half = ((w - dw) / 2).rounded()
            a.frame = NSRect(x: 0, y: 0, width: half, height: h)
            divider.frame = NSRect(x: half, y: 0, width: dw, height: h)
            b.frame = NSRect(x: half + dw, y: 0, width: w - half - dw, height: h)
        } else if let only = order.first, let p = panes[only] {
            p.frame = bounds
        }
    }
}

/// One content pane: its own toolbar on top, a rounded web card below, and a focus ring.
@MainActor
final class PaneView: NSView {
    let tabId: UUID
    private weak var browser: BrowserModel?
    private let toolbarHost: NSView
    private let card = NSView()
    private var content: NSView?
    private var devToolsView: NSView?
    private var ringShown = false
    /// Arc shows the URL/nav in the sidebar and keeps the content card chrome-free; we only draw a
    /// per-pane toolbar when SPLIT (two panes can't share the sidebar's single address bar).
    private var showsToolbar = false
    private let toolbarHeight: CGFloat = 40
    /// Top gap above the content card: clears the title-bar drag strip AND drops the card BELOW the
    /// sidebar's address bar, so the address bar reads as "above the browser frame" (Arc).
    private let topSafeArea: CGFloat = 72

    init(browser: BrowserModel, tabId: UUID, openCommandBar: @escaping () -> Void, toggleSplit: @escaping () -> Void) {
        self.tabId = tabId
        self.browser = browser
        self.toolbarHost = NSHostingView(rootView: PaneToolbar(
            browser: browser, tabId: tabId, openCommandBar: openCommandBar, toggleSplit: toggleSplit))
        super.init(frame: .zero)
        wantsLayer = true
        // Soft drop shadow so the card floats (Arc). The shadow lives on the pane layer (not the
        // masked card) and its path is set in layout(); the rounded card sits on top.
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.30
        layer?.shadowRadius = 14
        layer?.shadowOffset = NSSize(width: 0, height: -3)
        card.wantsLayer = true
        card.layer?.cornerRadius = Theme.cardRadius
        card.layer?.masksToBounds = true
        card.layer?.borderWidth = 1
        addSubview(toolbarHost)
        toolbarHost.isHidden = true   // panes are chrome-free (Arc); the per-pane toolbar is unused —
                                      // hide it so it never renders stuck at the bottom of the frame.
        addSubview(card)
        updateBorder()
    }
    required init?(coder: NSCoder) { fatalError() }

    func setContent(_ view: NSView) {
        guard content !== view else { return }
        content?.removeFromSuperview()
        content = view
        view.frame = card.bounds
        view.autoresizingMask = [.width, .height]
        card.addSubview(view)
    }

    // Show the accent focus ring only when split (with one pane there's nothing to disambiguate).
    func setFocused(_ f: Bool, split: Bool) {
        let ring = f && split
        guard ringShown != ring else { return }
        ringShown = ring; updateBorder()
    }

    /// Per-pane toolbar is shown only when split; single-pane content is chrome-free (Arc).
    func setChrome(_ on: Bool) {
        guard showsToolbar != on else { return }
        showsToolbar = on
        toolbarHost.isHidden = !on
        needsLayout = true
    }

    // Docked DevTools: the page renders on top, DevTools fills the bottom of the card.
    var hasDevTools: Bool { devToolsView != nil }
    var inspectedContentView: NSView? { content }
    func setDevTools(_ v: NSView?) {
        if let old = devToolsView, old !== v { old.removeFromSuperview() }
        devToolsView = v
        if let v { v.autoresizingMask = []; card.addSubview(v) }
        needsLayout = true
    }

    private func updateBorder() {
        // Arc's content card is borderless — it floats on a soft drop shadow alone. Only the split
        // focus ring draws a (accent) border, to disambiguate which pane is active.
        let accent = Theme.nsAccent(nil)
        card.layer?.borderColor = (ringShown ? accent.withAlphaComponent(0.7) : NSColor.clear).cgColor
        card.layer?.borderWidth = ringShown ? 2 : 0
    }

    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        let inset = Theme.cardInset
        if showsToolbar {
            // Split view: per-pane toolbar below the title-bar safe area, card floating beneath it.
            let tbY = h - topSafeArea - toolbarHeight
            toolbarHost.frame = NSRect(x: inset, y: tbY, width: max(0, w - inset * 2), height: toolbarHeight)
            let cardTop = tbY - inset
            card.frame = NSRect(x: inset, y: inset, width: max(0, w - inset * 2), height: max(0, cardTop - inset))
        } else {
            // Arc single-pane: chrome-free card filling the pane (URL/nav are in the sidebar). The top
            // inset clears the transparent title bar; sides/bottom use the standard card inset.
            card.frame = NSRect(x: inset, y: inset, width: max(0, w - inset * 2),
                                height: max(0, h - topSafeArea - inset))
        }
        if let dt = devToolsView {
            // Docked DevTools: page on top, DevTools the bottom ~40% of the card (with a divider).
            let cb = card.bounds, div: CGFloat = 1
            let dtH = (cb.height * 0.40).rounded()
            dt.frame = NSRect(x: 0, y: 0, width: cb.width, height: dtH)
            content?.frame = NSRect(x: 0, y: dtH + div, width: cb.width, height: cb.height - dtH - div)
        } else {
            content?.frame = card.bounds
        }
        layer?.shadowPath = CGPath(roundedRect: card.frame, cornerWidth: Theme.cardRadius,
                                   cornerHeight: Theme.cardRadius, transform: nil)
    }

    override func mouseDown(with event: NSEvent) {
        browser?.focusPane(tabId)
        super.mouseDown(with: event)
    }

    /// Dev capture: the Chromium-rendered PNG of this pane's content (via the engine's compositor
    /// read-back) + the card's frame in `coord`. nil for WKWebView panes (handled separately).
    func engineSnapshot(in coord: NSView) -> (NSImage, NSRect)? {
        guard let content = card.subviews.first,
              let engine = EngineBridge.shared.engine,
              let data = engine.snapshotPNG?(for: content) ?? nil,
              let img = NSImage(data: data) else { return nil }
        return (img, card.convert(card.bounds, to: coord))
    }
}
