import AppKit
import SwiftUI

/// Peek: a floating preview of a single URL, opened from the command bar
/// or for target=_blank links, that you can dismiss with ⎋, keep as a tab, or move into a split. It hosts its own Chromium
/// `WebContents` (via the same `TabFactory` as a tab), independent of the tab strip, so peeking never clutters the
/// sidebar. Large enough to actually read, on a dimmed backdrop, with its actions in a rail beside the card.
@MainActor
final class LittleArcController: NSObject, NSWindowDelegate {
    private var panel: KeyPeekPanel?
    private var dim: WindowScrim?
    private var host: WebTabHosting?
    private var url: URL = URL(string: "about:blank")!
    /// Keep as a tab / put in a split. They get the peek's LIVE page (same WebContents: scroll, form state, history,
    /// media all carry over, nothing reloads); `nil` only if the page is somehow gone, so they fall back to the URL.
    private var onPromote: ((URL, WebTabHosting?) -> Void)?
    private var onSplit: ((URL, WebTabHosting?) -> Void)?
    private let titleLabel = NSTextField(labelWithString: "")
    /// Shown when the peeked content is a DIRTY editor (window.__melonDirty) — a quick-view edit can be
    /// saved without promoting it to a full tab. Polled while the peek is open.
    private let saveButton = NSButton(title: L10n.t("Save"), target: nil, action: nil)
    private var dirtyTimer: Timer?
    /// The peeked tool says it is in the middle of long work (window.__melonBusy: an export, captions).
    private var busy = false
    /// Where such a peek goes instead of being closed by a click elsewhere: a tab in the background.
    var keepWorking: ((URL, WebTabHosting) -> Void)?
    /// Whether the peek closes when it loses key focus. True for normal peeks (click-away to dismiss);
    /// FALSE for an adopted extension tab (chrome.tabs.create) — that peek hosts a real tab, so it must
    /// persist until explicitly closed (✕ / ⎋ / Open as Tab) or the extension removes the tab, not vanish
    /// the moment the user clicks the main window.
    private var autoCloseOnBlur = true
    private var parentObservers: [NSObjectProtocol] = []
    private var keyMonitor: Any?
    /// The Spaces ⌘⇧O offers (set by the window), and what choosing one does with the live page.
    var spaceChoices: (() -> [(id: String, name: String)])?
    var onPromoteToSpace: ((URL, WebTabHosting?, String) -> Void)?
    private let railW: CGFloat = 54
    /// The page the peek shows, while it's open.
    var presentedURL: URL? { panel?.isVisible == true ? url : nil }
    /// The peek's live page.
    var presentedHost: WebTabHosting? { panel == nil ? nil : host }

    /// Little Melon has the keyboard: itself, a panel of its own (the find bar) or its developer tools.
    var isFocused: Bool {
        if let w = NSApp.keyWindow, w === devTools?.window { return true }
        return holds(NSApp.keyWindow)
    }
    /// `window` is the peek's panel or one of its own.
    func holds(_ window: NSWindow?) -> Bool {
        guard let panel else { return false }
        var w = window
        while let cur = w { if cur === panel { return true }; w = cur.parent }
        return false
    }
    /// The peek's panel and where its page is on screen (the find bar sits there).
    var pageWindow: NSWindow? { panel }
    var pageScreenRect: NSRect? {
        guard let view = presentedHost?.view, let w = view.window else { return nil }
        return w.convertToScreen(view.convert(view.bounds, to: nil))
    }
    func focus() { panel?.makeKeyAndOrderFront(nil) }

    // Developer tools of the peeked page: a window of their own (there's no room to dock them in the card).
    private var devTools: NSView?
    func inspects(_ view: NSView) -> Bool { devTools != nil && host?.view === view }
    /// ⌥⌘I opens or closes them; Inspect only ever opens them.
    func toggleDevTools(openOnly: Bool = false) {
        if let devTools {
            if openOnly { devTools.window?.makeKeyAndOrderFront(nil) } else { closeDevTools() }
            return
        }
        guard let panel, let host, host.info.kind != .tool,
              let view = EngineBridge.shared.engine?.makeDevToolsView?(forInspectedView: host.view, dockSide: "window") ?? nil
        else { return }
        devTools = view
        DevToolsWindowHost.show(view, level: panel.level) { [weak self] in self?.closeDevTools() }
    }
    func closeDevTools() {
        guard let view = devTools else { return }
        devTools = nil
        DevToolsWindowHost.close(showing: view)
        if let host { EngineBridge.shared.engine?.closeDevTools?(forInspectedView: host.view) }
    }

