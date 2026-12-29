import AppKit
import SwiftUI

/// The content area: shows 1…N panes along a horizontal (columns) or vertical (rows)
/// axis, with draggable dividers (resizable splits). Each pane is a `PaneView` with its OWN integrated
/// header/address bar bound to that pane's tab, plus a focus ring — click a pane to focus it. Dropping
/// a sidebar tab onto the content adds it as a new pane (Arc drag-to-split).
@MainActor
final class TabHostView: NSView {
    weak var browser: BrowserModel?
    var openCommandBar: ((CommandBarMode, UUID) -> Void)?
    /// What right-clicking a pane's header shows: its tab's sidebar menu.
    var tabMenu: ((UUID) -> AnyView)?
    var toggleSplit: (() -> Void)?

    private var panes: [UUID: PaneView] = [:]
    /// Leaves of `tree` in display order — drives the mount loop + drag hit-testing.
    private var order: [UUID] = []
    /// The pane LAYOUT TREE (binary-space-partition): supports columns, rows, AND nested grids. nil or a
    /// single leaf means one pane. Shared with the model so a live divider drag mutates fractions in place.
    private var tree: PaneNode?
    private var dividers: [DividerView] = []
    /// Axis of the ROOT split (for the 1-D drag-to-split hint / index); horizontal when not split.
    private var rootAxis: SplitAxis { (tree?.isLeaf == false ? tree?.axis : nil) ?? .horizontal }
    /// Translucent overlay highlighting where a dragged tab will drop in (Arc drag-to-split). It lives in
    /// its OWN child window (not a subview) so it paints ABOVE the engine's GPU-composited web content — a
    /// plain sibling NSView renders BEHIND that surface.
    private let splitHint = NSView()
    private lazy var hintWindow: NSWindow = {
        let w = NSWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: true)
        w.isOpaque = false
        w.backgroundColor = .clear
        w.hasShadow = false
        w.ignoresMouseEvents = true          // the drag passes straight through to this view (the drop target)
        splitHint.frame = NSRect(origin: .zero, size: w.frame.size)
        splitHint.autoresizingMask = [.width, .height]
        w.contentView = splitHint
        return w
    }()
    /// Shown when a Space has no open tabs — a start-page-like brand/hint instead of an auto-created tab.
    private var emptyHost: NSHostingView<EmptyContentView>?

    /// The pasteboard type a sidebar tab drag carries; only Melon tab drags reach this destination, so
    /// page text/file drops pass through to the web view untouched.
    static let tabDragType = NSPasteboard.PasteboardType("surf.melon.tab")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        // Transparent: the space-color frame (from ContentContainerView) shows in the margin around the
        // floating web cards (Arc).
        layer?.backgroundColor = NSColor.clear.cgColor
        splitHint.wantsLayer = true
        // White / translucent drop target (neutral on any space color), matching the sidebar indicator.
        splitHint.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.16).cgColor
        splitHint.layer?.borderColor = NSColor.white.withAlphaComponent(0.6).cgColor
        splitHint.layer?.borderWidth = 2
        splitHint.layer?.cornerRadius = Theme.cardRadius
        registerForDraggedTypes([Self.tabDragType])
        layoutObserver = NotificationCenter.default.addObserver(forName: .melonChromeLayoutChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.splitHint.layer?.cornerRadius = Theme.cardRadius
                self?.needsLayout = true
            }
        }
    }
    private var layoutObserver: NSObjectProtocol?
    required init?(coder: NSCoder) { fatalError() }

    // MARK: - Drag-to-split (drop a sidebar tab onto the content)

    /// Flatten/restore every visible pane's card corners (used around a tab screen-recording so the
    /// capture is rectangular).
    func setCardCornersFlat(_ flat: Bool) {
        for pane in panes.values { pane.setCardCornersFlat(flat) }
    }

    /// The live "Save password?" card (only one at a time).
    private weak var passwordBanner: PasswordSaveBanner?

    /// Present Chrome's password-engine save/update prompt over the top-right of the content area. Returns the
    /// card so the controller can withdraw it if the engine cancels the prompt.
    @discardableResult
    func showPasswordSavePrompt(promptId: String, host: String, username: String, isUpdate: Bool,
                                onChoice: @escaping (String) -> Void) -> PasswordSaveBanner {
        passwordBanner?.dismissCard()
        let banner = PasswordSaveBanner(promptId: promptId, host: host, username: username, isUpdate: isUpdate,
                                        onChoice: onChoice)
        let m: CGFloat = 16
        banner.frame.origin = NSPoint(x: bounds.maxX - banner.frame.width - m,
                                      y: bounds.maxY - banner.frame.height - m)
        banner.autoresizingMask = [.minXMargin, .minYMargin]   // pinned to the top-right corner
        addSubview(banner, positioned: .above, relativeTo: nil)
        passwordBanner = banner
        return banner
    }

    private weak var promptCard: NSView?
    /// Present a transient card (autofill / web-app prompts) pinned to the top-right, replacing any previous one.
    func showCard(_ card: NSView) {
        promptCard?.removeFromSuperview()
        let m: CGFloat = 16
        // Below the top bar (which overlaps the top of this view) so the card doesn't cover the address pill.
        card.frame.origin = NSPoint(x: bounds.maxX - card.frame.width - m, y: bounds.maxY - card.frame.height - m - 44)
        card.autoresizingMask = [.minXMargin, .minYMargin]
        addSubview(card, positioned: .above, relativeTo: nil)
        promptCard = card
    }

    /// The leaf pane under the drop + which EDGE (quadrant) the cursor is in — so dropping near a pane's
    /// left/right/top/bottom splits THAT pane on THAT side, enabling arbitrary grids (Arc / tmux style).
    private func paneAndEdge(_ sender: NSDraggingInfo) -> (UUID, PaneEdge)? {
        guard !order.isEmpty else { return nil }
        let p = convert(sender.draggingLocation, from: nil)
        let id = order.first(where: { panes[$0]?.frame.contains(p) == true }) ?? order.last!
        guard let f = panes[id]?.frame, f.width > 1, f.height > 1 else { return nil }
        let nx = (p.x - f.midX) / f.width      // −0.5 … 0.5
        let ny = (p.y - f.midY) / f.height
        if abs(nx) >= abs(ny) { return (id, nx < 0 ? .left : .right) }
        return (id, ny < 0 ? .bottom : .top)   // AppKit y grows up → below centre = bottom edge
    }
    private func showSplitHint(_ target: (UUID, PaneEdge)?) {
        guard let (id, edge) = target, let f = panes[id]?.frame, let win = window else { hideSplitHint(); return }
        let half: NSRect
        switch edge {
        case .left:   half = NSRect(x: f.minX, y: f.minY, width: f.width / 2, height: f.height)
        case .right:  half = NSRect(x: f.midX, y: f.minY, width: f.width / 2, height: f.height)
        case .top:    half = NSRect(x: f.minX, y: f.midY, width: f.width, height: f.height / 2)
        case .bottom: half = NSRect(x: f.minX, y: f.minY, width: f.width, height: f.height / 2)
        }
        // The hint lives in a child window so it floats ABOVE the web content; place it (in screen coords)
        // over the drop half.
        let screenRect = win.convertToScreen(convert(half.insetBy(dx: 3, dy: 3), to: nil))
        hintWindow.setFrame(screenRect, display: true)
        if hintWindow.parent == nil { win.addChildWindow(hintWindow, ordered: .above) }
    }
    private func hideSplitHint() {
        if let p = hintWindow.parent { p.removeChildWindow(hintWindow) }
        hintWindow.orderOut(nil)
    }
    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { hint(for: sender) }
    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation { hint(for: sender) }

    /// Show the drop highlight + report the drag operation — but ONLY for a LEGAL drop: not onto the dragged
    /// tab's OWN pane (you can only split relative to ANOTHER tab), and not where it would exceed the
    /// 4-per-axis / depth-3 grid limits. Otherwise hide the hint and report "no-drop" (the cursor shows it's
    /// blocked) so the user never drags into an illegal layout.
    private func hint(for sender: NSDraggingInfo) -> NSDragOperation {
        guard let (id, edge) = paneAndEdge(sender) else { hideSplitHint(); return [] }
        // Several selected sidebar tabs don't split into one pane: they only move within the sidebar.
        if isSelectionDrag(sender) { hideSplitHint(); return [] }
        if let dragged = TabDragState.dragged,
           dragged == id || browser?.canPlacePane(dragged, onEdgeOf: id, edge: edge) == false {
            hideSplitHint()
            return []
        }
        showSplitHint((id, edge))
        return .copy
    }
    /// The drag is the sidebar's selection of several tabs (its grabbed tab is the one on the pasteboard).
    private func isSelectionDrag(_ sender: NSDraggingInfo) -> Bool {
        guard TabDragState.many != nil, let d = TabDragState.dragged,
              let data = sender.draggingPasteboard.data(forType: Self.tabDragType) else { return false }
        return String(data: data, encoding: .utf8) == d.uuidString
    }
    override func draggingExited(_ sender: NSDraggingInfo?) { hideSplitHint() }
    override func draggingEnded(_ sender: NSDraggingInfo) { hideSplitHint() }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        hideSplitHint()
        guard !isSelectionDrag(sender) else { return false }
        guard let data = sender.draggingPasteboard.data(forType: Self.tabDragType),
              let s = String(data: data, encoding: .utf8), let id = UUID(uuidString: s) else { return false }
        if let (target, edge) = paneAndEdge(sender), target != id {
            browser?.splitWithTab(id, onEdgeOf: target, edge: edge)
        } else if !order.contains(id) {
            browser?.splitWithTab(id, at: order.count)   // a NEW tab dropped on the content → add as a pane
        }
        // else: an existing pane dropped back onto its OWN area → no-op (don't flatten the grid)
        return true
    }

    func show(panes newPanes: [(UUID, NSView)], focused: UUID?, tree: PaneNode?) {
        guard let browser else { return }
        // Swap tabs in one frame. Hiding and showing the panes would otherwise run Core Animation's implicit fade on the
        // web content's layers: both tabs half-transparent mid-switch, with the windows behind showing through the glass.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        let ids = newPanes.map { $0.0 }
        let live = Set(browser.tabs.map { $0.id })
        // A pane that's no longer the active one is KEPT MOUNTED BUT HIDDEN if its tab still exists —
        // detaching the WebContents NSView from the window (the old behaviour) fires Chromium's
        // viewDidMoveToWindow(nil) → a transient zero-size relayout that corrupts running TUIs (the
        // terminal losing lines / a broken Claude TUI until you resized the window). Only a CLOSED tab
        // is actually torn down.
        for (id, pv) in panes where !ids.contains(id) {
            if live.contains(id) {
                pv.isHidden = true
                pv.setParked(true)
                // Hide the web content itself too: the engine's view composites through its own layer tree, which an
                // ancestor's hidden flag doesn't always reach, so a see-through page (start page, empty Space) showed
                // the hidden tab underneath. Its size is untouched, so running TUIs don't relayout.
                pv.contentForFocus?.isHidden = true
                // Tell the engine the page is hidden (fires visibilitychange) so it pauses/blurs.
                // Only on the transition: re-sending "hidden" to a page Memory Saver has discarded reloads it, so doing it
                // on every layout would bring back every discarded tab at each tab switch.
                if pv.engineVisible, let c = pv.contentForFocus {
                    EngineBridge.shared.engine?.setVisible?(false, forView: c)
                    pv.engineVisible = false
                }
            } else {
                // Its DevTools goes with it: a front-end left behind (the tab moved to another window) is reused there but
                // never says again where the page goes.
                if pv.hasDevTools { closeDevTools(for: pv) }
                pv.removeFromSuperview(); panes[id] = nil
            }
        }
        for (id, content) in newPanes {
            let pv = panes[id] ?? {
                let p = PaneView(browser: browser, tabId: id,
                                 openCommandBar: { [weak self] in self?.openCommandBar?(.editURL, id) },
                                 menu: { [weak self] in self?.tabMenu?(id) ?? AnyView(EmptyView()) })
                panes[id] = p; addSubview(p); return p
            }()
            pv.isHidden = false
            pv.setParked(false)
            pv.contentForFocus?.isHidden = false
            // Tool views have NO address bar. Force tool-mode for any per-tool origin (or legacy `?tool=`)
            // workspace URL too, so a `melon://<tool>/` page can never render as a regular web tab (even
            // if its kind drifted).
            let info = browser.info(id)
            let isToolURL = BrowserModel.toolKind(for: info?.url ?? "") != nil
            pv.setToolMode(info?.kind == .tool || isToolURL)
            pv.setHeaderHidden(info?.hideHeader ?? false)
            // The tab's page was replaced (a Pinned tab closed and opened again, a discarded tab woken): docked DevTools
            // still inspected the old page, which is gone, and showed as an empty area that reloading never fixed
            //. Drop it and open DevTools on the new page, as it was.
            let staleDevTools = pv.hasDevTools && pv.inspectedContentView.map { $0 !== content } ?? false
            if staleDevTools { closeDevTools(for: pv) }
            pv.setContent(content)
            if staleDevTools { DispatchQueue.main.async { [weak self] in self?.openDevTools(for: id) } }
            pv.setFocused(id == focused, split: ids.count >= 2)
            // Mark the page visible — and (for the focused pane, called last below) give it page focus —
            // so a terminal/agent fires its visibilitychange/focus handler and is typeable on switch.
            if id != focused { EngineBridge.shared.engine?.setVisible?(true, forView: content) }
            if !pv.engineVisible { (browser.host(for: id) as? EngineWebTab)?.shownInPane() }
            pv.engineVisible = true
        }
        // Empty Space → show the start/empty state (no real tab was created for it).
        if ids.isEmpty {
            if emptyHost == nil {
                let h = NSHostingView(rootView: EmptyContentView(browser: browser))
                h.frame = bounds; h.autoresizingMask = [.width, .height]
                addSubview(h, positioned: .below, relativeTo: nil)   // behind the panes
                emptyHost = h
            }
            emptyHost?.isHidden = false
        } else {
            emptyHost?.isHidden = true
        }
        order = ids
        // Adopt the layout tree when its leaves match the live panes; else fall back to a flat row so a
        // membership change (close/add) can't desync the structure from the mounted panes.
        self.tree = (tree?.leaves == ids && !ids.isEmpty) ? tree : PaneNode.flat(ids, axis: rootAxis)
        layoutTree()
        // A pane added in THIS show() goes to the TOP of the stack; raise the dividers back above the panes
        // so the gutter still owns its mouse-down (a pane over the gutter would steal it → focus the pane and
        // abort the resize — the recurring "drag cancels" bug). Done here (not in layoutTree) to avoid any
        // re-ordering churn during a live divider drag.
        for d in dividers where !d.isHidden { addSubview(d, positioned: .above, relativeTo: nil) }
        // Give keyboard focus to the active tab's web content so a terminal/agent (or any page) is
        // typeable immediately on switch — without this you had to click the content first. The content
        // view IS the RenderWidgetHostViewCocoa; making it first responder routes keystrokes to the
        // renderer, and setVisible() fires the page's visibilitychange so the web side focuses its own
        // input (xterm textarea / agent composer). Done AFTER a beat so it wins over any chrome (the
        // clicked sidebar row) grabbing first responder, and engine Focus() runs LAST so it sticks.
        if let focused, let pv = panes[focused], let c = pv.contentForFocus {
            EngineBridge.shared.engine?.setVisible?(true, forView: c)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak self] in
                guard let self, let w = self.window else { return }
                // Only a window already on screen: the browser waits hidden behind the first-run guide.
                if !w.isKeyWindow, w.isVisible { w.makeKeyAndOrderFront(nil) }
                w.makeFirstResponder(c)
                EngineBridge.shared.engine?.setVisible?(true, forView: c)
            }
        }
        // A permission request waits while its tab is off screen: the panes just changed, so one may show (or hide) now.
        PermissionStore.shared.scheduleRefresh()
    }

    /// Pull (or create) the next divider from the reuse pool, kept ABOVE the panes so it always wins the
    /// hover/drag in the inter-card gap.
    private func nextDivider(_ idx: inout Int) -> DividerView {
        let d: DividerView
        if idx < dividers.count { d = dividers[idx] } else { d = DividerView(); addSubview(d, positioned: .above, relativeTo: nil); dividers.append(d) }
        d.isHidden = false
        idx += 1
        return d
    }

    /// Re-apply the active Space accent to every pane's focus outline (call after the accent changes — a
    /// reused pane whose ring state didn't change won't otherwise re-read browser.accentHex).
    func refreshPaneAccents() { panes.values.forEach { $0.applyAccentOutline() } }

    /// A downscaled thumbnail of the mounted pane for `id` (⌃Tab switcher previews) — nil if not mounted.
    func snapshotPane(_ id: UUID, done: @escaping (NSImage?) -> Void) {
        guard let pane = panes[id] else { return done(nil) }
        pane.thumbnail(done: done)
    }
    /// Whether `id` has a pane (shown, or kept mounted but hidden — TabHostView keeps those marked hidden itself).
    func hasPane(_ id: UUID) -> Bool { panes[id] != nil }

    /// Enter/exit HTML5 element fullscreen for `id` (nil = exit): that pane's content card fills the window
    /// edge-to-edge so the page's fullscreen element actually fills the screen.
    func setHTMLFullscreen(_ id: UUID?) {
        for (k, v) in panes { v.setFullscreen(k == id) }
        needsLayout = true
    }

    /// Screen rect of the FOCUSED pane's content card — for anchoring popovers (e.g. the extension popup)
    /// to the top-right of the tab, the way Chrome anchors them under its toolbar.
    func activeCardScreenRect() -> NSRect? {
        let pv = (browser?.activeTabId.flatMap { panes[$0] }) ?? order.first.flatMap { panes[$0] } ?? panes.values.first
        return pv?.cardScreenRect()
    }

    /// Drag the divider in `node` between children `gap` and `gap+1` by `delta` points: shift size between
    /// the two adjacent children of THAT split node (any depth), clamped so neither collapses. Mutates the
    /// shared tree in place and relays out live; the model persists on mouse-up.
    private func resize(node: PaneNode, gap: Int, span: CGFloat, by delta: CGFloat) {
        guard gap + 1 < node.children.count, span > 0 else { return }
        var fr = PaneNode.normalized(node.fractions, count: node.children.count)
        let df = delta / span
        let minF: CGFloat = min(0.45, 90 / span)        // ~90pt minimum pane size (capped for tiny windows)
        let total = fr[gap] + fr[gap + 1]
        let a = max(minF, min(total - minF, fr[gap] + df))
        fr[gap] = a; fr[gap + 1] = total - a
        node.fractions = fr
        layoutTree()
    }

    override func layout() { super.layout(); layoutTree() }

    /// Lay the whole tree out into `bounds`, recursively. Hidden dividers beyond what the tree needs are
    /// parked so the pool can be reused without churn.
    private func layoutTree() {
        var dIdx = 0
        if let tree, !order.isEmpty { layoutNode(tree, in: bounds, dividerIndex: &dIdx) }
        for i in dIdx..<dividers.count { dividers[i].isHidden = true }
    }

    /// Recursively place `node` in `frame`: a leaf fills it; a split divides it by `fractions` along its
    /// axis, dropping a draggable divider in each gap and recursing into each child.
    private func layoutNode(_ node: PaneNode, in frame: NSRect, dividerIndex dIdx: inout Int) {
        if let id = node.tabId {
            // A pane whose top edge reaches the content's top edge keeps the window-drag strip; one below
            // another pane (a stacked split) drops it so the inter-tab gap is just the gutter.
            panes[id]?.atWindowTop = frame.maxY >= bounds.maxY - 0.5
            panes[id]?.frame = frame
            return
        }
        let n = node.children.count
        guard n > 0 else { return }
        let horizontal = node.axis == .horizontal
        let dw: CGFloat = 2                                       // visible gutter (space-color shows, Arc)
        let hitW = dw + Theme.cardInset                           // hit/cursor area == the visible gap (no card intrusion)
        // Card box within a split pane (mirror PaneView's split layout): half inset on the sides, and the
        // address-bar + top margin + gap above each card. The divider is shrunk to this box so it tracks the
        // cards it resizes — never bleeding up into the header/title-bar strip or out into the side margins.
        let ci = Theme.cardInset / 2
        let headerBox: CGFloat = 44 + 4 + ci                     // address-bar(44) + topMargin(4) + gap(ci)
        let fr = PaneNode.normalized(node.fractions, count: n)
        let span = (horizontal ? frame.width : frame.height) - dw * CGFloat(n - 1)
        var pos = horizontal ? frame.minX : frame.maxY           // vertical lays out top→down (AppKit y up)
        for i in 0..<n {
            // Last child fills the exact remaining span to the parent's far edge, so per-child rounding
            // never accumulates into a 1px gap/overlap on the final pane (clean grid at any depth).
            let len = i == n - 1
                ? max(0, horizontal ? frame.maxX - pos : pos - frame.minY)
                : (span * fr[i]).rounded()
            let childFrame = horizontal
                ? NSRect(x: pos, y: frame.minY, width: len, height: frame.height)
                : NSRect(x: frame.minX, y: pos - len, width: frame.width, height: len)
            layoutNode(node.children[i], in: childFrame, dividerIndex: &dIdx)
            if horizontal { pos += len } else { pos -= len }
            if i < n - 1 {
                let d = nextDivider(&dIdx)
                d.axis = node.axis
                d.frame = horizontal
                    ? NSRect(x: pos + dw / 2 - hitW / 2, y: frame.minY + ci,
                             width: hitW, height: max(0, frame.height - headerBox - ci))
                    : NSRect(x: frame.minX + ci, y: pos - dw / 2 - hitW / 2,
                             width: max(0, frame.width - 2 * ci), height: hitW)
                d.onDrag = { [weak self, weak node] delta in
                    if let self, let node { self.resize(node: node, gap: i, span: span, by: delta) }
                }
                d.onDragEnded = { [weak self] in self?.browser?.persistSplitLayout() }
                window?.invalidateCursorRects(for: d)            // keep the resize cursor tracking the new frame
                if horizontal { pos += dw } else { pos -= dw }
            }
        }
    }

    /// Dock/undock DevTools (split inside the card) for a tab's pane — Develop ▸ Toggle Developer Tools.
    func toggleDevTools(for id: UUID) {
        // Internal tool views (terminal / agent / editor / …) are native surfaces, NOT web pages — no
        // DevTools, ever (⌘⌥I / Inspect must do nothing on them).
        guard browser?.info(id)?.kind != .tool else { return }
        guard let pv = panes[id] else { return }
        if pv.hasDevTools { closeDevTools(for: pv); return }
        if id == undockedTabId { closeUndockedDevTools(); return }
        openDevTools(for: id)
    }

    /// Close + destroy the docked DevTools (Swift view + the engine's front-end) so reopening works.
    func closeDevTools(for pv: PaneView) {
        if let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView {
            engine.closeDevTools?(forInspectedView: inspected)
        }
        pv.setDevTools(nil)
    }

    /// Open the docked DevTools for `id` if it isn't already open (used by right-click Inspect Element,
    /// which should DOCK rather than toggle/close an already-open inspector).
    func openDevTools(for id: UUID) {
        guard browser?.info(id)?.kind != .tool else { return }   // internal views never get DevTools
        guard let pv = panes[id], !pv.hasDevTools else { return }
        // In its own window already: bring that forward (the engine would hand the same front-end to the pane, where it
        // never says where the page goes).
        if id == undockedTabId { undockedView?.window?.makeKeyAndOrderFront(nil); return }
        guard let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView,
              let dt = engine.makeDevToolsView?(forInspectedView: inspected, dockSide: "bottom") ?? nil else {
            NSLog("[Melon] openDevTools: engine returned no docked DevTools view")
            return
        }
        pv.setDevTools(dt, side: engine.preferredDevToolsDockSide?(forInspectedView: inspected) ?? "bottom")
    }

    var paneWithDevTools: PaneView? { panes.values.first { $0.hasDevTools } }
    /// This view holds the DevTools of the page in `inspected`, docked or in its own window (so its dock actions are
    /// for this view).
    func ownsDevTools(of inspected: NSView) -> Bool {
        if dockedPane(of: inspected) != nil { return true }
        return undockedTabId.flatMap { panes[$0] }?.inspectedContentView === inspected
    }
    private func dockedPane(of inspected: NSView) -> PaneView? {
        panes.values.first { $0.hasDevTools && $0.inspectedContentView === inspected }
    }

    /// The CARD (web-content) area of pane `id` in SCREEN coordinates — for anchoring the find bar at
    /// the content's top-right (below the address bar, left of the right rail, per-pane in splits).
    func paneScreenRect(_ id: UUID) -> NSRect? {
        guard let pv = panes[id], !pv.isHidden else { return nil }
        return pv.cardScreenRect()
    }

    /// The tab whose DevTools is currently UNDOCKED into a standalone window (so a dock action from that
    /// window re-docks it instead of just shuffling inside the popup).
    private var undockedTabId: UUID?
    private weak var undockedView: NSView?   // its front-end, to find its window among other tabs' ones

    private func closeUndockedDevTools() {
        guard let tid = undockedTabId else { return }
        undockedTabId = nil                          // clear FIRST (window-close re-fires "close")
        if let undockedView { DevToolsWindowHost.close(showing: undockedView) }
        if let pv = panes[tid], let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView {
            engine.closeDevTools?(forInspectedView: inspected)   // dispose the undocked front-end
        }
    }

    /// React to a dock action invoked from WITHIN the DevTools front-end (its ⋮ menu / close button), or
    /// a relayed `bounds:x,y,w,h` telling us where to put the inspected page inside the docked layout. `inspected` is
    /// the view of that front-end's page (nil only from the test hook: whichever DevTools is here).
    func applyDevToolsDockAction(_ action: String, for inspected: NSView? = nil) {
        // Actions coming from an UNDOCKED DevTools window: re-dock into the pane (close → dispose). The
        // front-end boots thinking it's docked and then reports `undocked` during init, firing a spurious
        // "undock" (and `bounds:` layout) action; those must NOT tear the just-opened window down — only an
        // explicit close (its × ) or a re-dock request acts. (This was the immediate auto-close bug.)
        let docked = inspected.map { dockedPane(of: $0) } ?? paneWithDevTools
        if docked == nil, let tid = undockedTabId,
           inspected == nil || panes[tid]?.inspectedContentView === inspected {
            guard action == "close" || action.hasPrefix("dock-") else { return }
            closeUndockedDevTools()
            if action.hasPrefix("dock-") {
                openDevTools(for: tid)                    // rebuild a fresh docked front-end
                let side = String(action.dropFirst("dock-".count))
                panes[tid]?.setDevToolsDockSide(["bottom", "right", "left"].contains(side) ? side : "bottom")
            }
            return
        }
        guard let pv = docked else { return }
        if action.hasPrefix("bounds:") {
            let nums = action.dropFirst("bounds:".count).split(separator: ",").compactMap { Double($0) }
            if nums.count == 4 {
                pv.setInspectedPageRect(CGRect(x: nums[0], y: nums[1], width: nums[2], height: nums[3]))
            }
            return
        }
        switch action {
        case "close":       closeDevTools(for: pv)
        case "dock-bottom": pv.setDevToolsDockSide("bottom")
        case "dock-right":  pv.setDevToolsDockSide("right")
        case "dock-left":   pv.setDevToolsDockSide("left")
        case "undock":
            guard let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView else {
                pv.setDevTools(nil); return
            }
            let tid = pv.tabId
            closeDevTools(for: pv)   // dispose the docked front-end before making the undocked one
            if let win = engine.makeDevToolsView?(forInspectedView: inspected, dockSide: "undocked") ?? nil {
                DevToolsWindowHost.show(win) { [weak self] in
                    // Window closed by its × — drop the undocked front-end + state.
                    guard let self, self.undockedTabId == tid else { return }
                    self.undockedTabId = nil
                    if let pv = self.panes[tid], let engine = EngineBridge.shared.engine, let inspected = pv.inspectedContentView {
                        engine.closeDevTools?(forInspectedView: inspected)
                    }
                }
                undockedTabId = tid
                undockedView = win
            }
        default:
            NSLog("%@", "[Melon] applyDevToolsDockAction: unknown action '\(action)'")
        }
    }

}

