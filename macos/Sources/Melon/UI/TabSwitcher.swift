import AppKit
import SwiftUI

/// The ⌃Tab tab switcher (macOS ⌘Tab-style): a floating row of recent tabs with thumbnail previews, ordered
/// by how recently each was active. Hold ⌃ and tap Tab / ⇧Tab to step the selection through the history;
/// release ⌃ to switch to the highlighted tab. Clicking a card switches immediately. Esc cancels.
@MainActor
final class TabSwitcher {
    static let shared = TabSwitcher()

    private var panel: NSPanel?
    private weak var browser: BrowserModel?
    private var items: [TabInfo] = []
    private let sel = SwitcherSelection()
    private var clickMonitor: Any?

    // Card geometry (mirrors SwitcherRoot/SwitcherCard) so a click can be mapped to a card without relying
    // on SwiftUI's tap — while ⌃ is held a click is a control-click (right-click), which `onTapGesture`
    // wouldn't catch.
    private let cardOuter: CGFloat = 184   // cardW(168) + card padding(8·2)
    private let cardStep: CGFloat = 194    // cardOuter + HStack spacing(10)
    private let firstLeft: CGFloat = 16    // panel padding

    /// Up to this many recent tabs are shown / cycled (a switcher is for the recent few, not every tab).
    private let maxItems = 8

    var isOpen: Bool { panel != nil }

    /// Open the switcher (if needed) and step the highlight by `dir` (+1 = older in history, −1 = newer).
    /// The FIRST ⌃Tab opens it already highlighting the previously-active tab.
    func step(_ dir: Int, browser: BrowserModel) {
        if !isOpen {
            guard open(browser: browser) else { return }
            // First press lands on the previous tab (index 1); ⌃⇧Tab opens onto the oldest shown.
            sel.index = items.count > 1 ? (dir >= 0 ? 1 : items.count - 1) : 0
            return
        }
        guard !items.isEmpty else { return }
        sel.index = (sel.index + dir + items.count) % items.count
    }

    /// Switch to the highlighted tab and dismiss (⌃ released, or Return).
    func commit() {
        let pick = items.indices.contains(sel.index) ? items[sel.index].id : nil
        let target = browser   // close() lets go of the browser
        close()
        if let pick { target?.select(pick) }
    }

    /// Dismiss without switching (Esc).
    func cancel() { close() }

    // MARK: -

    @discardableResult
    private func open(browser: BrowserModel) -> Bool {
        // Recent tabs from every Space; one from another Space names it under its title (selecting it switches Space).
        let mru = browser.mruSwitcherTabs()
        guard mru.count > 1 else { return false }            // nothing to switch between
        self.browser = browser
        // Use cached previews only (captured ~0.6s after each tab settled) — never snapshot synchronously
        // from this key-handler path, since the engine snapshot pumps the run loop.
        items = Array(mru.prefix(maxItems))
        sel.index = 0

        let spaces = MainWindowController.all.first { $0.browser === browser }?.model.spaces ?? []
        let elsewhere = Dictionary(uniqueKeysWithValues: items.compactMap { t -> (UUID, Space)? in
            guard let sid = t.spaceId, sid != browser.currentSpaceId, let sp = spaces.first(where: { $0.id == sid }) else { return nil }
            return (t.id, sp)
        })
        let root = SwitcherRoot(items: items, thumbs: browser.tabThumbnails, accent: browser.accentHex, elsewhere: elsewhere,
                                sel: sel, pick: { [weak self] i in self?.sel.index = i; self?.commit() })
        let host = NSHostingView(rootView: root)
        host.layout()
        let size = host.fittingSize

        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        // The glass draws its own edge and shadow: the window's shadow traced the panel's rectangle (a stray border).
        panel.hasShadow = false
        panel.contentView = host
        panel.ignoresMouseEvents = false
        if let win = browser.hostView?.window {
            let f = win.frame
            panel.setFrameOrigin(NSPoint(x: f.midX - size.width / 2,
                                         y: f.midY - size.height / 2 + 40))   // sit a touch above centre
            win.addChildWindow(panel, ordered: .above)   // follows the window + composited in dev captures
        } else {
            panel.center()
            panel.orderFrontRegardless()
        }
        self.panel = panel
        // Click a card to switch to it — works whether or not ⌃ is still held (a control-click that
        // `onTapGesture` would miss is caught here too).
        panel.acceptsMouseMovedEvents = true
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .mouseMoved]) { [weak self] e in
            guard let self, let p = self.panel, e.window === p else { return e }
            // The card under the pointer, by where each was laid out: the space above, below and between cards is not one.
            let h = p.contentView?.bounds.height ?? p.frame.height
            let pt = CGPoint(x: e.locationInWindow.x, y: h - e.locationInWindow.y)
            let hit = self.sel.frames.first { $0.value.contains(pt) }?.key
            if e.type == .mouseMoved {   // hovering a card moves the highlight to it
                if let i = hit, self.items.indices.contains(i), self.sel.index != i { self.sel.index = i }
                return e
            }
            if let i = hit, self.items.indices.contains(i) { self.sel.index = i; self.commit(); return nil }
            return e
        }
        return true
    }

    private func close() {
        if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
        if let p = panel { p.parent?.removeChildWindow(p); p.orderOut(nil) }
        panel = nil
        items = []
        browser = nil
    }
}