    func present(url: URL, over parent: NSWindow, spaceId: String?, kind: TabKind = .web, incognito: Bool = false,
                 onSplit: @escaping (URL, WebTabHosting?) -> Void, onPromote: @escaping (URL, WebTabHosting?) -> Void) {
        // Its own WebContents (same backend as a tab) — not added to the BrowserModel tab strip. A tool (melon://<tool>)
        // peeks as a tool web view, never as a regular page.
        let host = TabFactory.make(spaceId: spaceId, kind: kind, incognito: incognito)
        host.load(url)
        presentHost(host, url: url, over: parent, autoCloseOnBlur: true, onSplit: onSplit, onPromote: onPromote)
    }

    /// Peek an ALREADY-built host (no new WebContents, no reload) — used to ADOPT an extension-created tab
    /// (chrome.tabs.create) so its underlying tab + chrome.tabs id are preserved while it shows as a peek.
    /// It does NOT auto-close on blur (it's a real tab — only ✕/⎋/promote/extension-remove close it).
    func present(adopting host: WebTabHosting, url: URL, over parent: NSWindow,
                 onSplit: @escaping (URL, WebTabHosting?) -> Void, onPromote: @escaping (URL, WebTabHosting?) -> Void) {
        presentHost(host, url: url, over: parent, autoCloseOnBlur: false, onSplit: onSplit, onPromote: onPromote)
    }

    /// Close the live peek IFF it is hosting `view`; returns true if it did. Used when a peeked tab's
    /// WebContents asks to close (extension chrome.tabs.remove / window.close()).
    @discardableResult
    func dismissIfHosting(_ view: NSView) -> Bool {
        guard host?.view === view else { return false }
        dismiss()
        return true
    }