/// The content shown for a Space with no open tabs — a minimal, on-brand start state (mirrors the
/// melon://start page). The "go somewhere" surface is the command bar (⌘T / ⌘L), so this is just a hint;
/// it deliberately does NOT add a real tab to the sidebar.
private struct EmptyContentView: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the page corners
    @ObservedObject var browser: BrowserModel
    var body: some View {
        let light = Theme.isLight
        let ink: Color = light ? Color(white: 0.09) : .white
        let card = RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
        ZStack {
            // The start page's shade over the window's own background, with the same few pixels of shadow from the top
            // edge and a hair from the sides; the card's clip gives the one corner shape.
            card.fill(light ? Color.white.opacity(0.46) : Color.black.opacity(0.24))
            VStack(spacing: 0) {
                LinearGradient(colors: [.black.opacity(light ? 0.07 : 0.26), .clear], startPoint: .top, endPoint: .bottom)
                    .frame(height: light ? 5 : 6)
                Spacer(minLength: 0)
            }
            HStack(spacing: 0) {
                LinearGradient(colors: [.black.opacity(light ? 0.035 : 0.12), .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 3)
                Spacer(minLength: 0)
                LinearGradient(colors: [.clear, .black.opacity(light ? 0.035 : 0.12)], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 3)
            }
            card.strokeBorder(Color.black.opacity(0.14), lineWidth: 0.5)
            VStack(spacing: 6) {
                Text(StartPage.dateLine()).font(.system(size: 13)).foregroundStyle(ink.opacity(0.62))
                Text(StartPage.greeting()).font(.system(size: 34, weight: .semibold)).tracking(-1)
                    .foregroundStyle(ink.opacity(0.94))
                Text(L10n.t("This Space has no tabs yet.")).font(.system(size: 13)).foregroundStyle(ink.opacity(0.62)).padding(.top, 4)
                HStack(spacing: 18) {
                    hint("⌘ T", L10n.t("Command bar"), ink); hint("⌘ L", L10n.t("Open a URL"), ink)
                }
                .padding(.top, 18)
            }
            .offset(y: -14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // A card on the Space color, like a web page would be.
        .clipShape(card)
        .padding(Theme.cardInset)
    }
    private func hint(_ key: String, _ label: String, _ ink: Color) -> some View {
        HStack(spacing: 7) {
            Text(key).font(.system(size: 11, weight: .medium)).foregroundStyle(ink.opacity(0.62))
                .padding(.horizontal, 7).padding(.vertical, 3)
                .background(ink.opacity(0.08), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ink.opacity(0.16), lineWidth: 0.5))
            Text(label).font(.system(size: 12)).foregroundStyle(ink.opacity(0.56))
        }
    }
}

/// A draggable split divider — the cursor shows the resize affordance and drags resize the adjacent
/// panes. The gutter itself is transparent so the space-color frame shows between the cards (Arc).
@MainActor
final class DividerView: NSView {
    var axis: SplitAxis = .horizontal
    var onDrag: ((CGFloat) -> Void)?
    var onDragEnded: (() -> Void)?
    /// What VoiceOver calls it, when it isn't between two panes.
    var label: String?

    private var cursor: NSCursor { axis == .horizontal ? .resizeLeftRight : .resizeUpDown }

    // Cursor reliability (the bug where the gap didn't always show "resize", esp. at the centre): cursor
    // RECTS alone are flaky over a moving view that overlaps the web content's own cursor tracking. A
    // `.cursorUpdate` tracking area + `cursorUpdate(with:)` deterministically wins whenever the pointer is
    // over the divider — at any point along it, including the centre and grid junctions.
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero,
            options: [.cursorUpdate, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func resetCursorRects() { addCursorRect(bounds, cursor: cursor) }
    override func cursorUpdate(with event: NSEvent) { cursor.set() }
    override func mouseEntered(with event: NSEvent) { cursor.set() }

    private var lastDrag: NSPoint?
    // CLAIM the mouse-down (don't call super) so the divider owns the whole drag gesture. Without this the
    // event falls through to the adjacent PaneView's mouseDown → focusPane, which switches the active pane
    // and aborts the resize. We track the pointer in WINDOW coords (where y grows up) and diff it, rather
    // than `event.deltaY` whose sign is device-dependent — that was making the vertical resize run backwards.
    override func mouseDown(with event: NSEvent) { lastDrag = event.locationInWindow }

    // MARK: Accessibility + keyboard — a splitter VoiceOver can find and arrow keys can resize.
    override var acceptsFirstResponder: Bool { true }
    override func isAccessibilityElement() -> Bool { !isHidden }
    override func accessibilityRole() -> NSAccessibility.Role? { .splitter }
    override func accessibilityLabel() -> String? { label ?? (axis == .horizontal ? L10n.t("Resize panes side by side") : L10n.t("Resize panes top and bottom")) }
    override func accessibilityHelp() -> String? { label == nil ? L10n.t("Use the arrow keys to resize the neighbouring panes") : L10n.t("Use the arrow keys to resize") }
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? {
        let (grow, shrink) = axis == .horizontal ? (L10n.t("Move divider right"), L10n.t("Move divider left")) : (L10n.t("Move divider down"), L10n.t("Move divider up"))
        return [NSAccessibilityCustomAction(name: grow) { [weak self] in self?.nudge(24); return true },
                NSAccessibilityCustomAction(name: shrink) { [weak self] in self?.nudge(-24); return true }]
    }
    private func nudge(_ d: CGFloat) { onDrag?(d); onDragEnded?() }
    override func drawFocusRingMask() { NSBezierPath(rect: bounds).fill() }
    override var focusRingMaskBounds: NSRect { bounds }
    override func keyDown(with event: NSEvent) {
        let step: CGFloat = event.modifierFlags.contains(.shift) ? 64 : 16
        switch (axis, event.keyCode) {
        case (.horizontal, 123): nudge(-step)   // ←
        case (.horizontal, 124): nudge(step)    // →
        case (.vertical, 126):   nudge(-step)   // ↑
        case (.vertical, 125):   nudge(step)    // ↓
        default: super.keyDown(with: event)
        }
    }
    override func mouseDragged(with event: NSEvent) {
        let p = event.locationInWindow
        defer { lastDrag = p }
        guard let prev = lastDrag else { return }
        // horizontal split → fr[gap] is the LEFT pane, grows as the pointer moves right (+Δx);
        // vertical split   → fr[gap] is the TOP pane, grows as the pointer moves down (−Δy, since y grows up).
        onDrag?(axis == .horizontal ? p.x - prev.x : prev.y - p.y)
    }
    override func mouseUp(with event: NSEvent) { lastDrag = nil; onDragEnded?() }
}

/// One content pane: an integrated header (address bar) bound to THIS pane's tab on top, a rounded web
/// card below, and a focus ring when split. The header tint matches the space frame so it reads as
/// chrome, not a separate widget.
@MainActor
final class PaneView: NSView {
    let tabId: UUID
    private weak var browser: BrowserModel?
    private let headerHost: DragHostingView<PaneHeader>
    private let toolHeaderHost: DragHostingView<ToolHeader>
    private let card = NSView()
    /// The card's drop shadow, masked to outside the card: a shadow from a path also fills the path, which would darken
    /// a see-through page (the start page) from underneath.
    private let shadowLayer = CALayer()
    private let shadowMask = CAShapeLayer()
    private var content: NSView?
    private var devToolsView: NSView?
    private var ringShown = false
    private var split = false
    /// True when this pane sits at the WINDOW's top edge (a single tab, a side-by-side column, or the top row
    /// of a stack). Only then does the header carry the window-drag strip + a top margin; a STACKED pane
    /// (below another) drops both, so the gap between two stacked tabs is just the resize gutter — not an
    /// empty draggable band. Set by `TabHostView` as it lays the panes out.
    var atWindowTop = true {
        didSet { if atWindowTop != oldValue { needsLayout = true } }   // re-lays the window-drag strip + header
    }
    /// The header is JUST the address row — the window-drag strip is a SEPARATE band ABOVE it (owned by the
    /// pane, not the header) so dragging the header never moves the window.
    private var sidebarHidden: Bool { browser?.chromeInset.sidebarHidden ?? false }
    private var headerH: CGFloat {
        Theme.look.address == .sidebar && !sidebarHidden ? 26 : Theme.addressRowHeight
    }
    /// Internal tool views (terminal / screenshot / editor …) show a slim TOOL header (icon + name +
    /// zoom) instead of the address bar.
    private var toolMode = false
    func setToolMode(_ on: Bool) {
        guard toolMode != on else { return }
        toolMode = on
        headerHost.isHidden = on
        toolHeaderHost.isHidden = !on
        needsLayout = true
    }
    /// HTML5 element fullscreen (e.g. a YouTube video): lay the content card EDGE-TO-EDGE with no header /
    /// inset / rounding, so the fullscreen element (which Blink sizes to fill the WebContents) fills the
    /// window — previously the card kept its header + margins, so the "fullscreen" video had chrome around it.
    private var fullscreen = false
    func setFullscreen(_ on: Bool) {
        guard fullscreen != on else { return }
        fullscreen = on
        card.layer?.cornerRadius = on ? 0 : Theme.cardRadius
        needsLayout = true
    }

    init(browser: BrowserModel, tabId: UUID, openCommandBar: @escaping () -> Void, menu: @escaping () -> AnyView) {
        self.tabId = tabId
        self.browser = browser
        self.headerHost = DragHostingView(rootView: PaneHeader(
            browser: browser, tabId: tabId, openCommandBar: openCommandBar, menu: menu))
        self.toolHeaderHost = DragHostingView(rootView: ToolHeader(browser: browser, tabId: tabId, menu: menu))
        super.init(frame: .zero)
        wantsLayer = true
        // Soft drop shadow so the card floats (Arc). The shadow lives on a layer under the rounded card; its path and
        // mask are set in layout().
        shadowLayer.shadowColor = NSColor.black.cgColor
        // Kept inside the card's margin: the split clips this pane, so a wider blur was cut into a hard line beside the sidebar.
        shadowLayer.shadowOpacity = 0.20
        shadowLayer.shadowRadius = 4
        shadowLayer.shadowOffset = NSSize(width: 0, height: -1)
        shadowMask.fillRule = .evenOdd
        shadowLayer.mask = shadowMask
        layer?.insertSublayer(shadowLayer, at: 0)
        card.wantsLayer = true
        card.layer?.cornerCurve = .continuous
        card.layer?.cornerRadius = Theme.cardRadius
        card.layer?.masksToBounds = true
        addSubview(card)
        addSubview(headerHost)
        addSubview(toolHeaderHost)
        toolHeaderHost.isHidden = true
        // Page margin, corners and the address bar's place change from Settings: re-lay out at once.
        layoutObserver = NotificationCenter.default.addObserver(forName: .melonChromeLayoutChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if !self.fullscreen && !self.recordingFlat { self.card.layer?.cornerRadius = Theme.cardRadius }
                self.needsLayout = true
            }
        }
        // Both headers are tab DRAG HANDLES (drag the header → move the tab across panes / to the sidebar),
        // and the floating placeholder is the tab's sidebar entry — same as a sidebar drag.
        let tid = tabId
        headerHost.dragTabID = { tid }
        toolHeaderHost.dragTabID = { tid }
        headerHost.dragImageProvider = { [weak self] in self?.tabEntryDragImage() }
        toolHeaderHost.dragImageProvider = { [weak self] in self?.tabEntryDragImage() }
        updateBorder()
    }
    required init?(coder: NSCoder) { fatalError() }

    /// Render the tab's sidebar "tab entry" (favicon + title pill) to an image for the header drag.
    private func tabEntryDragImage() -> NSImage? {
        guard let info = browser?.info(tabId) else { return nil }
        let renderer = ImageRenderer(content: TabEntryDragView(tab: info, accentHex: browser?.accentHex))
        renderer.scale = window?.backingScaleFactor ?? 2
        return renderer.nsImage
    }

    func setContent(_ view: NSView) {
        guard content !== view else { return }
        content?.removeFromSuperview()
        content = view
        view.frame = card.bounds
        view.autoresizingMask = [.width, .height]
        card.addSubview(view)
    }

    /// The web-content view (for giving it keyboard focus on tab switch).
    var contentForFocus: NSView? { content }
    /// Whether the engine was last told this pane's page is visible (so "hidden" is sent once, on the change).
    var engineVisible = false

    /// The card (web-content) rect in SCREEN coordinates.
    func cardScreenRect() -> NSRect? {
        guard let win = window else { return nil }
        return win.convertToScreen(convert(card.frame, to: nil))
    }

    /// Square off the card corners while recording so a screen-capture of the tab is a clean rectangle
    /// (the rounded card otherwise leaves the window's space-color bleeding into the recorded corners).
    /// Also suppresses the accent focus ring for the duration — the 2px ring is painted on the card's
    /// outer edge, so a tab recording would otherwise capture the colored outline around the active pane.
    func setCardCornersFlat(_ flat: Bool) {
        card.layer?.cornerRadius = flat ? 0 : Theme.cardRadius
        recordingFlat = flat
        updateBorder()
    }
    private var recordingFlat = false
    private var layoutObserver: NSObjectProtocol?

    /// A pane kept for a tab that isn't on screen. Its headers leave the view tree meanwhile (the page stays, so a
    /// running terminal never relays out): with dozens of tabs open, their SwiftUI headers otherwise redraw on every
    /// change to the browser and get re-laid out at every step of a window resize, though none of them shows.
    private var parked = false
    func setParked(_ p: Bool) {
        guard parked != p else { return }
        parked = p
        if p {
            headerHost.removeFromSuperview(); toolHeaderHost.removeFromSuperview()
        } else {
            addSubview(headerHost); addSubview(toolHeaderHost)
            needsLayout = true
        }
    }

    private var headerHidden = false
    /// Hide this pane's header (address bar / tool title) so the card fills the pane — a compact, chrome-less
    /// view toggled per-tab from the sidebar. Works for both web and native-tool panes.
    func setHeaderHidden(_ hidden: Bool) {
        guard headerHidden != hidden else { return }
        headerHidden = hidden
        needsLayout = true
    }

    // Show the accent focus ring only when split (with one pane there's nothing to disambiguate).
    func setFocused(_ f: Bool, split: Bool) {
        let ring = f && split
        let changed = (ringShown != ring) || (self.split != split)
        self.split = split
        headerHost.rootView.split = split          // header shows the close-pane control only when split
        toolHeaderHost.rootView.split = split
        guard changed else { return }
        ringShown = ring; updateBorder(); needsLayout = true
    }

    // Docked DevTools (chrome's model): the front-end view fills the WHOLE card and the inspected page
    // is positioned at the sub-rect the front-end requests (`inspectedPageRect`, relayed from the engine's
    // SetInspectedPageBounds). This avoids the blank gap the old manual side-by-side split produced.
    var hasDevTools: Bool { devToolsView != nil }
    var inspectedContentView: NSView? { content }
    private(set) var devToolsDockSide = "bottom"
    /// The front-end's requested page rect (top-left origin, DIPs, within the card). nil → page fills card.
    private var inspectedPageRect: CGRect?
    func setDevTools(_ v: NSView?, side: String = "bottom") {
        if let old = devToolsView, old !== v { old.removeFromSuperview() }
        devToolsView = v
        devToolsDockSide = side
        if v == nil { inspectedPageRect = nil }
        if let v {
            v.autoresizingMask = []
            card.addSubview(v, positioned: .below, relativeTo: content)  // page stays IN FRONT of DevTools
        }
        needsLayout = true
    }
    /// Position the inspected page where the docked front-end wants it (top-left origin, DIPs).
    func setInspectedPageRect(_ rect: CGRect) {
        inspectedPageRect = rect
        needsLayout = true
    }
    func setDevToolsDockSide(_ side: String) {
        guard devToolsView != nil, devToolsDockSide != side else { return }
        devToolsDockSide = side
        needsLayout = true
    }

    private func updateBorder() {
        // Arc's content card is borderless — it floats on a soft drop shadow alone. Only the split
        // focus ring draws an accent border, to disambiguate which pane is active.
        let accent = Theme.nsAccent(browser?.accentHex)
        let show = ringShown && !recordingFlat   // hide the ring while recording so it isn't captured
        // Otherwise a hairline, so a white page doesn't bleed into a pale frame or a bright glass desktop.
        card.layer?.borderColor = (show ? accent.withAlphaComponent(0.7) : NSColor.black.withAlphaComponent(0.14)).cgColor
        card.layer?.borderWidth = show ? 2 : 0.5
    }
    /// Re-read the Space accent and repaint the focus outline (public so the host can force a refresh on a
    /// Space switch even when the ring/split state itself didn't change).
    func applyAccentOutline() { updateBorder() }

    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        if fullscreen {
            // Element fullscreen: card fills the pane edge-to-edge, headers hidden, no shadow.
            headerHost.isHidden = true
            toolHeaderHost.isHidden = true
            card.frame = bounds
            content?.frame = card.bounds
            shadowLayer.shadowPath = nil
            return
        }
        // Restore the correct header on exit (fullscreen hid both; setToolMode set which one shows). When
        // the header is HIDDEN (compact view), both stay hidden and the card fills the pane.
        // With the address in the sidebar, a lone pane has nothing to put up here. A split keeps per-pane headers, since
        // each pane has its own address; so does a hidden sidebar, or the page would have no controls at all.
        let headerHidden = self.headerHidden
            || (Theme.look.address == .sidebar && !split && !sidebarHidden)
        headerHost.isHidden = toolMode || headerHidden
        toolHeaderHost.isHidden = !toolMode || headerHidden
        // Split panes use a HALF inset on every edge, so the visible gutter between two cards (and from the
        // window) is roughly halved (the user found the split gap too wide); a single floating card keeps
        // the full Arc margin.
        let inset = split ? (Theme.cardInset / 2) : Theme.cardInset
        // A pane at the WINDOW's top edge reserves a thin EMPTY band above its header — the window-drag /
        // double-click-maximize strip (owned by the pane, see mouseDown). The header sits BELOW it, so
        // dragging the header never moves the window. A stacked pane has no strip (sits flush to the divider).
        // Hidden header → no header height and no gap, so the card runs to the top inset.
        let hH = headerHidden ? 0 : headerH
        // Whatever its height, a top header stays centered on the line the traffic lights sit on.
        let topMargin: CGFloat = atWindowTop ? (headerHidden ? inset : Theme.chromeCenterY - hH / 2) : 0
        // The clear gap between the address bar and its card (the Arc float). Tightened so the address bar
        // hugs its page instead of leaving a wide band.
        let gap = headerHidden ? 0 : min(inset, 4)
        if !headerHidden {
            let activeHeader: NSView = toolMode ? toolHeaderHost : headerHost
            activeHeader.frame = NSRect(x: inset, y: h - hH - topMargin, width: max(0, w - inset * 2), height: hH)
            updateHeaderChrome(headerX: inset)
        }
        let cardTop = h - hH - topMargin - gap
        card.frame = NSRect(x: inset, y: inset, width: max(0, w - inset * 2), height: max(0, cardTop - inset))
        updateBorder()
        if let dt = devToolsView {
            // The DevTools front-end fills the whole card; the page goes where the front-end asked.
            let cb = card.bounds
            dt.frame = cb
            // Use the relayed rect only while it still fits the current card — on a window resize the
            // old rect is stale (smaller than the new card) and would leave a blank strip until the
            // front-end relays a fresh one; fall back to filling the card in that window.
            if let r = inspectedPageRect, r.width > 1, r.height > 1,
               r.maxX <= cb.width + 2, r.maxY <= cb.height + 2 {
                // Flip top-left (web) → bottom-left (AppKit). r is in DIPs within the card.
                content?.frame = NSRect(x: r.minX, y: cb.height - r.minY - r.height,
                                        width: r.width, height: r.height)
            } else if inspectedPageRect == nil {
                // No layout from the front-end yet: leave it room on its own dock side so DevTools shows at once there
                // (the page, in front, would otherwise cover it until — or if never — the bounds arrive).
                if devToolsDockSide == "bottom" {
                    let dh = (cb.height * 0.4).rounded()
                    content?.frame = NSRect(x: 0, y: dh, width: cb.width, height: cb.height - dh)
                } else {
                    let dw = (cb.width * 0.4).rounded()
                    content?.frame = NSRect(x: devToolsDockSide == "left" ? dw : 0, y: 0, width: cb.width - dw, height: cb.height)
                }
            } else {
                content?.frame = cb   // stale bounds (window resized) → page fills the card until fresh ones
            }
        } else {
            content?.frame = card.bounds
        }
        let cardPath = CGPath(roundedRect: card.frame, cornerWidth: Theme.cardRadius, cornerHeight: Theme.cardRadius, transform: nil)
        CATransaction.begin(); CATransaction.setDisableActions(true)
        if layer?.sublayers?.first !== shadowLayer { layer?.insertSublayer(shadowLayer, at: 0) }   // stays under the card
        shadowLayer.frame = bounds
        shadowLayer.shadowPath = cardPath
        let outside = CGMutablePath()
        outside.addRect(bounds.insetBy(dx: -20, dy: -20))
        outside.addPath(cardPath)
        shadowMask.path = outside
        CATransaction.commit()
    }

    /// Tells the headers whether they carry the sidebar's controls, and how far to stand off the overlaid toggle: only a
    /// top-row pane that starts under it does.
    private func updateHeaderChrome(headerX: CGFloat) {
        let hidden = sidebarHidden
        var leading: CGFloat = 0
        if hidden, atWindowTop, let end = browser?.chromeInset.toggleEnd, end > 0, window != nil {
            // How far the header starts from the sidebar's side of the window (the right one right to left).
            let x = L10n.isRightToLeft
                ? (window?.contentView?.bounds.width ?? 0) - convert(NSPoint(x: bounds.width - headerX, y: 0), to: nil).x
                : convert(NSPoint(x: headerX, y: 0), to: nil).x
            leading = max(0, end + ChromeMetrics.spacing - x - ChromeMetrics.edge)
        }
        if headerHost.rootView.sidebarHidden != hidden || headerHost.rootView.leadingInset != leading {
            headerHost.rootView.sidebarHidden = hidden; headerHost.rootView.leadingInset = leading
        }
        if toolHeaderHost.rootView.sidebarHidden != hidden || toolHeaderHost.rootView.leadingInset != leading {
            toolHeaderHost.rootView.sidebarHidden = hidden; toolHeaderHost.rootView.leadingInset = leading
        }
    }

    // The pane never auto-moves the window from its background — only the explicit top strip below does, so
    // dragging anywhere else (margins, header) can't move the window.
    override var mouseDownCanMoveWindow: Bool { false }

    // A pane is an accessibility group named after its tab, so VoiceOver users can jump between panes and
    // hear which one holds the content they are reading.
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? {
        guard let t = browser?.info(tabId) else { return L10n.t("Pane") }
        let name = t.displayTitle.isEmpty ? L10n.t("New Tab") : t.displayTitle
        return split ? L10n.t("Pane: {name}", ["name": name]) : name
    }

    override func mouseDown(with event: NSEvent) {
        // The thin EMPTY band at the very top of a top-edge pane (above the header) is the window-control
        // strip: double-click maximizes, a drag moves the WINDOW. The header below is a separate view, so
        // this never fires for a click on the address bar — dragging a tab can't move the window.
        let y = convert(event.locationInWindow, from: nil).y
        // A double-click on the header's empty space (around the address bar, a dimmed button, the mini app's title)
        // is a double-click on the title bar too, as in every Mac app: the header doesn't use it, so it lands here.
        if atWindowTop, event.clickCount == 2, y >= card.frame.maxY, let w = window {
            MelonWindowZoom.titleBarDoubleClick(w)
            return
        }
        if atWindowTop, y >= bounds.height - Theme.headerDragStrip, let w = window {
            if event.clickCount == 2 {
                MelonWindowZoom.titleBarDoubleClick(w)
            } else {
                w.performDrag(with: event)   // drag the window from the strip
            }
            return
        }
        browser?.focusPane(tabId)
        // Not passed on: a click the header didn't use (a disabled back button, the gap around the address bar, the
        // mini app's title) would reach the window, which drags itself from anywhere in its 50 pt title-bar band.
    }

    /// Dev capture: the Chromium-rendered PNG of this pane's content + the card's frame in `coord`.
    func engineSnapshot(in coord: NSView) -> (NSImage, NSRect, CGFloat)? {
        guard let content = card.subviews.first,
              let engine = EngineBridge.shared.engine,
              let data = engine.snapshotPNG?(for: content) ?? nil,
              let img = NSImage(data: data) else { return nil }
        return (img, card.convert(card.bounds, to: coord), card.layer?.cornerRadius ?? 0)
    }

    /// A DOWNSCALED content thumbnail (for the ⌃Tab switcher previews), handed to `done` on the main thread; nil if
    /// the engine can't capture this pane (off-screen / not yet rendered) — the switcher then falls back to a favicon
    /// card. The engine is asked without waiting, so a page that hasn't painted can't hold the window up.
    func thumbnail(maxWidth: CGFloat = 360, done: @escaping (NSImage?) -> Void) {
        guard let content = card.subviews.first, let engine = EngineBridge.shared.engine else { return done(nil) }
        let finish: (Data?) -> Void = { data in done(data.flatMap { Self.scaled($0, maxWidth: maxWidth) }) }
        // A small frame (2× the card for Retina): a full-size read-back and encode of a 5K window is slow.
        if let later = engine.snapshotPNG(for:maxPixelWidth:done:) {
            later(content, Int(maxWidth * 2)) { data in DispatchQueue.main.async { finish(data) } }
        } else if let scaled = engine.snapshotPNG(for:maxPixelWidth:) {
            finish(scaled(content, Int(maxWidth * 2)))      // an older engine: it waits, pumping the run loop
        } else {
            finish(engine.snapshotPNG?(for: content) ?? nil)
        }
    }

    private static func scaled(_ data: Data, maxWidth: CGFloat) -> NSImage? {
        guard let img = NSImage(data: data), img.size.width > 1 else { return nil }
        let scale = min(1, maxWidth / img.size.width)
        if scale > 0.999 { return img }
        let size = NSSize(width: (img.size.width * scale).rounded(), height: (img.size.height * scale).rounded())
        let out = NSImage(size: size)
        out.lockFocus()
        NSGraphicsContext.current?.imageInterpolation = .medium
        img.draw(in: NSRect(origin: .zero, size: size))
        out.unlockFocus()
        return out
    }
}

