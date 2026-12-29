import AppKit
import Combine
import SwiftUI
import UniformTypeIdentifiers

/// A download starting, shown: the file's icon jumps from where you clicked (or the middle of the page) into the
/// Downloads button, which pops as it lands, then a small card under the button shows that one download for three
/// seconds (longer while the pointer is on it). The full list stays behind the button. Under Reduce Motion the icon
/// doesn't fly; the card still shows.
@MainActor
final class DownloadArrival {
    static let shared = DownloadArrival()

    private var bag: Set<AnyCancellable> = []
    private var clickMonitor: Any?
    /// The last click in a browser window (window, point in window coordinates, when): where a download came from.
    private var lastClick: (window: NSWindow, point: NSPoint, at: Date)?
    private let toast = DownloadToast()

    /// Start watching (idempotent): clicks, and downloads starting.
    func install() {
        guard clickMonitor == nil else { return }
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .otherMouseDown, .rightMouseDown]) { [weak self] e in
            if let w = e.window { self?.lastClick = (w, e.locationInWindow, Date()) }
            return e
        }
        DownloadsManager.shared.$arrivals.dropFirst().sink { [weak self] _ in
            // A beat for the Downloads button to appear (it shows with the first download).
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { self?.arrived() }
        }.store(in: &bag)
    }

    /// The Downloads button's live view, when it is really on screen in a visible window (a collapsed sidebar slides it
    /// out of view; a stale anchor from before a layout change has no window).
    private func liveAnchor() -> (view: NSView, window: NSWindow)? {
        guard let v = DownloadsPopover.currentAnchor?.view, let w = v.window, w.isVisible, !v.isHiddenOrHasHiddenAncestor,
              let content = w.contentView else { return nil }
        let r = v.convert(v.bounds, to: nil)
        let visible = content.convert(content.bounds, to: nil)
        guard r.width > 1, r.height > 1, visible.intersects(r) else { return nil }
        return (v, w)
    }

    /// The small card for a download that just started goes away (the full list is being opened).
    func dismissToast() { toast.dismissNow() }

    private func arrived(attempt: Int = 0) {
        guard let id = DownloadsManager.shared.lastArrivalId,
              let item = DownloadsManager.shared.items.first(where: { $0.id == id }) else { return }
        // The button appears with the first download: give it a few beats to be laid out.
        guard let (anchor, window) = liveAnchor() else {
            if attempt < 6 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in self?.arrived(attempt: attempt + 1) } }
            return
        }
        if !A11y.reduceMotion { fly(item, toward: anchor, in: window) }
        DispatchQueue.main.asyncAfter(deadline: .now() + (A11y.reduceMotion ? 0 : 0.55)) { [weak self] in
            guard let self, let live = self.liveAnchor() else { return }
            // The full list is already open: it has this download, and the card would sit over it.
            guard !DownloadsPopover.isListShowing else { return }
            self.toast.show(itemId: item.id, under: live.view)
        }
    }

    /// The file's icon, from the click (within the last few seconds, in this window) or the window's middle, along an
    /// arc into the button, shrinking and fading as it lands. The end of the arc follows the button's position on
    /// every frame, so a sidebar that is still moving (or a layout that changed) doesn't leave it flying to a spot the
    /// button has left.
    private func fly(_ item: DownloadItem, toward anchor: NSView, in window: NSWindow) {
        guard let frameView = window.contentView?.superview ?? window.contentView else { return }
        let start: NSPoint = {
            if let c = lastClick, c.window === window, Date().timeIntervalSince(c.at) < 4 { return c.point }
            let b = window.contentView?.bounds ?? .zero
            return NSPoint(x: b.midX, y: b.midY)
        }()
        let from = frameView.convert(start, from: nil)
        let size: CGFloat = 44
        let type = UTType(filenameExtension: (item.filename as NSString).pathExtension) ?? .data
        let icon = NSImageView(image: NSWorkspace.shared.icon(for: type))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.frame = NSRect(x: from.x - size / 2, y: from.y - size / 2, width: size, height: size)
        icon.wantsLayer = true
        icon.layer?.shadowColor = NSColor.black.cgColor
        icon.layer?.shadowOpacity = 0.25
        icon.layer?.shadowRadius = 6
        icon.layer?.shadowOffset = CGSize(width: 0, height: -2)
        icon.alphaValue = 0
        frameView.addSubview(icon, positioned: .above, relativeTo: nil)

        let dur: CFTimeInterval = 0.58
        let t0 = CACurrentMediaTime()
        var lastEnd = frameView.convert(NSPoint(x: anchor.convert(anchor.bounds, to: nil).midX,
                                                y: anchor.convert(anchor.bounds, to: nil).midY), from: nil)
        let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak icon, weak anchor, weak frameView] timer in
            guard let icon, let frameView else { timer.invalidate(); return }
            if let anchor, anchor.window != nil {
                let r = anchor.convert(anchor.bounds, to: nil)
                lastEnd = frameView.convert(NSPoint(x: r.midX, y: r.midY), from: nil)
            }
            let raw = min(1, (CACurrentMediaTime() - t0) / dur)
            let t = CGFloat(Self.easeInOut(raw))
            let lift = max(80, abs(lastEnd.x - from.x) * 0.35)
            let ctrl = CGPoint(x: (from.x + lastEnd.x) / 2, y: max(from.y, lastEnd.y) + lift)
            let u = 1 - t
            let x = u * u * from.x + 2 * u * t * ctrl.x + t * t * lastEnd.x
            let y = u * u * from.y + 2 * u * t * ctrl.y + t * t * lastEnd.y
            // 0.6 → 1.15 (at 30%) → 0.38, and 0 → 1 → 1 → 0 across the flight.
            let scale: CGFloat = raw < 0.3 ? 0.6 + (0.55 * raw / 0.3) : 1.15 - (0.77 * (raw - 0.3) / 0.7)
            let alpha: CGFloat = raw < 0.12 ? raw / 0.12 : (raw < 0.82 ? 1 : max(0, (1 - raw) / 0.18))
            icon.alphaValue = alpha
            let side = size * scale
            icon.frame = NSRect(x: x - side / 2, y: y - side / 2, width: side, height: side)
            if raw >= 1 { timer.invalidate(); icon.removeFromSuperview() }
        }
        RunLoop.main.add(timer, forMode: .common)
    }

    private static func easeInOut(_ t: Double) -> Double { t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2 }
}

