import AppKit

/// The browser commands while Little Melon has the keyboard. Each acts on the peeked page or does nothing: none may
/// reach the tab underneath, which the person isn't looking at. (Window commands — new tab, switching tabs and Spaces,
/// settings — stay the browser window's.)
enum PeekCommand {
    case reload, forceReload, stop, back, forward, zoomIn, zoomOut, zoomReset, find, findNext, findPrevious
    case copyURL, devTools, viewSource, print, save, readerMode, home, close
    /// Only means something for a tab (pin, translate, screenshot, edit the address): swallowed.
    case tabOnly
}

extension MainWindowController {
    /// `window` is a page floating over this one: Little Melon or Quick Ask.
    func floatingPageHolds(_ window: NSWindow?) -> Bool { littleArc.holds(window) || quickAsk.holds(window) }

    /// Quick Ask's chat: it navigates and closes; what else a tab can do doesn't apply to the little card.
    private func quickAskTakes(_ command: PeekCommand) -> Bool {
        guard let host = quickAsk.presentedHost else { return true }
        switch command {
        case .reload: host.reload()
        case .forceReload: host.reloadBypassingCache()
        case .stop: host.stop()
        case .back: host.goBack()
        case .forward: host.goForward()
        case .copyURL: NSPasteboard.general.copyURL(host.info.url)
        case .close: quickAsk.dismiss()
        default: break
        }
        return true
    }

    /// True when Little Melon or Quick Ask has the keyboard, and then the command has been dealt with.
    func peekTakes(_ command: PeekCommand) -> Bool {
        if quickAsk.isFocused { return quickAskTakes(command) }
        guard littleArc.isFocused else { return false }
        guard let host = littleArc.presentedHost else { return true }
        let info = host.info
        switch command {
        case .reload: host.reload()
        case .forceReload: host.reloadBypassingCache()
        case .stop: host.stop()
        case .back: host.goBack()
        case .forward: host.goForward()
        case .zoomIn: zoomPeek(host, to: min(3.0, host.zoom + 0.1))
        case .zoomOut: zoomPeek(host, to: max(0.4, host.zoom - 0.1))
        case .zoomReset: zoomPeek(host, to: 1.0)
        case .find:
            // The terminal has its own find bar over the scrollback.
            if info.toolKind == "terminal" {
                host.evaluateJS("window.__melonTerm&&window.__melonTerm.find&&window.__melonTerm.find();true") { _ in }
            } else if let panel = littleArc.pageWindow {
                findBar.present(over: panel, anchor: littleArc.pageScreenRect,
                                onFind: { [weak host] text, forward in host?.find(text, forward: forward) },
                                onClose: { [weak self, weak host] in host?.clearFind(); self?.littleArc.focus() })
            }
        case .findNext: findBar.repeatLast(forward: true) { host.find($0, forward: $1) }
        case .findPrevious: findBar.repeatLast(forward: false) { host.find($0, forward: $1) }
        case .copyURL:
            if info.kind != .tool, !info.url.isEmpty, !info.url.hasPrefix("melon:") { NSPasteboard.general.copyURL(info.url) }
        case .devTools: littleArc.toggleDevTools()
        case .viewSource: viewPeekSource(info.url)
        case .print: if info.kind != .tool { printPage(of: host, title: info.title) }
        case .save:
            if info.toolKind == "editor" { host.evaluateJSWithGesture("window.__melonSave&&window.__melonSave();true") { _ in } }
        case .readerMode: if info.kind != .tool { host.evaluateJS(Self.readerJS) { _ in } }
        case .home: if info.kind != .tool { host.loadStartPage() }
        case .close: littleArc.dismiss()
        case .tabOnly: break
        }
        return true
    }

    /// The page the person is on: Little Melon's when it has the keyboard, else the active tab's.
    var focusedPageHost: WebTabHosting? {
        littleArc.isFocused ? littleArc.presentedHost : browser.activeTabId.flatMap { browser.host(for: $0) }
    }

    /// The source opens in a tab, so the peeked page is kept as one first (closing it would lose what's on it).
    func viewPeekSource(_ url: String) {
        guard !url.isEmpty, !url.hasPrefix("view-source:"), !url.hasPrefix("melon:"),
              let source = URL(string: "view-source:\(url)") else { return }
        littleArc.promoteTapped()
        browser.newTab(url: source)
    }

    private func zoomPeek(_ host: WebTabHosting, to zoom: Double) {
        host.setZoom(zoom)
        if !isPrivate, !host.info.url.isEmpty { ZoomStore.shared.set(zoom, for: host.info.url) }   // per site, as in a tab
    }

    /// Keys Little Melon's own monitor takes (LittleArc.installKeys): Open as Tab, and in which Space.
    func isPeekOwnKey(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
        return event.charactersIgnoringModifiers?.lowercased() == "o" && (mods == [.command] || mods == [.command, .shift])
    }
}