/// An NSHostingView whose TITLE-BAR STRIP (a slim band at the very top, above the address bar / tool
/// name) drags the window and double-click-zooms — but the address-bar row itself does NOT, so clicking
/// or dragging on/around the address bar never moves or maximizes the window. We drive dragging per-point
/// (rather than `mouseDownCanMoveWindow`, which is all-or-nothing for the whole view).
/// Explicit maximize⇄restore toggle for a double-clicked title bar. `NSWindow.zoom(nil)` proved
/// unreliable here (its "is this the standard frame?" comparison vs the visibleFrame is fuzzy, so the
/// first double-click sometimes restored instead of maximizing). We track the pre-maximize frame and
/// toggle deterministically against the screen's visibleFrame.
@MainActor
enum MelonWindowZoom {
    private static var saved: [ObjectIdentifier: NSRect] = [:]

    /// A double-click on the title bar, as the person set it in System Settings ▸ Desktop & Dock ("Double-click a
    /// window's title bar to"): fill the screen (and back), minimize, or nothing.
    static func titleBarDoubleClick(_ w: NSWindow) {
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": w.miniaturize(nil)
        case "None":     break
        default:         toggle(w)
        }
    }

    /// Fill the screen's visible area, or go back to the size it had before. A window that already fills it with no
    /// size to go back to (it was saved that way, or resized by hand) shrinks to a centered, comfortable size.
    static func toggle(_ w: NSWindow) {
        guard w.styleMask.contains(.resizable), !w.styleMask.contains(.fullScreen), let vf = w.screen?.visibleFrame else { return }
        let key = ObjectIdentifier(w)
        let maximized = abs(w.frame.width - vf.width) < 32 && abs(w.frame.height - vf.height) < 32
        if maximized {
            var prev = saved.removeValue(forKey: key) ?? .zero
            if prev.width < 200 || prev.height < 200 || (abs(prev.width - vf.width) < 32 && abs(prev.height - vf.height) < 32) {
                let size = NSSize(width: max(w.minSize.width, (vf.width * 0.8).rounded()),
                                  height: max(w.minSize.height, (vf.height * 0.85).rounded()))
                prev = NSRect(x: vf.midX - size.width / 2, y: vf.midY - size.height / 2, width: size.width, height: size.height)
            }
            w.setFrame(prev, display: true, animate: true)
        } else {
            saved[key] = w.frame
            w.setFrame(vf, display: true, animate: true)
        }
    }
}

