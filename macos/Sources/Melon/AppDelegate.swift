import AppKit

/// App lifecycle + the full browser menu bar. The Core is launched as a child so a
/// running agent/PTY shares the app lifecycle.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let core = CoreProcess()
    private var windowController: MainWindowController?
    private var signalSource: DispatchSourceSignal?
    /// Retains windows opened via File ▸ New Window.
    static var extraWindows: [MainWindowController] = []

    private let dynamicTag = 4242
    /// Menu items target this rather than one window, so a command always acts on the window in front.
    private let windowActions = ActiveWindowActions()

    /// Links from other apps (Melon as the default browser, `open -a Melon <url>`). Chromium's AppController registered
    /// itself for the GetURL Apple event during engine bring-up, before this delegate existed, and Melon never opens
    /// links through it; take the event back here so they reach the browser.
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(handleGetURL(_:withReply:)),
                                                     forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    }

    @objc private func handleGetURL(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
        guard let s = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue, let url = URL(string: s) else { return }
        openExternal([url])
    }

    /// Files dropped on the Dock icon or opened with Melon (an .html, a .pdf), and URLs when AppKit routes them here.
    func application(_ application: NSApplication, open urls: [URL]) { openExternal(urls) }

    /// Links arriving before the browser window is up (a cold launch from a link) wait here.
    private var pendingLinks: [URL] = []
    private var browserShown = false

    /// Open links from other apps: in a Little Melon window over the front browser window, as Arc does, or as tabs
    /// (Settings ▸ General). Files always open as tabs.
    private func openExternal(_ urls: [URL]) {
        let urls = urls.filter { ["http", "https", "file"].contains($0.scheme?.lowercased() ?? "") }
        guard !urls.isEmpty else { return }
        guard browserShown, let wc = linkTargetWindow else {
            pendingLinks += urls
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        if wc.window?.isMiniaturized == true { wc.window?.deminiaturize(nil) }
        wc.window?.makeKeyAndOrderFront(nil)
        for url in urls {
            if Prefs.shared.linksInLittleMelon, url.scheme != "file", urls.count == 1 { wc.openLittleArc(url) }
            else { wc.browser.newTab(url: url) }
        }
        Telemetry.shared.track("external_link_open", ["little": Prefs.shared.linksInLittleMelon])
    }

    /// The window a link from another app opens in: the frontmost normal (not private) browser window — Melon is in
    /// the background then, so there's no key window to ask — else a minimized one, else any browser window.
    private var linkTargetWindow: MainWindowController? {
        let ordered = NSApp.orderedWindows.compactMap { $0.windowController as? MainWindowController }
        let normal = ordered.filter { !$0.isPrivate }
        return normal.first(where: { $0.window?.isVisible == true })
            ?? MainWindowController.all.first(where: { !$0.isPrivate && $0.window?.isMiniaturized == true })
            ?? normal.first ?? active
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        DownloadArrival.shared.install()
        BrowserAgentLink.shared.start()   // agents' browser control (docs/BROWSER-MCP.md)
        LatinShortcutKeys.install()   // ⌘/⌃ shortcuts follow the key's place in layouts without Latin letters (Arabic…)
        DockBadge.shared.start()   // agents' badge on the Dock icon
        Diagnostics.shared.start()   // first, so the log file catches everything after it
        TestKeys.startIfAsked()
        // Load the Chromium engine framework (if embedded) BEFORE anything touches EngineBridge.
        // The shell links against NOTHING from the framework — it looks the principal class up via
        // NSClassFromString("MelonEngine") — so the dylib must be loaded into the process first.
        // This is what flips EngineBridge.shared.isAvailable on (which makes TabFactory build
        // Chromium-backed EngineWebTabs instead of the WKWebView fallback). Must run before the
        // window is built (window setup creates the first tab, which lazily inits EngineBridge and
        // calls initializeBrowserProcess — the Mode B non-blocking Chromium bring-up).
        EngineLoader.loadIfPresent()
        // When the Core finishes coming up, recover any tool tab that tried to load before its socket
        // existed (cold-start restore race). Set BEFORE start() so the signal is never missed; the closure
        // reads windowController lazily (assigned just below, before the run loop spins).
        // Every window: a Core that restarts later also has tool tabs to recover, wherever they are.
        core.onReady = {
            BrowserModel.coreIsUp = true
            MainWindowController.all.forEach { $0.browser.notifyCoreReady() }
        }
        core.onStatus = { [weak self] st in
            if st != .ready {
                BrowserModel.coreIsUp = false
                MainWindowController.all.forEach { $0.browser.notifyCoreDown() }
            }
            for wc in MainWindowController.all {
                wc.model.coreStatus = st
                wc.model.retryCore = { [weak self] in self?.core.retry() }
                if st == .ready { wc.model.refreshSoon() }
            }
        }
        core.start()
        let wc = MainWindowController(role: .primary)
        windowController = wc
        wc.model.coreStatus = core.status
        wc.model.retryCore = { [weak self] in self?.core.retry() }
        installMenu(target: windowActions)
        Shortcuts.shared.applyToMenu()   // customized keys show in the menus
        Telemetry.shared.trackLaunch()
        // The engine refuses installs until someone can ask the person, and first-run import installs extensions.
        ExtensionPrompts.shared.start()
        DisplayPicker.shared.start()
        // First run: the guide comes first; the browser window is built (hidden) behind it and fades in after.
        if Onboarding.needed {
            Onboarding.present { [weak self] in self?.showBrowser(wc, fadeIn: true) }
        } else {
            showBrowser(wc, fadeIn: false)
        }
        installCaptureSignal()
        DayOneCheckIn.shared.start()   // a day after the first launch: default browser + "what would make it better?"
        ContentBlocker.shared.start()
        GoogleServices.apply()
        Updater.shared.start()
        AXDump.install(for: wc)   // --melon-dump-ax / SIGUSR2 → accessibility tree on stderr
        // Dev: --melon-shot <path> captures the window a few seconds after launch (deterministic).
        let shotArg = MainWindowController.argValue("--melon-shot")
        NSLog("%@", "[Melon] --melon-shot = \(shotArg ?? "nil")")
        if let shot = shotArg {
            // Force a consistent large frame for dev screenshots (ignore the autosaved size).
            wc.window?.setContentSize(NSSize(width: 1440, height: 900))
            wc.window?.center()
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { WindowCapture.capture(to: shot) }
        }
    }

    private func showBrowser(_ wc: MainWindowController, fadeIn: Bool) {
        if fadeIn { wc.window?.alphaValue = 0 }
        wc.showWindow(nil)
        wc.window?.makeKeyAndOrderFront(nil)
        wc.applyInitialLayout()
        NSApp.activate(ignoringOtherApps: true)
        if fadeIn, let w = wc.window {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = A11y.reduceMotion ? 0 : 0.4
                w.animator().alphaValue = 1
            }
        }
        // Asked once the browser is up, so the system prompt never lands on the first-run guide.
        Notifier.requestAuthorization()
        ICloudPasswordsGuard.shared.start()
        NativeDialogActivation.shared.start()
        browserShown = true
        if !pendingLinks.isEmpty {
            let links = pendingLinks; pendingLinks = []
            // After the restored session has settled, so the link's tab or peek isn't replaced by it.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.openExternal(links) }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        Telemetry.shared.flush()
        OmniIntentStore.shared.flush()
        Diagnostics.shared.markCleanExit()
        core.stop()
        Updater.shared.installOnQuit()   // a staged update is swapped in once this process has exited
    }

    @objc func reportProblemCommand(_ sender: Any?) { FeedbackWindowController.present(kind: .bug) }
    @objc func requestFeatureCommand(_ sender: Any?) { FeedbackWindowController.present(kind: .feature) }
    @objc func showLogsCommand(_ sender: Any?) { Diagnostics.shared.revealLogs() }

    /// ⌘Q is held to quit, as in Chrome (see QuitConfirm); a click on the menu item quits at once.
    @objc func quitCommand(_ sender: Any?) { QuitConfirm.quit() }
    @objc func toggleWarnBeforeQuittingCommand(_ sender: Any?) {
        QuitConfirm.enabled.toggle()
        (sender as? NSMenuItem)?.state = QuitConfirm.enabled ? .on : .off
    }

    @objc func checkForUpdatesCommand(_ sender: Any?) {
        Updater.shared.check(userInitiated: true)
        active?.showSettings(pane: .about)   // About is where the update's progress shows
    }
    /// About Melon opens Settings on its About pane (version, updates, links), not the standard panel.
    @objc func showAboutPanel(_ sender: Any?) {
        NSApp.activate(ignoringOtherApps: true)
        active?.showSettings(pane: .about)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// Set once every page agreed, so the quit that follows goes straight through.
    private var pagesAgreedToQuit = false

    /// Quitting asks every loaded page first (beforeunload), window by window, as Chrome does: "Leave site?" can
    /// cancel the quit. A page that doesn't answer is named and can be closed anyway (see PageCloser), so no page can
    /// keep Melon from quitting. Windows whose pages already agreed (they were just closed) aren't asked again.
    /// While pages answer, the quit is cancelled and started again once they agree, like Chrome. (Not terminateLater:
    /// AppKit's wait for that reply doesn't drain the main queue here, and the pages' answers arrive on it.)
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if pagesAgreedToQuit { return .terminateNow }
        let pages = MainWindowController.all.filter { !$0.pagesAgreedToClose }.flatMap { $0.browser.loadedPages }
        var answer: Bool?
        PageCloser.ask(pages) { [weak self] ok in
            if answer == nil { answer = ok; return }
            guard ok, let self else { return }
            self.pagesAgreedToQuit = true
            sender.terminate(nil)
        }
        if let answer { return answer ? .terminateNow : .terminateCancel }
        answer = false
        return .terminateCancel
    }

    /// Returns the controller for the key window (for multi-window correctness).
    private var active: MainWindowController? { MainWindowController.frontmost ?? windowController }

    // MARK: - Menu

    private func installMenu(target wc: AnyObject) {
        let main = NSMenu()

        // App
        let appMenu = sub(main, "Melon")
        add(appMenu, "About Melon", #selector(AppDelegate.showAboutPanel(_:)), target: self)
        if Updater.isAvailable {
            add(appMenu, "Check for Updates…", #selector(AppDelegate.checkForUpdatesCommand(_:)), target: self)
        }
        appMenu.addItem(.separator())
        add(appMenu, "Settings…", #selector(MainWindowController.showSettingsCommand(_:)), ",", target: wc)
        add(appMenu, "Passwords…", #selector(MainWindowController.showPasswordsCommand(_:)), target: wc)
        appMenu.addItem(.separator())
        add(appMenu, "Hide Melon", #selector(NSApplication.hide(_:)), "h")
        add(appMenu, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        add(appMenu, "Show All", #selector(NSApplication.unhideAllApplications(_:)))
        appMenu.addItem(.separator())
        let warn = add(appMenu, "Warn Before Quitting (⌘Q)", #selector(AppDelegate.toggleWarnBeforeQuittingCommand(_:)), target: self)
        warn.state = QuitConfirm.enabled ? .on : .off
        add(appMenu, "Quit Melon", #selector(AppDelegate.quitCommand(_:)), "q", target: self)

        // File
        let file = sub(main, "File")
        add(file, "New Tab", #selector(MainWindowController.newTabCommand(_:)), "t", target: wc)
        add(file, "New Window", #selector(MainWindowController.newWindowCommand(_:)), "n", target: wc)
        add(file, "New Private Window", #selector(MainWindowController.newPrivateWindowCommand(_:)), "p", [.command, .shift], target: wc)
        add(file, "New Space", #selector(MainWindowController.newSpaceCommand(_:)), "n", [.command, .shift], target: wc)
        file.addItem(.separator())
        add(file, "Open Location…", #selector(MainWindowController.focusAddressCommand(_:)), "l", target: wc)
        add(file, "Open File…", #selector(MainWindowController.openFileCommand(_:)), "o", target: wc)
        file.addItem(.separator())
        add(file, "Save", #selector(MainWindowController.saveCommand(_:)), "s", target: wc)
        file.addItem(.separator())
        add(file, "Import From Browser…", #selector(MainWindowController.importFromBrowserCommand(_:)), "", target: wc)
        file.addItem(.separator())
        add(file, "Install Page as App…", #selector(MainWindowController.installAppCommand(_:)), "", target: wc)
        let appsItem = NSMenuItem(title: "Web Apps", action: nil, keyEquivalent: "")
        let appsMenu = NSMenu(title: "Web Apps"); appsMenu.delegate = WebAppsController.shared
        appsItem.submenu = appsMenu; file.addItem(appsItem)
        file.addItem(.separator())
        add(file, "Print…", #selector(MainWindowController.printCommand(_:)), "p", target: wc)
        file.addItem(.separator())
        add(file, "Reopen Closed Tab", #selector(MainWindowController.reopenClosedTabCommand(_:)), "t", [.command, .shift], target: wc)
        add(file, "Pin or Unpin Tab", #selector(MainWindowController.togglePinCommand(_:)), "d", target: wc)
        add(file, "Close Tab", #selector(MainWindowController.closeTabCommand(_:)), "w", target: wc)
        add(file, "Close Window", #selector(NSWindow.performClose(_:)), "w", [.command, .shift])

        // Edit — a custom menu that lets ⌘A/⌘Z/⌘X/⌘C/⌘V flow to the focused WEB view (so web apps like
        // Monaco / xterm / textareas handle them as keydowns) instead of being swallowed as menu actions.
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = WebAwareEditMenu(title: "Edit"); editItem.submenu = edit
        add(edit, "Undo", Selector(("undo:")), "z")
        add(edit, "Redo", Selector(("redo:")), "z", [.command, .shift])
        edit.addItem(.separator())
        add(edit, "Cut", #selector(NSText.cut(_:)), "x")
        add(edit, "Copy", #selector(NSText.copy(_:)), "c")
        add(edit, "Paste", #selector(NSText.paste(_:)), "v")
        // ⇧⌘V as in Arc (Chrome's ⌥⇧⌘V works too): paste without the copied text's formatting.
        add(edit, "Paste and Match Style", Selector(("pasteAndMatchStyle:")), "v", [.command, .shift])
        add(edit, "Select All", #selector(NSText.selectAll(_:)), "a")
        edit.addItem(.separator())
        let find = NSMenu(title: "Find")
        let findItem = NSMenuItem(title: "Find", action: nil, keyEquivalent: ""); findItem.submenu = find
        edit.addItem(findItem)
        add(find, "Find…", #selector(MainWindowController.findCommand(_:)), "f", target: wc)
        add(find, "Find Next", #selector(MainWindowController.findNextCommand(_:)), "g", target: wc)
        add(find, "Find Previous", #selector(MainWindowController.findPrevCommand(_:)), "g", [.command, .shift], target: wc)

        // View
        let view = sub(main, "View")
        add(view, "Reload Page", #selector(MainWindowController.reloadCommand(_:)), "r", target: wc)
        add(view, "Force Reload", #selector(MainWindowController.forceReloadCommand(_:)), "r", [.command, .shift], target: wc)
        add(view, "Stop", #selector(MainWindowController.stopLoadingCommand(_:)), ".", target: wc)
        view.addItem(.separator())
        add(view, "Actual Size", #selector(MainWindowController.zoomResetCommand(_:)), "0", target: wc)
        add(view, "Zoom In", #selector(MainWindowController.zoomInCommand(_:)), "+", target: wc)
        add(view, "Zoom Out", #selector(MainWindowController.zoomOutCommand(_:)), "-", target: wc)
        view.addItem(.separator())
        add(view, "Reader Mode", #selector(MainWindowController.readerModeCommand(_:)), "r", [.command, .option], target: wc)
        add(view, "Translate Page", #selector(MainWindowController.translatePageCommand(_:)), "t", [.command, .option], target: wc)
        add(view, "Toggle Sidebar", #selector(MainWindowController.toggleSidebarCommand(_:)), "/", target: wc)
        add(view, "Toggle Split View", #selector(MainWindowController.toggleSplitCommand(_:)), "\\", target: wc)
        add(view, "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])

        // Develop
        let develop = sub(main, "Develop")
        add(develop, "Toggle Developer Tools", #selector(MainWindowController.toggleDevToolsCommand(_:)), "i", [.command, .option], target: wc)
        add(develop, "View Source", #selector(MainWindowController.viewSourceCommand(_:)), "u", [.command, .option], target: wc)
        develop.addItem(.separator())
        add(develop, "Experimental Features (chrome://flags)", #selector(MainWindowController.showChromeFlagsCommand(_:)), target: wc)
        develop.addItem(.separator())
        let inspectNote = NSMenuItem(title: "Inspect Element — right-click any page (opens DevTools)", action: nil, keyEquivalent: "")
        inspectNote.isEnabled = false
        develop.addItem(inspectNote)

        // History (dynamic tail)
        let history = sub(main, "History")
        history.delegate = self
        add(history, "Back", #selector(MainWindowController.goBackCommand(_:)), "[", target: wc)
        add(history, "Forward", #selector(MainWindowController.goForwardCommand(_:)), "]", target: wc)
        add(history, "Home", #selector(MainWindowController.homeCommand(_:)), "H", [.command, .shift], target: wc)
        history.addItem(.separator())
        add(history, "Show All History", #selector(MainWindowController.showAllHistoryCommand(_:)), "y", target: wc)
        add(history, "Archived Tabs…", #selector(MainWindowController.showArchiveCommand(_:)), target: wc)
        add(history, "Clear History…", #selector(MainWindowController.clearHistoryCommand(_:)), target: wc)
        history.addItem(.separator())  // dynamic items appended below this

        // Window
        let window = sub(main, "Window")
        add(window, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(window, "Zoom", #selector(NSWindow.performZoom(_:)))
        window.addItem(.separator())
        add(window, "Show Next Tab", #selector(MainWindowController.selectNextTabCommand(_:)), "\t", [.control], target: wc)
        add(window, "Show Previous Tab", #selector(MainWindowController.selectPrevTabCommand(_:)), "\t", [.control, .shift], target: wc)
        window.addItem(.separator())
        add(window, "Next Space", #selector(MainWindowController.nextSpaceCommand(_:)), target: wc)
        add(window, "Previous Space", #selector(MainWindowController.previousSpaceCommand(_:)), target: wc)
        let spaceGo = NSMenu(title: "Go to Space")
        for n in 1...9 {
            let it = NSMenuItem(title: n == 9 ? "Last Space" : "Space \(n)", action: #selector(MainWindowController.goToSpaceNumberCommand(_:)), keyEquivalent: "")
            it.tag = n; it.target = wc; spaceGo.addItem(it)
        }
        let spaceGoItem = NSMenuItem(title: "Go to Space", action: nil, keyEquivalent: ""); spaceGoItem.submenu = spaceGo
        window.addItem(spaceGoItem)
        window.addItem(.separator())
        add(window, "Task Manager", #selector(MainWindowController.taskManagerCommand(_:)), target: wc)
        window.addItem(.separator())
        add(window, "Bring All to Front", #selector(NSApplication.arrangeInFront(_:)))
        AccessibilityMenu.install(window: window, view: view, target: wc)   // ⌘1…9, ⌃⌘↑/↓, ⌘⇧S discoverable
        NSApp.windowsMenu = window

        // Help
        let help = sub(main, "Help")
        add(help, "Keyboard Shortcuts", #selector(MainWindowController.helpCommand(_:)), "?", target: wc)
        help.addItem(.separator())
        if Diagnostics.shared.canSend {
            add(help, "Report a Problem…", #selector(AppDelegate.reportProblemCommand(_:)), target: self)
            add(help, "Request a Feature…", #selector(AppDelegate.requestFeatureCommand(_:)), target: self)
        }
        add(help, "Show Logs in Finder", #selector(AppDelegate.showLogsCommand(_:)), target: self)
        NSApp.helpMenu = help

        NSApp.mainMenu = main
    }

    /// Rebuild the dynamic tail of History when opened.
    func menuNeedsUpdate(_ menu: NSMenu) {
        guard let wc = active else { return }
        menu.items.filter { $0.tag == dynamicTag }.forEach { menu.removeItem($0) }
        let rows: [LinkEntry]
        switch menu.title {
        case "History": rows = wc.history.recent(15, profile: wc.historyProfile)
        default: return
        }
        if rows.isEmpty {
            let none = NSMenuItem(title: "No history yet", action: nil, keyEquivalent: "")
            none.isEnabled = false; none.tag = dynamicTag; menu.addItem(none)
            return
        }
        for e in rows {
            let it = NSMenuItem(title: e.title.isEmpty ? e.url : e.title,
                                action: #selector(MainWindowController.openHistoryItem(_:)), keyEquivalent: "")
            it.representedObject = e.url; it.target = wc; it.tag = dynamicTag
            menu.addItem(it)
        }
    }

    // MARK: - Helpers

    private func sub(_ main: NSMenu, _ title: String) -> NSMenu {
        let item = NSMenuItem(); main.addItem(item)
        let menu = NSMenu(title: title); item.submenu = menu
        return menu
    }

    @discardableResult
    private func add(_ menu: NSMenu, _ title: String, _ action: Selector?, _ key: String = "",
                     _ mods: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        if !key.isEmpty { item.keyEquivalentModifierMask = mods }
        item.target = target
        menu.addItem(item)
        return item
    }

    // MARK: - Self-capture (dev)

    private func installCaptureSignal() {
        signal(SIGUSR1, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
        src.setEventHandler {
            WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-shot.png")
        }
        src.resume()
        signalSource = src
    }
}

/// Forwards menu actions to whichever browser window is in front, so ⌘T in a private window can't land in a normal one.
final class ActiveWindowActions: NSObject {
    @MainActor private var target: MainWindowController? { MainWindowController.frontmost }
    override func responds(to selector: Selector!) -> Bool {
        if super.responds(to: selector) { return true }
        return MainActor.assumeIsolated { target?.responds(to: selector) ?? false }
    }
    override func forwardingTarget(for selector: Selector!) -> Any? { MainActor.assumeIsolated { target } }
}

/// The Edit menu. Standard editing key equivalents (⌘A/⌘Z/⌘X/⌘C/⌘V, ⇧⌘Z) are normally turned into menu
/// ACTIONS (selectAll:/undo:/…) before the keystroke reaches the page — which breaks web apps that handle
/// these as keydowns (Monaco's select-all/undo, xterm, contentEditable). When the first responder is a WEB
/// view (not a native NSText field), we decline the key equivalent so the keystroke flows to the page; the
/// menu still SHOWS the shortcut and still works on click + in native fields.
final class WebAwareEditMenu: NSMenu {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if let fr = NSApp.keyWindow?.firstResponder, !(fr is NSText) {
            let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if mods == [.command], ["a", "z", "x", "c", "v"].contains(key) { return false }
            if mods == [.command, .shift], key == "z" || key == "v" { return false }
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// Paste and Match Style in Melon's own text fields (the command bar, rename fields): plain text, as in a web page.
extension NSTextView {
    @objc func pasteAndMatchStyle(_ sender: Any?) { pasteAsPlainText(sender) }
}