    private func presentHost(_ host: WebTabHosting, url: URL, over parent: NSWindow, autoCloseOnBlur: Bool,
                             onSplit: @escaping (URL, WebTabHosting?) -> Void, onPromote: @escaping (URL, WebTabHosting?) -> Void) {
        leave()
        self.autoCloseOnBlur = autoCloseOnBlur
        self.url = url
        self.onPromote = onPromote
        self.onSplit = onSplit
        self.host = host
        // A Melon tool's address isn't shown: its page names itself (its title), and the address means nothing outside it.
        let isTool = url.scheme == "melon"
        titleLabel.stringValue = isTool ? "" : (URLComponents(url: url, resolvingAgainstBaseURL: false).flatMap(SiteName.host) ?? url.absoluteString)
        // Copy Link follows the page: a page adopted before it had an address (a link opened in a new window, an
        // extension's tab) starts on the start page and gets its real address a moment later.
        let rail = PeekRailState(canCopy: Self.copyable(url))
        host.onChange = { [weak self] info in
            self?.url = URL(string: info.url) ?? (self?.url ?? url)
            self?.titleLabel.stringValue = info.title.isEmpty ? (info.url.hasPrefix("melon:") ? "" : info.url) : info.title
            let can = Self.copyable(URL(string: info.url))
            if rail.canCopy != can { rail.canCopy = can }
        }

        // Dimming backdrop behind the peek, inside the window so its corners stay round. Click it to dismiss.
        dim = WindowScrim.show(over: parent, alpha: 0.34) { [weak self] in self?.leave() }

        // Big enough to read the page rather than preview it, with the actions in a rail beside the card (Zen's Glance).
        let railView = NSHostingView(rootView: PeekRail(
            canSplit: autoCloseOnBlur,
            state: rail,
            close: { [weak self] in self?.closeTapped() },
            promote: { [weak self] in self?.promoteTapped() },
            split: { [weak self] in self?.splitTapped() },
            copy: { [weak self] in
                guard let self else { return }
                NSPasteboard.general.copyURL(self.url.absoluteString)
            }))
        let container = PeekContainer(toolbar: makeToolbar(), content: host.view, rail: railView, railWidth: railW)
        container.frame = NSRect(origin: .zero, size: frame(over: parent).size)
        container.onOutsideClick = { [weak self] in self?.leave() }

        let panel = KeyPeekPanel(contentRect: container.frame,
                                 styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = container; panel.delegate = self
        panel.onCancel = { [weak self] in self?.dismiss() }
        installKeys()
        panel.setFrame(frame(over: parent), display: false)
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
        // Stay centered on the window as it's resized, zoomed or moved between displays.
        for name in [NSWindow.didResizeNotification, NSWindow.didMoveNotification, NSWindow.didChangeScreenNotification] {
            parentObservers.append(NotificationCenter.default.addObserver(forName: name, object: parent, queue: .main) { [weak self, weak parent] _ in
                MainActor.assumeIsolated {
                    guard let self, let parent, let panel = self.panel else { return }
                    panel.setFrame(self.frame(over: parent), display: true)
                }
            })
        }

        if !A11y.reduceMotion {
            panel.alphaValue = 0
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().alphaValue = 1
            }
            container.playEntrance()
        }

        // Surface a Save button while the peeked content reports unsaved editor changes.
        dirtyTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.host?.evaluateJS("(window.__melonBusy===true?2:0)+(window.__melonDirty===true?1:0)") { r in
                    let state = Int(r ?? "") ?? 0
                    self.busy = state & 2 != 0
                    let hide = state & 1 == 0
                    guard self.saveButton.isHidden != hide else { return }
                    self.saveButton.isHidden = hide
                    self.saveButton.superview?.needsLayout = true
                }
            }
        }
    }

    /// The panel's frame for `parent`: the card centered on the window with an even margin all round (clear of the
    /// traffic lights), and the action rail in the margin to its right, so nothing reaches past the window's edges.
    private func frame(over parent: NSWindow) -> NSRect {
        let area = parent.frame
        let margin: CGFloat = max(40, (area.height * 0.05).rounded())
        let w = max(320, min((area.width * 0.8).rounded(), area.width - (railW + 14) * 2))
        let h = max(240, (area.height - margin * 2).rounded())
        let x = (area.midX - w / 2).rounded(), y = (area.midY - h / 2).rounded()
        return NSRect(x: x, y: y, width: w + railW, height: h)
    }

    /// A page with a link worth copying (a web page; a Melon tool or the start page has none).
    private static func copyable(_ u: URL?) -> Bool {
        guard let s = u?.scheme?.lowercased() else { return false }
        return s == "http" || s == "https" || s == "file"
    }

    @objc private func saveTapped() { host?.evaluateJSWithGesture("window.__melonSave&&window.__melonSave();true") { _ in } }

    private func makeToolbar() -> NSView {
        titleLabel.font = .systemFont(ofSize: 12, weight: .medium)
        titleLabel.textColor = NSColor(Theme.textMuted)
        titleLabel.alignment = .center
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)   // take the bar's width, so the title centers
        saveButton.target = self; saveButton.action = #selector(saveTapped)
        saveButton.bezelStyle = .rounded; saveButton.controlSize = .small
        saveButton.keyEquivalent = "s"; saveButton.keyEquivalentModifierMask = .command
        saveButton.isHidden = true   // shown only when the peeked editor is dirty
        return PeekToolbar(title: titleLabel, save: saveButton)
    }

    func promoteTapped() { let u = url; let h = takeHost(); dismiss(); onPromote?(u, h) }
    private func splitTapped() { let u = url; let h = takeHost(); dismiss(); onSplit?(u, h) }

    /// Hand the live page over (detached from the peek card) instead of letting `dismiss` release it.
    private func takeHost() -> WebTabHosting? {
        guard let h = host else { return nil }
        closeDevTools()   // they're this window's: the tab opens its own, docked
        h.onChange = nil
        h.view.removeFromSuperview()
        host = nil
        return h
    }
    @objc private func closeTapped() { dismiss() }

    /// Closing without having asked for it (a click outside, going back to the window, another peek taking the place): a
    /// tool still working moves to a background tab instead. ✕, ⎋ and ⌘W close it.
    func leave() {
        guard busy, let keepWorking, host != nil else { dismiss(); return }
        let u = url
        let h = takeHost()
        dismiss()
        if let h { keepWorking(u, h) }
    }

    /// Arc's Little Arc keys, taken before the page (or the window behind) sees them: ⌘O keeps the page as a tab,
    /// ⌘⇧O asks which Space to keep it in, ⌘W closes the peek (it used to close the tab behind it), ⌘⇧C copies its link.
    private func installKeys() {
        if let m = keyMonitor { NSEvent.removeMonitor(m) }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            guard let self, let panel = self.panel, e.window === panel else { return e }
            let mods = e.modifierFlags.intersection([.command, .shift, .option, .control])
            switch (e.charactersIgnoringModifiers?.lowercased(), mods) {
            case ("o", [.command]): self.promoteTapped(); return nil
            case ("o", [.command, .shift]): self.chooseSpace(); return nil
            case ("w", [.command]): self.dismiss(); return nil
            // ⌘⇧C copies the peeked page's link (as in a tab; it used to copy the tab behind the peek). A tool has none.
            case ("c", [.command, .shift]):
                guard Self.copyable(self.url) else { return e }
                NSPasteboard.general.copyURL(self.url.absoluteString)
                return nil
            default: return e
            }
        }
    }

    /// ⌘⇧O: a menu of the Spaces, under the peek's title; the chosen one gets the page as a tab.
    private func chooseSpace() {
        guard let panel, let spaces = spaceChoices?(), !spaces.isEmpty, let content = panel.contentView else { return }
        let menu = NSMenu(title: L10n.t("Open in Space"))
        let header = NSMenuItem(title: L10n.t("Open in Space"), action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        final class Pick: NSObject { let run: () -> Void; init(_ r: @escaping () -> Void) { run = r }; @objc func go() { run() } }
        var targets: [Pick] = []
        for (i, sp) in spaces.enumerated() {
            let pick = Pick { [weak self] in
                guard let self else { return }
                let u = self.url; let h = self.takeHost(); self.dismiss(); self.onPromoteToSpace?(u, h, sp.id)
            }
            targets.append(pick)
            let item = NSMenuItem(title: sp.name, action: #selector(Pick.go), keyEquivalent: i < 9 ? "\(i + 1)" : "")
            item.keyEquivalentModifierMask = []
            item.target = pick
            menu.addItem(item)
        }
        let at = NSPoint(x: content.bounds.midX - 90, y: content.bounds.maxY - 40)
        menu.popUp(positioning: nil, at: at, in: content)
        withExtendedLifetime(targets) {}
    }

    func dismiss() {
        if let m = keyMonitor { NSEvent.removeMonitor(m); keyMonitor = nil }
        dirtyTimer?.invalidate(); dirtyTimer = nil
        busy = false
        awaitingFocusBack = false
        if let o = focusObserver { NotificationCenter.default.removeObserver(o); focusObserver = nil }
        parentObservers.forEach(NotificationCenter.default.removeObserver); parentObservers = []
        dim?.remove(); dim = nil
        closeDevTools()
        for child in panel?.childWindows ?? [] { panel?.removeChildWindow(child); child.orderOut(nil) }   // its find bar
        let leaving = [panel].compactMap { $0 }
        panel = nil
        host = nil   // release the peek's WebContents
        guard !leaving.isEmpty else { return }
        func remove() { for w in leaving { w.parent?.removeChildWindow(w); w.orderOut(nil) } }
        if A11y.reduceMotion { remove(); return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            for w in leaving { w.animator().alphaValue = 0 }
        }, completionHandler: { MainActor.assumeIsolated { remove() } })
    }
    /// Losing key focus closes the peek only when the person went back to a browser window. A popover (password
    /// AutoFill, a save banner), macOS's AutoFill panel, a sheet or alert, a system dialog (open panel, Touch ID) or
    /// another app takes key focus too, and the peek stays; when that goes away and the window under the peek gets
    /// focus back, the peek takes it again.
    func windowDidResignKey(_ notification: Notification) {
        guard autoCloseOnBlur else { return }
        // Decide once the new key window is in place.
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let panel = self.panel, !panel.isKeyWindow else { return }
                if let key = NSApp.keyWindow, PeekFocus.isBrowserWindow(key) { self.leave(); return }
                self.awaitingFocusBack = true
                self.watchFocusBack()
            }
        }
    }

    /// Focus went to something transient: when a browser window becomes key again, it's the peek's parent coming back
    /// (give the peek its focus back) or another browser window (the person moved on: close).
    private var awaitingFocusBack = false
    private var focusObserver: NSObjectProtocol?
    private func watchFocusBack() {
        guard focusObserver == nil else { return }
        focusObserver = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] n in
            MainActor.assumeIsolated {
                guard let self, self.awaitingFocusBack, let panel = self.panel, let w = n.object as? NSWindow else { return }
                if w === panel { self.awaitingFocusBack = false; return }
                guard PeekFocus.isBrowserWindow(w) else { return }
                self.awaitingFocusBack = false
                if w === panel.parent { panel.makeKeyAndOrderFront(nil) } else { self.leave() }
            }
        }
    }

    /// A key the peeked PAGE let through (it didn't preventDefault, no open <dialog>, menu or IME took it) comes back
    /// from the engine. ⎋ then closes the peek, as in Arc; a page that uses ⎋ itself keeps it. While the page is
    /// full screen ⎋ belongs to leaving full screen, never to closing the peek under it.
    func handleUnhandledPageKey(_ event: NSEvent, pageFullscreen: Bool) -> Bool {
        guard let panel, event.window === panel,
              PeekEscape.shouldClose(keyCode: event.keyCode, modifiers: event.modifierFlags,
                                     isRepeat: event.isARepeat, pageFullscreen: pageFullscreen) else { return false }
        dismiss()
        return true
    }
}

