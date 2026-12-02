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

    private func arrived() {
        guard let item = DownloadsManager.shared.items.first,
              let anchor = DownloadsPopover.currentAnchor?.view, let window = anchor.window, window.isVisible else { return }
        let target = anchor.convert(anchor.bounds, to: nil)
        if !A11y.reduceMotion { fly(item, to: target, in: window) }
        DispatchQueue.main.asyncAfter(deadline: .now() + (A11y.reduceMotion ? 0 : 0.55)) { [weak self] in
            self?.toast.show(itemId: item.id, under: anchor)
        }
    }

    /// The file's icon, from the click (within the last few seconds, in this window) or the window's middle, along an
    /// arc into the button, shrinking and fading as it lands.
    private func fly(_ item: DownloadItem, to target: NSRect, in window: NSWindow) {
        guard let frameView = window.contentView?.superview ?? window.contentView else { return }
        let start: NSPoint = {
            if let c = lastClick, c.window === window, Date().timeIntervalSince(c.at) < 4 { return c.point }
            let b = window.contentView?.bounds ?? .zero
            return NSPoint(x: b.midX, y: b.midY)
        }()
        let end = NSPoint(x: target.midX, y: target.midY)
        let size: CGFloat = 44
        let type = UTType(filenameExtension: (item.filename as NSString).pathExtension) ?? .data
        let icon = NSImageView(image: NSWorkspace.shared.icon(for: type))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.frame = NSRect(x: end.x - size / 2, y: end.y - size / 2, width: size, height: size)
        icon.wantsLayer = true
        icon.layer?.shadowColor = NSColor.black.cgColor
        icon.layer?.shadowOpacity = 0.25
        icon.layer?.shadowRadius = 6
        icon.layer?.shadowOffset = CGSize(width: 0, height: -2)
        frameView.addSubview(icon, positioned: .above, relativeTo: nil)
        guard let layer = icon.layer else { icon.removeFromSuperview(); return }

        // An arc: up and over, like something tossed into the button.
        let path = CGMutablePath()
        let from = frameView.convert(start, from: nil), to = frameView.convert(end, from: nil)
        path.move(to: from)
        let lift = max(80, abs(to.x - from.x) * 0.35)
        path.addQuadCurve(to: to, control: CGPoint(x: (from.x + to.x) / 2, y: max(from.y, to.y) + lift))
        let dur: CFTimeInterval = 0.58
        let move = CAKeyframeAnimation(keyPath: "position")
        move.path = path
        move.timingFunction = CAMediaTimingFunction(controlPoints: 0.45, 0, 0.55, 1)
        let scale = CAKeyframeAnimation(keyPath: "transform.scale")
        scale.values = [0.6, 1.15, 0.38]
        scale.keyTimes = [0, 0.3, 1]
        let fade = CAKeyframeAnimation(keyPath: "opacity")
        fade.values = [0, 1, 1, 0]
        fade.keyTimes = [0, 0.12, 0.82, 1]
        let group = CAAnimationGroup()
        group.animations = [move, scale, fade]
        group.duration = dur
        group.isRemovedOnCompletion = false
        group.fillMode = .forwards
        layer.opacity = 0
        CATransaction.begin()
        CATransaction.setCompletionBlock { icon.removeFromSuperview() }
        layer.add(group, forKey: "fly")
        CATransaction.commit()
    }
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
                    if item.isInProgress, item.totalBytes > 0 {
                        ProgressView(value: max(0, min(1, item.progress))).progressViewStyle(.linear).controlSize(.small)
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
        .accessibilityHint("Shows all downloads")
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
