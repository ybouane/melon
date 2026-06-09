import AppKit
import SwiftUI
import Combine

/// The main window (PLAN.md §1.3, §16). AppKit-cored NSSplitViewController: native SwiftUI sidebar
/// (Arc tabs + spaces) | AppKit tab-host content area (web views) | native SwiftUI right rail.
/// The two chrome items are the fixed elements (§1.3); the center hosts the active tab(s).
@MainActor
final class MainWindowController: NSWindowController {
    let model = AppModel()
    let browser = BrowserModel()
    let history = HistoryStore()
    let bookmarks = BookmarksStore()
    let session = SessionStore()
    private var keyMonitor: Any?
    private let commandBar = CommandBarController()
    private let findBar = FindController()
    private var container: ContentContainerView!
    private var sidebarItem: NSSplitViewItem!
    private var splitVC: NSSplitViewController!
    private var cancellables: Set<AnyCancellable> = []

    convenience init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1340, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Melon"
        // Arc-style chrome: no title bar, content runs full height, traffic lights float over the
        // sidebar's top-left. Keep .titled so the standard window buttons exist.
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.styleMask.insert(.fullSizeContentView)
        window.toolbar = nil
        window.isMovableByWindowBackground = true
        window.backgroundColor = NSColor(srgbRed: 0x17/255, green: 0x17/255, blue: 0x19/255, alpha: 1)
        window.minSize = NSSize(width: 960, height: 640)
        window.setContentSize(NSSize(width: 1380, height: 900))
        window.center()
        window.setFrameAutosaveName("MelonMainWindowV4")
        self.init(window: window)
        browser.history = history
        browser.bookmarks = bookmarks
        browser.session = session
        buildUI()
        model.start()
        bind()
        // Restore last session, else open one tab. Dev override: --melon-open <url> or MELON_OPEN_URL.
        let overrideURL = Self.argValue("--melon-open") ?? ProcessInfo.processInfo.environment["MELON_OPEN_URL"]
        if let s = overrideURL, !s.isEmpty, let u = URL(string: s) {
            browser.newTab(url: u)
        } else if !browser.restoreSession() {
            browser.newTab()
        }
        // Dev: --melon-install <id|url> installs a Web Store extension on launch (test).
        if let inst = Self.argValue("--melon-install"), #available(macOS 15.4, *) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { WebExtensionsManager.shared.installFromWebStore(inst) }
        }
        // Dev: --melon-eval "<js>" runs JS in the active tab and writes the result to
        // --melon-eval-out (default /tmp/melon-eval.txt) — lets the agent drive/test pages.
        if let js = Self.argValue("--melon-eval") {
            let out = Self.argValue("--melon-eval-out") ?? "/tmp/melon-eval.txt"
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.5) { [weak self] in
                self?.browser.evalActive(js) { result in
                    try? (result ?? "<nil>").write(toFile: out, atomically: true, encoding: .utf8)
                    NSLog("[Melon] eval → \(out): \(result ?? "nil")")
                }
            }
        }
        // Dev: --melon-clearexts removes loaded extensions (cleans up test installs).
        if CommandLine.arguments.contains("--melon-clearexts"), #available(macOS 15.4, *) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) {
                let m = WebExtensionsManager.shared
                for item in m.items { m.remove(item) }
            }
        }
        // Dev: --melon-loadext <folder> installs an unpacked extension (routes to the engine).
        if let extPath = Self.argValue("--melon-loadext"), #available(macOS 15.4, *) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) {
                WebExtensionsManager.shared.installFromFolder(URL(fileURLWithPath: extPath))
            }
        }
        // Dev: --melon-split opens a second tab and splits, to screenshot split view.
        if CommandLine.arguments.contains("--melon-split") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                self?.browser.newTab(url: URL(string: "https://example.com"))
                self?.browser.toggleSplit()
            }
        }
        // Dev: auto-open an overlay for screenshotting (--melon-debug commandbar|find, or env).
        if let dbg = Self.argValue("--melon-debug") ?? ProcessInfo.processInfo.environment["MELON_DEBUG_UI"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                switch dbg {
                case "commandbar": self?.showCommandBar(.newTab)
                case "find": self?.findCommand(nil)
                default: break
                }
            }
        }
    }

    /// Read a `--flag value` pair from the launch arguments (dev helper).
    static func argValue(_ flag: String) -> String? {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    private func buildUI() {
        let split = NSSplitViewController()
        self.splitVC = split

        let sidebar = NSHostingController(rootView: SidebarView(
            browser: browser, model: model,
            openCommandBar: { [weak self] mode in self?.showCommandBar(mode) },
            onNewSpace: { [weak self] in self?.promptNewSpace() }
        ))
        // Plain item (not `sidebarWithViewController`): the SwiftUI view paints its own opaque
        // Arc-dark background — no system vibrancy (which also wouldn't snapshot for dev capture).
        let sidebarItem = NSSplitViewItem(viewController: sidebar)
        sidebarItem.minimumThickness = 210
        sidebarItem.maximumThickness = 320
        sidebarItem.canCollapse = true
        // High holding priority: the sidebar keeps its width; the content pane absorbs resizes.
        sidebarItem.holdingPriority = NSLayoutConstraint.Priority(260)
        self.sidebarItem = sidebarItem
        split.addSplitViewItem(sidebarItem)

        let container = ContentContainerView(
            browser: browser,
            openCommandBar: { [weak self] mode, id in self?.showCommandBar(mode, target: id) },
            toggleSplit: { [weak self] in self?.browser.toggleSplit() }
        )
        self.container = container
        browser.hostView = container.tabHost
        let contentVC = NSViewController()
        contentVC.view = container
        let contentItem = NSSplitViewItem(viewController: contentVC)
        contentItem.minimumThickness = 520
        split.addSplitViewItem(contentItem)

        let rail = NSHostingController(rootView: RightRailView(model: model))
        let railItem = NSSplitViewItem(viewController: rail)
        railItem.minimumThickness = 54
        railItem.maximumThickness = 54
        railItem.canCollapse = true
        split.addSplitViewItem(railItem)

        window?.contentViewController = split
    }

    /// Called after the window is shown (frame restored), so the sidebar width isn't clobbered by
    /// the autosaved frame restore.
    func applyInitialLayout() {
        splitVC.splitView.setPosition(248, ofDividerAt: 0)
        // Connect the Web Extension controller to this window's tabs (announces existing tabs).
        if #available(macOS 15.4, *) { WebExtensionsManager.shared.attach(browser: browser) }
    }

    @objc func toggleSidebarCommand(_ sender: Any?) {
        sidebarItem.animator().isCollapsed.toggle()
    }

    private func bind() {
        // Keep the browser's visible-tab scope + content tint in sync with the active Space (§1.1).
        model.$activeSpaceId
            .receive(on: RunLoop.main)
            .sink { [weak self] id in
                guard let self else { return }
                self.browser.currentSpaceId = id
                let space = self.model.spaces.first { $0.id == id }
                self.container.setAccent(Theme.nsAccent(space?.accent))
            }
            .store(in: &cancellables)
        container.setAccent(Theme.nsAccent(nil))

        // target=_blank / window.open from web content → a new Melon tab.
        NotificationCenter.default.publisher(for: .melonOpenInNewTab)
            .compactMap { $0.object as? URL }
            .receive(on: RunLoop.main)
            .sink { [weak self] url in self?.browser.newTab(url: url) }
            .store(in: &cancellables)

        // ⌘1…⌘9 → jump to tab N (9 = last), like Safari/Arc.
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, event.modifierFlags.contains(.command),
                  self.window?.isKeyWindow == true,
                  let chars = event.charactersIgnoringModifiers, let n = Int(chars), n >= 1, n <= 9
            else { return event }
            self.browser.selectTab(number: n)
            return nil
        }
    }

    // MARK: - Command bar

    private func showCommandBar(_ mode: CommandBarMode, target: UUID? = nil) {
        guard let window else { return }
        let targetId = target ?? browser.activeTabId
        let initial = mode == .editURL ? (targetId.flatMap { browser.info($0)?.url } ?? "") : ""

        // Candidates: open tabs (switch) + recent history (open) — Arc's ⌘T search.
        var cands: [CommandCandidate] = []
        for t in browser.tabs where !t.url.isEmpty {
            let id = t.id
            cands.append(CommandCandidate(icon: "square.on.square", faviconURL: t.faviconURL,
                title: t.title.isEmpty ? t.url : t.title, subtitle: "Switch to tab",
                run: { [weak self] in self?.browser.select(id) }))
        }
        var seen = Set(cands.map { $0.subtitle })
        for h in history.recent(40) where !seen.contains(h.url) {
            seen.insert(h.url)
            let u = h.url
            cands.append(CommandCandidate(icon: "clock", faviconURL: h.faviconURL,
                title: h.title.isEmpty ? h.url : h.title, subtitle: h.url,
                run: { [weak self] in self?.browser.go(u, newTab: true) }))
        }

        commandBar.present(mode: mode, initialText: initial, candidates: cands, over: window) { [weak self] url in
            guard let self else { return }
            switch mode {
            case .newTab: self.browser.newTab(url: url)
            case .editURL:
                if let id = targetId { self.browser.load(id, url) }
                else { self.browser.newTab(url: url) }
            }
        }
    }

    // MARK: - Menu actions (wired in AppDelegate)

    @objc func newTabCommand(_ sender: Any?)      { showCommandBar(.newTab) }
    @objc func focusAddressCommand(_ sender: Any?) { showCommandBar(.editURL) }
    @objc func reloadCommand(_ sender: Any?)      { browser.reload() }
    @objc func goBackCommand(_ sender: Any?)      { browser.goBack() }
    @objc func goForwardCommand(_ sender: Any?)   { browser.goForward() }
    @objc func toggleSplitCommand(_ sender: Any?) { browser.toggleSplit() }
    @objc func newSpaceCommand(_ sender: Any?)    { promptNewSpace() }

    @objc func closeTabCommand(_ sender: Any?) {
        if let id = browser.activeTabId { browser.closeTab(id) }
        else { window?.performClose(sender) }
    }

    @objc func forceReloadCommand(_ sender: Any?) { browser.reload() }
    @objc func stopLoadingCommand(_ sender: Any?) { browser.stop() }
    @objc func reopenClosedTabCommand(_ sender: Any?) { browser.reopenClosedTab() }
    @objc func selectNextTabCommand(_ sender: Any?) { browser.selectNextTab() }
    @objc func selectPrevTabCommand(_ sender: Any?) { browser.selectPrevTab() }
    @objc func zoomInCommand(_ sender: Any?) { browser.zoomIn() }
    @objc func zoomOutCommand(_ sender: Any?) { browser.zoomOut() }
    @objc func zoomResetCommand(_ sender: Any?) { browser.zoomReset() }
    @objc func homeCommand(_ sender: Any?) { browser.go("melon://start") }

    @objc func copyURLCommand(_ sender: Any?) {
        guard let u = browser.activeURLString else { return }
        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(u, forType: .string)
    }

    @objc func addBookmarkCommand(_ sender: Any?) { browser.toggleBookmarkActive() }

    @objc func findCommand(_ sender: Any?) {
        guard let window else { return }
        findBar.present(over: window,
                        onFind: { [weak self] text, fwd in self?.browser.find(text, forward: fwd) },
                        onClose: { [weak self] in self?.browser.clearFind() })
    }
    @objc func findNextCommand(_ sender: Any?) { findBar.repeatLast(forward: true) { [weak self] t, f in self?.browser.find(t, forward: f) } }
    @objc func findPrevCommand(_ sender: Any?) { findBar.repeatLast(forward: false) { [weak self] t, f in self?.browser.find(t, forward: f) } }

    @objc func newWindowCommand(_ sender: Any?) {
        let wc = MainWindowController()
        AppDelegate.extraWindows.append(wc)
        wc.showWindow(nil); wc.window?.makeKeyAndOrderFront(nil)
    }

    /// Open a URL (used by History/Bookmarks menu items via represented object).
    @objc func openHistoryItem(_ sender: NSMenuItem) {
        if let s = sender.representedObject as? String { browser.go(s, newTab: true) }
    }

    @objc func clearHistoryCommand(_ sender: Any?) {
        let a = NSAlert(); a.messageText = "Clear all browsing history?"
        a.addButton(withTitle: "Clear"); a.addButton(withTitle: "Cancel")
        if let window { a.beginSheetModal(for: window) { [weak self] r in if r == .alertFirstButtonReturn { self?.history.clear() } } }
    }
    @objc func showAllHistoryCommand(_ sender: Any?) { browser.newTab(url: URL(string: "melon://history")) }
    @objc func showBookmarksCommand(_ sender: Any?) { browser.newTab(url: URL(string: "melon://bookmarks")) }

    private var settings: SettingsWindowController?
    @objc func showSettingsCommand(_ sender: Any?) {
        if settings == nil { settings = SettingsWindowController() }
        settings?.showWindow(nil); settings?.window?.makeKeyAndOrderFront(nil)
    }

    @objc func helpCommand(_ sender: Any?) {
        let a = NSAlert()
        a.messageText = "Melon — Keyboard Shortcuts"
        a.informativeText = """
        ⌘T  New tab / go        ⌘L  Edit address
        ⌘R  Reload              ⇧⌘R  Force reload
        ⌘[ / ⌘]  Back / Forward  ⌘.  Stop
        ⌘F  Find on page        ⌘G / ⇧⌘G  Next / Previous
        ⌘+ / ⌘- / ⌘0  Zoom       ⌘D  Bookmark
        ⌃Tab / ⌃⇧Tab  Next / Previous tab
        ⇧⌘T  Reopen closed tab   ⌘W  Close tab
        ⌘S  Toggle sidebar      ⌘\\  Split view
        ⌘Y  History             ⌥⌘B  Bookmarks
        """
        a.runModal()
    }

    // MARK: - New Space

    private func promptNewSpace() {
        let alert = NSAlert()
        alert.messageText = "New Space (project)"
        alert.informativeText = "Name and optional folder path. A folder-backed Space scopes git/terminal/agents to it (§1.1)."
        let name = NSTextField(frame: NSRect(x: 0, y: 28, width: 300, height: 22))
        name.placeholderString = "Name"
        let folder = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 22))
        folder.placeholderString = "Folder path (optional)"
        let stack = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 52))
        stack.addSubview(name); stack.addSubview(folder)
        alert.accessoryView = stack
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        if let window {
            alert.beginSheetModal(for: window) { [weak self] resp in
                if resp == .alertFirstButtonReturn, !name.stringValue.isEmpty {
                    self?.model.createSpace(name: name.stringValue, folder: folder.stringValue)
                }
            }
        }
    }
}