/// Which windows count as "the browser" when deciding whether a peek lost focus for good.
enum PeekFocus {
    /// A Melon browser window (not a popover, panel, sheet or alert shown over one, nor another app's window).
    @MainActor static func isBrowserWindow(_ w: NSWindow) -> Bool {
        w.windowController is MainWindowController && w.sheetParent == nil && !(w is NSPanel)
    }
}

/// When ⎋ closes a Little Melon window. Keys typed outside the page (the peek's own bar) close it directly
/// (`KeyPeekPanel`); keys typed in the page only reach this when the page didn't handle them.
enum PeekEscape {
    static func shouldClose(keyCode: UInt16, modifiers: NSEvent.ModifierFlags, isRepeat: Bool, pageFullscreen: Bool) -> Bool {
        guard keyCode == 53, !isRepeat, !pageFullscreen else { return false }
        // Plain ⎋ only: ⌘⎋, ⌥⎋ … are other commands.
        return modifiers.intersection([.command, .option, .control, .shift]).isEmpty
    }
}

/// The actions beside a peek: close, keep as a tab, put in a split, copy the link.
/// Whether the peek has a link to copy, kept current as its page navigates.
private final class PeekRailState: ObservableObject {
    @Published var canCopy: Bool
    init(canCopy: Bool) { self.canCopy = canCopy }
}

