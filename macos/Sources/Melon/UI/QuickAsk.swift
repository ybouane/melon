import AppKit
import SwiftUI

/// Quick Ask: a question typed in the omnibar, answered by an AI chat (ChatGPT, Claude or Perplexity) in a small floating
/// window in the browser window's bottom-right corner, instead of a web search. Drag its header to move it and its edges
/// to resize it; both are remembered. The chat runs in the Space's own profile (so you're signed in),
/// trimmed to fit the small window. Read the answer and ⎋ it away, or keep it: Expand makes the SAME page a tab (no
/// reload, no second question), Split puts it beside the current tab, Little Melon moves it into a peek.
@MainActor
final class QuickAskController: NSObject, NSWindowDelegate {
    private var panel: QuickAskPanel?
    private var host: WebTabHosting?
    private var hostId = UUID()
    private var provider = ""
    private var parentObservers: [NSObjectProtocol] = []
    private var keyMonitor: Any?
    /// The card has the keyboard: the page commands are its own (PeekCommands.swift).
    func holds(_ window: NSWindow?) -> Bool { panel != nil && window === panel }
    var isFocused: Bool { holds(NSApp.keyWindow) }
    var presentedHost: WebTabHosting? { panel == nil ? nil : host }
    private var styleTimer: Timer?
    /// True while Melon itself places the panel, so only the person's drags change the remembered spot.
    private var placing = false
    private var moveObserver: NSObjectProtocol?

    /// Take the live page out of the panel: `.tab` adopts it as a tab, `.split` beside the current one, `.peek` into a
    /// Little Melon window.
    enum Handoff { case tab, split, peek }
    private var onHandoff: ((Handoff, WebTabHosting, UUID, URL) -> Void)?

    var isOpen: Bool { panel != nil }

    func present(question: String, url: URL, provider: String, over parent: NSWindow, spaceId: String?, incognito: Bool,
                 onHandoff: @escaping (Handoff, WebTabHosting, UUID, URL) -> Void) {
        dismiss(animated: false)
        if !incognito { Telemetry.shared.track("quick_ask", ["provider": provider]) }
        zoomedURL = ""; zoomedWhileLoading = true
        self.provider = provider
        self.question = question
        self.onHandoff = onHandoff
        let id = UUID()
        hostId = id
        let host = TabFactory.make(id: id, spaceId: spaceId, incognito: incognito)
        self.host = host
        host.load(url)
        let model = QuickAskHeaderModel(provider: provider, question: question)
        host.onChange = { [weak self, weak model] info in
            model?.loading = info.isLoading
            self?.rezoom(info)
            self?.restyle()
            if !info.isLoading { self?.submitIfPrefilled() }
        }

        let header = NSHostingView(rootView: QuickAskHeader(
            model: model,
            close: { [weak self] in self?.dismiss() },
            peek: { [weak self] in self?.handoff(.peek) },
            split: { [weak self] in self?.handoff(.split) },
            expand: { [weak self] in self?.handoff(.tab) }))
        let container = QuickAskContainer(header: header, content: host.view)
        container.onResized = { [weak self] in self?.remember() }
        let frame = Self.frame(over: parent)
        container.frame = NSRect(origin: .zero, size: frame.size)

        let panel = QuickAskPanel(contentRect: container.frame, styleMask: [.borderless, .nonactivatingPanel],
                                  backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .floating
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = container; panel.delegate = self
        panel.minSize = Self.minSize
        place(panel, frame)
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
        moveObserver = NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: panel, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.remember() }
        }