final class DragHostingView<V: View>: NSHostingView<V> {
    /// The window-drag strip height — used ONLY by the SIDEBAR header (its top band moves the window). A
    /// PANE header has NONE: its window-control strip is a separate band ABOVE it, owned by `PaneView`.
    var titleStrip: CGFloat = Theme.headerDragStrip

    /// Set by the hosting `PaneView`: the tab this header represents. When non-nil this header is ENTIRELY a
    /// TAB drag handle — dragging anywhere on it past a small threshold starts a `surf.melon.tab` drag
    /// (handled in AppKit so it NEVER moves the window). Clicks pass through to SwiftUI (URL prompt / buttons).
    var dragTabID: (() -> UUID?)?
    /// Set by `PaneView`: the floating drag IMAGE — the tab's sidebar "tab entry" (favicon + title pill), so
    /// dragging a tab from its header looks identical to dragging it from the sidebar.
    var dragImageProvider: (() -> NSImage?)?
    private var pressOrigin: NSPoint?
    private let dragSource = TabDragSource()

    override var mouseDownCanMoveWindow: Bool { false }

    /// True when the event lands in the top strip (non-flipped view → the top is high-y).
    private func inTitleStrip(_ event: NSEvent) -> Bool {
        convert(event.locationInWindow, from: nil).y >= bounds.height - titleStrip
    }