/// The card under the Downloads button for one download that just started: its icon, name and progress. Closes after
/// three seconds unless the pointer is on it; a click opens the full list. It never takes focus.
@MainActor
final class DownloadToast {
    private var panel: NSPanel?
    private var hideWork: DispatchWorkItem?
    private weak var anchor: NSView?
    private var hovering = false

    func show(itemId: UUID, under anchor: NSView) {
        guard let window = anchor.window else { return }
        self.anchor = anchor
        let panel = self.panel ?? make()
        // The same Liquid Glass as the Downloads list behind the button: the system's glass, tinted by the Space color
        // (a plain material card before macOS 26 or with Reduce Transparency).
        let accent = (window.windowController as? MainWindowController)?.browser.accentHex
        var nativeGlass = false
        if #available(macOS 26, *) { nativeGlass = !A11y.reduceTransparency }
        let host = NSHostingView(rootView: DownloadToastCard(itemId: itemId, glass: nativeGlass, accentHex: accent,
                                                             onHover: { [weak self] in self?.hover($0) },
                                                             onOpen: { [weak self] in self?.openList() }))
        let size = host.fittingSize
        host.frame = NSRect(origin: .zero, size: size)
        if #available(macOS 26, *), nativeGlass {
            let glass = NSGlassEffectView(frame: host.frame)
            glass.cornerRadius = Self.radius
            glass.appearance = NSAppearance(named: Theme.isLight ? .aqua : .darkAqua)
            glass.tintColor = InWindowPanel.glassTint(veil: 0.58, tint: Theme.accent(accent).opacity(Theme.isLight ? 0.10 : 0.16))
            glass.contentView = host
            glass.wantsLayer = true
            glass.layer?.cornerRadius = Self.radius
            glass.layer?.cornerCurve = .continuous
            glass.layer?.masksToBounds = true
            panel.contentView = glass
        } else {
            panel.contentView = host
        }
        if panel.parent !== window {
            panel.parent?.removeChildWindow(panel)
            window.addChildWindow(panel, ordered: .above)
        }
        let a = window.convertToScreen(anchor.convert(anchor.bounds, to: nil))
        var origin = NSPoint(x: a.midX - size.width / 2, y: a.minY - size.height - 6)
        // Inside the window (and the screen): under a button near the window's edge it slides in rather than hanging out.
        let wf = window.frame
        origin.x = min(max(origin.x, wf.minX + 8), wf.maxX - size.width - 8)
        if let vf = window.screen?.visibleFrame {
            origin.x = min(max(origin.x, vf.minX + 6), vf.maxX - size.width - 6)
        }
        panel.setFrame(NSRect(origin: origin, size: size), display: true)
        panel.invalidateShadow()
        if !panel.isVisible || panel.alphaValue < 1 {
            panel.alphaValue = 0
            panel.orderFront(nil)
            NSAnimationContext.runAnimationGroup { c in
                c.duration = A11y.reduceMotion ? 0 : 0.18
                panel.animator().alphaValue = 1
            }
        }
        hovering = false
        scheduleHide()
    }

    static let radius: CGFloat = 16

    private func make() -> NSPanel {
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.level = .floating
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        panel = p
        return p
    }

    private func hover(_ inside: Bool) {
        hovering = inside
        if inside { hideWork?.cancel() } else { scheduleHide(after: 1.2) }
    }

    private func scheduleHide(after delay: TimeInterval = 3) {
        hideWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self, !self.hovering else { return }
            self.hide()
        }
        hideWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
    }

    /// Gone at once (no fade): the full list is opening where this card is.
    func dismissNow() {
        hideWork?.cancel()
        hovering = false
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
        panel.alphaValue = 1
    }

    func hide() {
        guard let panel, panel.isVisible else { return }
        NSAnimationContext.runAnimationGroup({ c in
            c.duration = A11y.reduceMotion ? 0 : 0.22
            panel.animator().alphaValue = 0
        }, completionHandler: {
            MainActor.assumeIsolated {
                panel.parent?.removeChildWindow(panel)
                panel.orderOut(nil)
            }
        })
    }

    private func openList() {
        hide()
        guard let anchor = DownloadsPopover.currentAnchor else { return }
        let browser = (anchor.view?.window?.windowController as? MainWindowController)?.browser
        DownloadsPopover.toggle(from: anchor, model: .shared, browser: browser, accentHex: nil)
    }
}