        for name in [NSWindow.didResizeNotification, NSWindow.didMoveNotification, NSWindow.didChangeScreenNotification] {
            parentObservers.append(NotificationCenter.default.addObserver(forName: name, object: parent, queue: .main) { [weak self, weak parent] _ in
                MainActor.assumeIsolated {
                    guard let self, let parent, let panel = self.panel else { return }
                    self.place(panel, Self.frame(over: parent))
                }
            })
        }
        // ⎋ closes it even while the chat page has focus (the page would otherwise swallow the key).
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            guard let self, let panel = self.panel, e.window === panel, e.keyCode == 53 else { return e }
            self.dismiss()
            return nil
        }
        // Chat sites are single-page apps that rebuild their DOM: keep the compact styling applied while it loads.
        styleTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.restyle() }
        }

        if !A11y.reduceMotion {
            panel.alphaValue = 0
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().alphaValue = 1
            }
            container.playEntrance()
        }
    }

    static let contentZoom = 0.85
    static let minSize = NSSize(width: 300, height: 320)
    private static let defaultSize = NSSize(width: 380, height: 520)
    private static let defaultMargin = NSSize(width: 14, height: 14)

    /// The remembered size and distance from the window's bottom-right corner, kept inside the window.
    private static func frame(over parent: NSWindow) -> NSRect {
        let area = parent.frame
        let d = UserDefaults.standard
        let size = NSSize(width: d.object(forKey: "quickAsk.width") as? Double ?? defaultSize.width,
                          height: d.object(forKey: "quickAsk.height") as? Double ?? defaultSize.height)
        let margin = NSSize(width: d.object(forKey: "quickAsk.right") as? Double ?? defaultMargin.width,
                            height: d.object(forKey: "quickAsk.bottom") as? Double ?? defaultMargin.height)
        let w = min(max(minSize.width, size.width), max(minSize.width, area.width - 16))
        let h = min(max(minSize.height, size.height), max(minSize.height, area.height - 60))
        let right = min(max(0, margin.width), max(0, area.width - w))
        let bottom = min(max(0, margin.height), max(0, area.height - h))
        return NSRect(x: (area.maxX - right - w).rounded(), y: (area.minY + bottom).rounded(), width: w, height: h)
    }

    private func place(_ panel: NSWindow, _ frame: NSRect) {
        placing = true
        panel.setFrame(frame, display: true)
        placing = false
    }

    /// Save where the person put it, measured from the parent's bottom-right so it follows the window.
    private func remember() {
        guard !placing, let panel, let parent = panel.parent else { return }
        let f = panel.frame, area = parent.frame
        let d = UserDefaults.standard
        d.set(Double(f.width), forKey: "quickAsk.width"); d.set(Double(f.height), forKey: "quickAsk.height")
        d.set(Double(area.maxX - f.maxX), forKey: "quickAsk.right"); d.set(Double(f.minY - area.minY), forKey: "quickAsk.bottom")
    }

    /// The chat reads at the size of the rest of the app, not at a full page's. The zoom is this page's alone (not every
    /// page on the site) and lasts only for the document it was set on, so it's set again on each new one; handoff
    /// gives the page back the site's own zoom.
    private var zoomedURL = ""
    private var zoomedWhileLoading = true
    private func rezoom(_ info: TabInfo) {
        guard let host, info.url != zoomedURL || (zoomedWhileLoading && !info.isLoading) else { return }
        zoomedURL = info.url
        zoomedWhileLoading = info.isLoading
        host.setIsolatedZoom(Self.contentZoom)
    }

    /// The question, for sending it once the chat has loaded.
    private var question = ""

    /// Claude (and ChatGPT) only PREFILL the composer from `?q=`: the question sat there unsent. Once the page shows our
    /// question in its composer on a NEW chat, press its Send button. Idempotent per document (a flag on window), gives up
    /// after 15 s, never sends anything but the question, and leaves a conversation (or Perplexity's search, which already
    /// ran) alone.
    private func submitIfPrefilled() {
        guard let host, !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let js = """
        (()=>{if(window.__melonQuickAsk)return {ok:true};window.__melonQuickAsk=1;const q=\(Self.jsString(question)).trim();const t0=Date.now();
        const tick=()=>{if(Date.now()-t0>15000)return;const p=location.pathname;if(!(p==='/'||p.startsWith('/new')))return;
        const ed=document.querySelector('#prompt-textarea,div.ProseMirror[contenteditable="true"],[contenteditable="true"][role="textbox"],div[contenteditable="true"],textarea');
        if(!ed){setTimeout(tick,300);return}const txt=((ed.value!==undefined?ed.value:ed.innerText)||'').trim();
        if(!txt){setTimeout(tick,300);return}if(!txt.includes(q.slice(0,40)))return;
        const b=document.querySelector('#composer-submit-button,button[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="Send prompt"],button[aria-label*="Send" i]');
        if(b&&!b.disabled&&b.getAttribute('aria-disabled')!=='true'){b.click();return}setTimeout(tick,300)};
        setTimeout(tick,500);return {ok:true}})()
        """
        host.evaluateJS(js) { _ in }
    }

    private func handoff(_ kind: Handoff) {
        guard let host, let onHandoff else { return }
        let url = URL(string: host.info.url) ?? URL(string: "about:blank")!
        // The page leaves the panel alive: detach it first so the panel's teardown doesn't take it along. As a tab it
        // gets the site's full layout back.
        host.onChange = nil
        // Back to full size: set 100% while the zoom is still this page's alone (so nothing is saved for the site),
        // then hand the page back to the site's zoom. Only switching the mode left it at the panel's 85%.
        host.setZoom(1.0)
        host.setIsolatedZoom(0)
        host.evaluateJS("(()=>{document.getElementById('melon-quick-ask')?.remove();return {ok:true}})()") { _ in }
        host.view.removeFromSuperview()
        self.host = nil
        dismiss()
        onHandoff(kind, host, hostId, url)
    }

    /// Fit the chat to a small window: hide its sidebar and footer chrome. Idempotent (re-run as the app re-renders).
    private func restyle() {
        guard let host, let css = Self.css[provider] else { return }
        let js = """
        (()=>{let s=document.getElementById('melon-quick-ask');if(!s){s=document.createElement('style');s.id='melon-quick-ask';(document.head||document.documentElement).appendChild(s)}if(s.textContent!==\(Self.jsString(css)))s.textContent=\(Self.jsString(css));return {ok:true}})()
        """
        host.evaluateJS(js) { _ in }
    }

    private static func jsString(_ s: String) -> String {
        let data = SafeJSON.data([s])
        let arr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(arr.dropFirst().dropLast())
    }

    /// Per-provider trims. Selectors are the sites' own landmarks (sidebar nav, footer disclaimer); if a site changes
    /// them the page simply shows unstyled, never broken.
    private static let css: [String: String] = [
        "ChatGPT": """
        #stage-slideover-sidebar,[data-testid="sidebar"],nav[aria-label="Chat history"]{display:none!important}
        #thread-bottom-container .text-token-text-secondary.text-xs,#thread-bottom-container > div:last-child:has(a[href*="help.openai.com"]){display:none!important}
        ::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:3px}
        """,
        "Claude": """
        nav[aria-label],[data-testid="sidebar"]{display:none!important}
        ::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:3px}
        """,
        "Perplexity": """
        [data-testid="sidebar"],aside,footer{display:none!important}
        ::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);border-radius:3px}
        """,
    ]

    func dismiss(animated: Bool = true) {
        styleTimer?.invalidate(); styleTimer = nil
        if let o = moveObserver { NotificationCenter.default.removeObserver(o); moveObserver = nil }
        if let m = keyMonitor { NSEvent.removeMonitor(m); keyMonitor = nil }
        parentObservers.forEach(NotificationCenter.default.removeObserver); parentObservers = []
        host = nil   // releases the chat's WebContents unless it was handed off
        guard let leaving = panel else { return }
        panel = nil
        func remove() { leaving.parent?.removeChildWindow(leaving); leaving.orderOut(nil) }
        if !animated || A11y.reduceMotion { remove(); return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            leaving.animator().alphaValue = 0
        }, completionHandler: { MainActor.assumeIsolated { remove() } })
    }
}