    override func mouseDown(with event: NSEvent) {
        if dragTabID?() != nil {
            // PANE header: the WHOLE header is a tab-drag handle — it never moves the window (that's the
            // strip above it, owned by PaneView). A click falls through to SwiftUI; a real drag becomes a
            // tab drag in mouseDragged.
            pressOrigin = event.locationInWindow
            super.mouseDown(with: event)
            return
        }
        // SIDEBAR header: the top strip drags the WINDOW / double-click maximizes; below it, clicks pass.
        if inTitleStrip(event) {
            if event.clickCount == 2, let w = window {
                MelonWindowZoom.titleBarDoubleClick(w)
                return
            }
            window?.performDrag(with: event); return
        }
        super.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        if let origin = pressOrigin, let id = dragTabID?(),
           hypot(event.locationInWindow.x - origin.x, event.locationInWindow.y - origin.y) >= 5 {
            pressOrigin = nil
            beginTabDrag(id, with: event)
            return
        }
        super.mouseDragged(with: event)
    }

    override func mouseUp(with event: NSEvent) { pressOrigin = nil; super.mouseUp(with: event) }

    /// Lift the tab out as a `surf.melon.tab` drag — the SAME drag every target accepts (pane edges → grid
    /// rearrange, sidebar → reorder/detach/combine), with the tab's sidebar-entry image as the placeholder.
    /// Esc or a drop on nothing animates it back (only a committed drop moves it).
    private func beginTabDrag(_ id: UUID, with event: NSEvent) {
        SidebarDragged.finish(); TabDragState.dragged = id
        let pb = NSPasteboardItem()
        pb.setData(Data(id.uuidString.utf8), forType: NSPasteboard.PasteboardType("surf.melon.tab"))
        let item = NSDraggingItem(pasteboardWriter: pb)
        let img = dragImageProvider?() ?? headerSnapshot()
        let size = img?.size ?? NSSize(width: max(120, bounds.width * 0.8), height: bounds.height)
        let p = convert(event.locationInWindow, from: nil)
        item.setDraggingFrame(NSRect(x: p.x - size.width / 2, y: p.y - size.height / 2,
                                     width: size.width, height: size.height),
                              contents: img)
        let session = beginDraggingSession(with: [item], event: event, source: dragSource)
        session.animatesToStartingPositionsOnCancelOrFail = true
    }