private struct PeekRail: View {
    var canSplit: Bool
    /// A Melon tool (or a page with no address yet) has no link to copy.
    @ObservedObject var state: PeekRailState
    var close: () -> Void
    var promote: () -> Void
    var split: () -> Void
    var copy: () -> Void
    @State private var copied = false

    var body: some View {
        VStack(spacing: 8) {
            PeekRailButton(icon: "xmark", label: L10n.t("Close (Esc)"), action: close)
            PeekRailButton(icon: "arrow.up.left.and.arrow.down.right", label: L10n.t("Open as Tab"), action: promote)
            if canSplit { PeekRailButton(icon: "rectangle.split.2x1", label: L10n.t("Open in Split View"), action: split) }
            if state.canCopy {
                PeekRailButton(icon: copied ? "checkmark" : "link", label: L10n.t("Copy Link")) {
                    copy()
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { copied = false }
                }
            }
            Spacer()
        }
        .padding(.top, 2)
        .frame(maxWidth: .infinity)
    }
}

private struct PeekRailButton: View {
    let icon: String
    let label: String
    let action: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.text)
                .frame(width: 36, height: 36)
                .glassCircle(hover: hover)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(label).accessibilityLabel(label)
    }
}

/// The peek's title bar: the page title centered across the whole bar, and Save (when shown) at the right edge.
private final class PeekToolbar: NSView {
    private let title: NSTextField
    private let save: NSButton
    init(title: NSTextField, save: NSButton) {
        self.title = title; self.save = save
        super.init(frame: .zero)
        addSubview(title); addSubview(save)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        super.layout()
        let saveW = save.isHidden ? 0 : save.fittingSize.width
        save.frame = NSRect(x: bounds.width - 10 - saveW, y: (bounds.height - save.fittingSize.height) / 2,
                            width: saveW, height: save.fittingSize.height)
        // Symmetric side margins keep the title centered on the bar even while Save is showing.
        let side = 14 + (saveW > 0 ? saveW + 10 : 0)
        let h = title.fittingSize.height
        title.frame = NSRect(x: side, y: (bounds.height - h) / 2, width: max(0, bounds.width - side * 2), height: h)
    }
}