/// Live header state (the page reports loading as the answer streams).
@MainActor
final class QuickAskHeaderModel: ObservableObject {
    let provider: String
    let question: String
    @Published var loading = true
    init(provider: String, question: String) { self.provider = provider; self.question = question }
}

/// The panel's header: what was asked and of whom, then Little Melon · Split · Expand · Close.
private struct QuickAskHeader: View {
    @ObservedObject var model: QuickAskHeaderModel
    var close: () -> Void
    var peek: () -> Void
    var split: () -> Void
    var expand: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "sparkles").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.textMuted)
            Text(model.question).font(.system(size: 11.5, weight: .medium)).foregroundStyle(Theme.text)
                .lineLimit(1).truncationMode(.tail)
                .help(model.loading ? t("Asking {provider}…", ["provider": model.provider]) : model.provider)
            if model.loading { ProgressView().controlSize(.mini).scaleEffect(0.8) }
            Spacer(minLength: 6)
            QuickAskButton(icon: "macwindow.on.rectangle", label: t("Move to Little Melon"), action: peek)
            QuickAskButton(icon: "rectangle.split.2x1", label: t("Open in Split View"), action: split)
            QuickAskButton(icon: "arrow.up.left.and.arrow.down.right", label: t("Expand to Tab"), action: expand)
            QuickAskButton(icon: "xmark", label: t("Close (Esc)"), action: close)
        }
        .padding(.leading, 12).padding(.trailing, 6)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(t("Quick Ask: {question}", ["question": model.question]))
    }
}