    /// A faded bitmap of the header bar — fallback drag image if no tab-entry image is provided.
    private func headerSnapshot() -> NSImage? {
        guard bounds.width > 1, let rep = bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        cacheDisplay(in: bounds, to: rep)
        let img = NSImage(size: bounds.size)
        img.addRepresentation(rep)
        return img
    }
}

/// The dragging-source for a pane header's tab drag. A dedicated (non-generic) object, since the generic
/// `DragHostingView` can't add the `@objc` `NSDraggingSource` witnesses an extension would require.
final class TabDragSource: NSObject, NSDraggingSource {
    func draggingSession(_ session: NSDraggingSession,
                         sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        TabDragState.dragged = nil
    }
}

/// Hosts an UNDOCKED DevTools front-end in its own standard window (Develop ▸ Detach).
@MainActor
final class DevToolsWindowHost: NSObject, NSWindowDelegate {
    static let shared = DevToolsWindowHost()
    private var windows: [NSWindow] = []

    private var closeHandlers: [ObjectIdentifier: () -> Void] = [:]

    static func show(_ view: NSView, level: NSWindow.Level = .normal, onClose: (() -> Void)? = nil) {
        shared.present(view, onClose: onClose)
        view.window?.level = level
    }
    /// Whether `window` is one of these developer tools windows.
    static func owns(_ window: NSWindow) -> Bool { shared.windows.contains { $0 === window } }
    /// Close the one window showing `view` (re-docking or ⌘⌥I: a programmatic teardown, so its onClose doesn't fire).
    static func close(showing view: NSView) {
        guard let win = view.window, shared.windows.contains(where: { $0 === win }) else { return }
        shared.closeHandlers.removeValue(forKey: ObjectIdentifier(win))
        shared.windows.removeAll { $0 === win }
        win.orderOut(nil)
    }

    private func present(_ view: NSView, onClose: (() -> Void)?) {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 920, height: 620),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable],
                           backing: .buffered, defer: false)
        win.title = L10n.t("Developer Tools")
        win.isReleasedWhenClosed = false
        win.delegate = self
        view.frame = win.contentView?.bounds ?? view.frame
        view.autoresizingMask = [.width, .height]
        win.contentView?.addSubview(view)
        win.center()
        win.makeKeyAndOrderFront(nil)
        windows.append(win)
        if let onClose { closeHandlers[ObjectIdentifier(win)] = onClose }
    }

    func windowWillClose(_ notification: Notification) {
        guard let win = notification.object as? NSWindow else { return }
        windows.removeAll { $0 === win }
        // User closed the window via its × — dispose the front-end (closeAll() already cleared handlers).
        closeHandlers.removeValue(forKey: ObjectIdentifier(win))?()
    }
}