/// Borderless panel that closes on ⎋.
private final class KeyPeekPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onCancel?() }
    override func keyDown(with event: NSEvent) {
        if PeekEscape.shouldClose(keyCode: event.keyCode, modifiers: event.modifierFlags, isRepeat: event.isARepeat,
                                  pageFullscreen: false) { onCancel?() } else { super.keyDown(with: event) }
    }
}

/// A rounded card with a thin title bar and the peeked page, and the action rail to its right.
private final class PeekContainer: NSView {
    private let toolbar: NSView
    private let card = NSView()
    private let surface = NSView()
    private let content: NSView
    private let rail: NSView
    private let railWidth: CGFloat
    private let toolbarH: CGFloat = 30
    var onOutsideClick: () -> Void = {}

    init(toolbar: NSView, content: NSView, rail: NSView, railWidth: CGFloat) {
        self.toolbar = toolbar; self.content = content; self.rail = rail; self.railWidth = railWidth
        super.init(frame: .zero)
        wantsLayer = true
        surface.wantsLayer = true
        surface.layer?.shadowColor = NSColor.black.cgColor
        surface.layer?.shadowOpacity = 0.4
        surface.layer?.shadowRadius = 26
        surface.layer?.shadowOffset = NSSize(width: 0, height: -10)
        surface.layer?.cornerRadius = 16
        surface.layer?.cornerCurve = .continuous
        if #available(macOS 26, *) {
            // The frame around the page is Liquid Glass, veiled toward the raised color so the title stays legible.
            let glass = NSGlassEffectView()
            glass.cornerRadius = 16
            glass.tintColor = NSColor(Theme.raised).withAlphaComponent(0.55)
            glass.appearance = NSAppearance(named: Theme.isLight ? .aqua : .darkAqua)
            glass.frame = surface.bounds; glass.autoresizingMask = [.width, .height]
            surface.addSubview(glass)
        } else {
            surface.layer?.backgroundColor = NSColor(Theme.raised).cgColor
            surface.layer?.borderWidth = 0.5
            surface.layer?.borderColor = NSColor(Theme.raisedBorder).cgColor
        }
        addSubview(surface); addSubview(rail)
        surface.addSubview(toolbar); surface.addSubview(card)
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
        let w = bounds.width - railWidth, h = bounds.height
        surface.frame = NSRect(x: 0, y: 0, width: w, height: h)
        toolbar.frame = NSRect(x: 0, y: h - toolbarH, width: w, height: toolbarH)
        card.frame = NSRect(x: 4, y: 4, width: max(0, w - 8), height: max(0, h - toolbarH - 4))
        content.frame = card.bounds
        rail.frame = NSRect(x: w, y: 0, width: railWidth, height: h)
        surface.layer?.shadowPath = CGPath(roundedRect: surface.bounds, cornerWidth: 16, cornerHeight: 16, transform: nil)
    }

    override func mouseDown(with event: NSEvent) {
        // Only the transparent area around the rail reaches here; the card and buttons take their own clicks.
        onOutsideClick()
    }

    /// Settles from slightly small, so the peek reads as growing out of the page rather than popping in.
    func playEntrance() {
        guard let layer else { return }
        let cx = bounds.midX, cy = bounds.midY
        var t = CATransform3DMakeTranslation(cx, cy, 0)
        t = CATransform3DScale(t, 0.965, 0.965, 1)
        t = CATransform3DTranslate(t, -cx, -cy, 0)
        let a = CABasicAnimation(keyPath: "transform")
        a.fromValue = t; a.toValue = CATransform3DIdentity
        a.duration = 0.22
        a.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.3, 1)
        layer.add(a, forKey: "entrance")
    }
}