/// The live selection index, observed by the SwiftUI row so stepping re-highlights without rebuilding.
private final class SwitcherSelection: ObservableObject {
    @Published var index = 0
    /// Where each card is, in the switcher view's own space (top left origin), as laid out.
    var frames: [Int: CGRect] = [:]
}

private struct CardFrames: PreferenceKey {
    static var defaultValue: [Int: CGRect] = [:]
    static func reduce(value: inout [Int: CGRect], nextValue: () -> [Int: CGRect]) { value.merge(nextValue()) { $1 } }
}

private struct SwitcherRoot: View {
    let items: [TabInfo]
    let thumbs: [UUID: NSImage]
    let accent: String?
    /// Tabs in another Space than the current one, with that Space.
    let elsewhere: [UUID: Space]
    @ObservedObject var sel: SwitcherSelection
    let pick: (Int) -> Void

    var body: some View {
        HStack(spacing: 10) {
            ForEach(Array(items.enumerated()), id: \.element.id) { i, tab in
                SwitcherCard(tab: tab, image: thumbs[tab.id], selected: i == sel.index, accent: accent,
                             space: elsewhere[tab.id], reserveSpaceLine: !elsewhere.isEmpty)
                    .contentShape(RoundedRectangle(cornerRadius: 12))
                    .background(GeometryReader { g in Color.clear.preference(key: CardFrames.self, value: [i: g.frame(in: .named("switcher"))]) })
                    .onTapGesture { pick(i) }
                    .a11yButton(elsewhere[tab.id].map { t("{displayTitle}, in {name}", ["displayTitle": tab.displayTitle, "name": $0.name]) } ?? tab.displayTitle, hint: t("Switch to this tab"), selected: i == sel.index,
                                activate: { pick(i) })
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(t("Tab switcher, {count} recent tabs", ["count": items.count]))
        // VoiceOver: speak the highlighted tab as ⌃Tab steps through them.
        .onChange(of: sel.index) { i in
            if items.indices.contains(i) { A11y.announce(t("{displayTitle}, {i} of {count}", ["displayTitle": items[i].displayTitle, "i": i + 1, "count": items.count])) }
        }
        .padding(16)
        .switcherGlass()
        // Room around the card for its shadow (the panel is sized to this view, and clipped the shadow to an edge).
        .padding(28)
        .fixedSize()
        .coordinateSpace(name: "switcher")
        .onPreferenceChange(CardFrames.self) { sel.frames = $0 }
    }
}

private struct SwitcherCard: View {
    let tab: TabInfo
    let image: NSImage?
    let selected: Bool
    let accent: String?
    /// The tab's Space when it isn't the current one.
    var space: Space? = nil
    /// Keep the Space line's height on every card when any card has one, so the row stays even.
    var reserveSpaceLine = false

    private let cardW: CGFloat = 168
    private let cardH: CGFloat = 104

    var body: some View {
        VStack(spacing: 7) {
            ZStack {
                RoundedRectangle(cornerRadius: 9).fill(Color.white.opacity(0.05))
                if let image {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
                        .frame(width: cardW, height: cardH)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                } else {
                    icon(size: 34).opacity(0.85)
                }
            }
            .frame(width: cardW, height: cardH)
            .overlay(
                RoundedRectangle(cornerRadius: 9)
                    .strokeBorder(selected ? Theme.accent(accent) : Color.white.opacity(0.08),
                                  lineWidth: selected ? 2.5 : 1)
            )
            HStack(spacing: 6) {
                icon(size: 14)
                Text(tab.displayTitle)
                    .font(.system(size: 11.5, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Color.white : Color.white.opacity(0.65))
                    .lineLimit(1).truncationMode(.tail)
            }
            .frame(width: cardW, alignment: .leading)
            if let space {
                // The Space's own color as a solid pill, its name in whichever of white or black reads on it: a tint
                // of the color with the color as text was unreadable for strong colors (red on red over dark glass).
                let fill = Theme.nsAccent(space.accent)
                let ink: Color = Self.isLight(fill) ? .black.opacity(0.82) : .white
                HStack(spacing: 4) {
                    SpaceIconView(icon: space.icon, size: 9).foregroundStyle(ink)
                    Text(space.name)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ink)
                        .lineLimit(1).truncationMode(.tail)
                }
                .padding(.horizontal, 7).padding(.vertical, 2)
                .background(Capsule().fill(Color(nsColor: fill)))
                .frame(width: cardW, height: 16, alignment: .leading)
            } else if reserveSpaceLine {
                Color.clear.frame(width: cardW, height: 16)
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 12).fill(selected ? Color.white.opacity(0.10) : Color.clear))
    }

    /// Whether dark text reads better than white on `c` (sRGB luma).
    private static func isLight(_ c: NSColor) -> Bool {
        let s = c.usingColorSpace(.sRGB) ?? .black
        return 0.299 * s.redComponent + 0.587 * s.greenComponent + 0.114 * s.blueComponent > 0.62
    }

    /// Favicon when we have one; otherwise the tool icon (tool tabs) or a globe.
    @ViewBuilder private func icon(size: CGFloat) -> some View {
        if let tool = tab.toolKind ?? BrowserModel.toolKind(for: tab.url) {
            Image(systemName: ToolHeader.icon(tool)).font(.system(size: size * 0.8, weight: .medium))
                .foregroundStyle(.white.opacity(0.85)).frame(width: size, height: size)
        } else if let img = PageIconImages.shared.tabIcon(tab, remember: false)?.image ?? FaviconCache.shared.image(for: tab.url) {
            Image(nsImage: img).resizable().interpolation(.high).scaledToFit().frame(width: size, height: size)
        } else {
            Image(systemName: "globe").font(.system(size: size * 0.8))
                .foregroundStyle(.white.opacity(0.7)).frame(width: size, height: size)
        }
    }
}

private extension View {
    /// The switcher on the system's Liquid Glass (macOS 26), dark like the macOS app switcher; a frosted card before.
    @ViewBuilder
    func switcherGlass() -> some View {
        let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
        if #available(macOS 26, *) {
            self.glassEffect(.regular, in: shape)
                .environment(\.colorScheme, .dark)
                .shadow(color: .black.opacity(0.28), radius: 18, y: 8)
        } else {
            self.glassSurface(cornerRadius: 24, tint: Color(white: 0.1), veil: 0.42)
        }
    }
}