private struct QuickAskButton: View {
    let icon: String
    let label: String
    let action: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(hover ? Theme.text : Theme.textMuted)
                .frame(width: 22, height: 22)
                .background(Circle().fill(hover ? Theme.elevatedHover : .clear))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(label).accessibilityLabel(label)
    }
}

private final class QuickAskPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// A rounded glass card: the header strip on top, the chat page below with its own inner corners. The header (outside
/// its buttons) drags the panel; the card's outer edge resizes it.
private final class QuickAskContainer: NSView {
    private let header: NSView
    private let content: NSView
    private let surface = NSView()
    private let card = NSView()
    private let headerH: CGFloat = 34
    /// The header's trailing buttons (4 × 22pt + spacing + padding), which keep their clicks.
    private let buttonsW: CGFloat = 4 * 22 + 3 * 8 + 6
    private let edge: CGFloat = 6
    var onResized: (() -> Void)?

    private struct Edges: OptionSet { let rawValue: Int
        static let left = Edges(rawValue: 1), right = Edges(rawValue: 2), bottom = Edges(rawValue: 4), top = Edges(rawValue: 8) }
    private var dragging: Edges = []
    private var startFrame = NSRect.zero
    private var startMouse = NSPoint.zero

    init(header: NSView, content: NSView) {
        self.header = header; self.content = content
        super.init(frame: .zero)
        wantsLayer = true
        surface.wantsLayer = true
        surface.layer?.cornerRadius = 14
        surface.layer?.cornerCurve = .continuous
        surface.layer?.shadowColor = NSColor.black.cgColor
        surface.layer?.shadowOpacity = 0.22
        surface.layer?.shadowRadius = 14
        surface.layer?.shadowOffset = NSSize(width: 0, height: -4)
        if #available(macOS 26, *) {
            let glass = NSGlassEffectView()
            glass.cornerRadius = 14
            glass.tintColor = NSColor(Theme.raised).withAlphaComponent(0.6)
            glass.appearance = NSAppearance(named: Theme.isLight ? .aqua : .darkAqua)
            glass.frame = surface.bounds; glass.autoresizingMask = [.width, .height]
            surface.addSubview(glass)
        } else {
            surface.layer?.backgroundColor = NSColor(Theme.raised).cgColor
            surface.layer?.borderWidth = 0.5
            surface.layer?.borderColor = NSColor(Theme.raisedBorder).cgColor
        }
        addSubview(surface)
        surface.addSubview(header); surface.addSubview(card)
        card.wantsLayer = true
        card.layer?.masksToBounds = true
        card.layer?.cornerRadius = 10
        card.layer?.cornerCurve = .continuous
        content.frame = card.bounds; content.autoresizingMask = [.width, .height]
        card.addSubview(content)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        let r = bounds
        surface.frame = r
        header.frame = NSRect(x: 0, y: r.height - headerH, width: r.width, height: headerH)
        card.frame = NSRect(x: 5, y: 5, width: max(0, r.width - 10), height: max(0, r.height - headerH - 5))
        content.frame = card.bounds
        surface.layer?.shadowPath = CGPath(roundedRect: surface.bounds, cornerWidth: 14, cornerHeight: 14, transform: nil)
        window?.invalidateCursorRects(for: self)
    }

    private func edges(at p: NSPoint) -> Edges {
        var e: Edges = []
        if p.x < edge { e.insert(.left) } else if p.x > bounds.width - edge { e.insert(.right) }
        if p.y < edge { e.insert(.bottom) } else if p.y > bounds.height - edge { e.insert(.top) }
        return e
    }

    private func isDragArea(_ p: NSPoint) -> Bool {
        p.y >= bounds.height - headerH && p.x < bounds.width - buttonsW
    }

    // Edges and the header's empty part belong to the container; everything else (buttons, the page) as usual.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = convert(point, from: superview)
        guard bounds.contains(p) else { return nil }
        if !edges(at: p).isEmpty || isDragArea(p) { return self }
        return super.hitTest(point)
    }

    override func resetCursorRects() {
        let w = bounds.width, h = bounds.height
        addCursorRect(NSRect(x: 0, y: edge, width: edge, height: h - 2 * edge), cursor: .resizeLeftRight)
        addCursorRect(NSRect(x: w - edge, y: edge, width: edge, height: h - 2 * edge), cursor: .resizeLeftRight)
        addCursorRect(NSRect(x: edge, y: 0, width: w - 2 * edge, height: edge), cursor: .resizeUpDown)
        addCursorRect(NSRect(x: edge, y: h - edge, width: w - 2 * edge, height: edge), cursor: .resizeUpDown)
        for c in [NSPoint(x: 0, y: 0), NSPoint(x: w - edge, y: 0), NSPoint(x: 0, y: h - edge), NSPoint(x: w - edge, y: h - edge)] {
            addCursorRect(NSRect(origin: c, size: NSSize(width: edge, height: edge)), cursor: .crosshair)
        }
    }

    // The container only receives clicks on the header's empty part and the edges (see hitTest), so taking the first
    // click there lets the panel move or resize at once, even while another window is in front of it.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        let p = convert(event.locationInWindow, from: nil)
        dragging = edges(at: p)
        if dragging.isEmpty {
            if isDragArea(p) { window.performDrag(with: event) }
            return
        }
        startFrame = window.frame
        startMouse = NSEvent.mouseLocation
    }

    override func mouseDragged(with event: NSEvent) {
        guard !dragging.isEmpty, let window else { return }
        let m = NSEvent.mouseLocation
        let dx = m.x - startMouse.x, dy = m.y - startMouse.y
        let minS = window.minSize
        var f = startFrame
        if dragging.contains(.right) { f.size.width = max(minS.width, startFrame.width + dx) }
        if dragging.contains(.left) {
            f.size.width = max(minS.width, startFrame.width - dx)
            f.origin.x = startFrame.maxX - f.width
        }
        if dragging.contains(.top) { f.size.height = max(minS.height, startFrame.height + dy) }
        if dragging.contains(.bottom) {
            f.size.height = max(minS.height, startFrame.height - dy)
            f.origin.y = startFrame.maxY - f.height
        }
        window.setFrame(f.integral, display: true)
    }

    override func mouseUp(with event: NSEvent) {
        if !dragging.isEmpty { onResized?() }
        dragging = []
    }

    func playEntrance() {
        guard let layer else { return }
        let a = CABasicAnimation(keyPath: "transform")
        a.fromValue = CATransform3DMakeTranslation(0, 8, 0)
        a.toValue = CATransform3DIdentity
        a.duration = 0.2
        a.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.3, 1)
        layer.add(a, forKey: "entrance")
    }
}