private struct DownloadToastCard: View {
    let itemId: UUID
    /// On the system's glass (the panel supplies it): no surface of its own.
    var glass = false
    var accentHex: String?
    var onHover: (Bool) -> Void
    var onOpen: () -> Void
    @ObservedObject private var model = DownloadsManager.shared
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let item = model.items.first { $0.id == itemId }
        HStack(spacing: 10) {
            if let item {
                Image(nsImage: NSWorkspace.shared.icon(for: UTType(filenameExtension: (item.filename as NSString).pathExtension) ?? .data))
                    .resizable().frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.filename).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                    if item.isInProgress {
                        if let fraction = item.fraction {
                            ProgressView(value: fraction).progressViewStyle(.linear).controlSize(.small)
                        } else {
                            DownloadBar(fraction: nil, moving: item.isMoving,
                                        color: item.state == .paused ? Theme.textFaint : Theme.accent(accentHex))
                        }
                    }
                    Text(DownloadFormat.status(item, exists: item.fileExists))
                        .font(.system(size: 11)).foregroundStyle(Theme.textMuted).lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(width: 280, alignment: .leading)
        .modifier(ToastSurface(glass: glass, accentHex: accentHex))
        .contentShape(Rectangle())
        .onHover(perform: onHover)
        .onTapGesture(perform: onOpen)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(L10n.t("Shows all downloads"))
    }
}

/// The card's surface when the panel has no system glass: the app's glass surface, tinted like the Downloads list.
private struct ToastSurface: ViewModifier {
    let glass: Bool
    let accentHex: String?
    func body(content: Content) -> some View {
        if glass {
            content
        } else {
            content.glassSurface(cornerRadius: DownloadToast.radius, veil: 0.58,
                                 glassTint: Theme.accent(accentHex).opacity(Theme.isLight ? 0.10 : 0.16))
        }
    }
}
