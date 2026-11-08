import AppKit
import SwiftUI

/// Quick Ask: a question typed in the omnibar, answered by an AI chat (ChatGPT, Claude or Perplexity) in a small floating
/// window under the toolbar, instead of a web search. The chat runs in the Space's own profile (so you're signed in),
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
    private var styleTimer: Timer?

    /// Take the live page out of the panel: `.tab` adopts it as a tab, `.split` beside the current one, `.peek` into a
    /// Little Melon window.
    enum Handoff { case tab, split, peek }
    private var onHandoff: ((Handoff, WebTabHosting, UUID, URL) -> Void)?

    var isOpen: Bool { panel != nil }

    func present(question: String, url: URL, provider: String, over parent: NSWindow, spaceId: String?, incognito: Bool,
                 onHandoff: @escaping (Handoff, WebTabHosting, UUID, URL) -> Void) {
        dismiss(animated: false)
        self.provider = provider
        self.onHandoff = onHandoff
        let id = UUID()
        hostId = id
        let host = TabFactory.make(id: id, spaceId: spaceId, incognito: incognito)
        self.host = host
        host.load(url)
        let model = QuickAskHeaderModel(provider: provider, question: question)
        host.onChange = { [weak self, weak model] info in
            model?.loading = info.isLoading
            self?.restyle()
        }

        let header = NSHostingView(rootView: QuickAskHeader(
            model: model,
            close: { [weak self] in self?.dismiss() },
            peek: { [weak self] in self?.handoff(.peek) },
            split: { [weak self] in self?.handoff(.split) },
            expand: { [weak self] in self?.handoff(.tab) }))
        let container = QuickAskContainer(header: header, content: host.view)
        let frame = Self.frame(over: parent)
        container.frame = NSRect(origin: .zero, size: frame.size)

        let panel = QuickAskPanel(contentRect: container.frame, styleMask: [.borderless, .nonactivatingPanel],
                                  backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .floating
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = container; panel.delegate = self
        panel.setFrame(frame, display: false)
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel

        for name in [NSWindow.didResizeNotification, NSWindow.didMoveNotification, NSWindow.didChangeScreenNotification] {
            parentObservers.append(NotificationCenter.default.addObserver(forName: name, object: parent, queue: .main) { [weak self, weak parent] _ in
                MainActor.assumeIsolated {
                    guard let self, let parent, let panel = self.panel else { return }
                    panel.setFrame(Self.frame(over: parent), display: true)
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

    /// Top-center under the toolbar (where the omnibar was): narrow enough to read like a chat, tall enough for an answer.
    private static func frame(over parent: NSWindow) -> NSRect {
        let area = parent.frame
        let w = min(520, max(360, area.width - 48))
        let h = min(680, max(320, area.height - 120))
        return NSRect(x: (area.midX - w / 2).rounded(), y: (area.maxY - 64 - h).rounded(), width: w, height: h)
    }

    private func handoff(_ kind: Handoff) {
        guard let host, let onHandoff else { return }
        let url = URL(string: host.info.url) ?? URL(string: "about:blank")!
        // The page leaves the panel alive: detach it first so the panel's teardown doesn't take it along. As a tab it
        // gets the site's full layout back.
        host.onChange = nil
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
        let data = try? JSONSerialization.data(withJSONObject: [s])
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
            Image(systemName: "sparkles").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.textMuted)
            VStack(alignment: .leading, spacing: 0) {
                Text(model.question).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
                Text(model.loading ? "Asking \(model.provider)…" : model.provider)
                    .font(.system(size: 10.5)).foregroundStyle(Theme.textFaint)
            }
            Spacer(minLength: 6)
            QuickAskButton(icon: "macwindow.on.rectangle", label: "Move to Little Melon", action: peek)
            QuickAskButton(icon: "rectangle.split.2x1", label: "Open in Split View", action: split)
            QuickAskButton(icon: "arrow.up.left.and.arrow.down.right", label: "Expand to Tab", action: expand)
            QuickAskButton(icon: "xmark", label: "Close (Esc)", action: close)
        }
        .padding(.leading, 14).padding(.trailing, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Quick Ask: \(model.question)")
    }
}

private struct QuickAskButton: View {
    let icon: String
    let label: String
    let action: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(hover ? Theme.text : Theme.textMuted)
                .frame(width: 26, height: 26)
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

/// A rounded glass card: the header strip on top, the chat page below with its own inner corners.
private final class QuickAskContainer: NSView {
    private let header: NSView
    private let content: NSView
    private let surface = NSView()
    private let card = NSView()
    private let headerH: CGFloat = 44

    init(header: NSView, content: NSView) {
        self.header = header; self.content = content
        super.init(frame: .zero)
        wantsLayer = true
        surface.wantsLayer = true
        surface.layer?.cornerRadius = 16
        surface.layer?.cornerCurve = .continuous
        surface.layer?.shadowColor = NSColor.black.cgColor
        surface.layer?.shadowOpacity = 0.38
        surface.layer?.shadowRadius = 24
        surface.layer?.shadowOffset = NSSize(width: 0, height: -8)
        if #available(macOS 26, *) {
            let glass = NSGlassEffectView()
            glass.cornerRadius = 16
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
        card.layer?.cornerRadius = 12
        card.layer?.cornerCurve = .continuous
        content.frame = card.bounds; content.autoresizingMask = [.width, .height]
        card.addSubview(content)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        // Room around the card for its shadow.
        let r = bounds
        surface.frame = r
        header.frame = NSRect(x: 0, y: r.height - headerH, width: r.width, height: headerH)
        card.frame = NSRect(x: 5, y: 5, width: max(0, r.width - 10), height: max(0, r.height - headerH - 5))
        content.frame = card.bounds
        surface.layer?.shadowPath = CGPath(roundedRect: surface.bounds, cornerWidth: 16, cornerHeight: 16, transform: nil)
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
