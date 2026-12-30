import AppKit
import SwiftUI
import Combine
import PDFKit
import MelonVault

/// The main window. AppKit-cored NSSplitViewController: native SwiftUI sidebar
/// (Arc tabs + spaces) | AppKit tab-host content area (web views) | native SwiftUI right rail.
/// The two chrome items are the fixed elements (§1.3); the center hosts the active tab(s).
@MainActor
final class MainWindowController: NSWindowController, NSWindowDelegate {
    let model = AppModel()
    let browser = BrowserModel()
    let history = HistoryStore.shared
    let session = SessionStore()
    private var keyMonitor: Any?
    private var spaceSwipeMonitor: Any?
    private var spaceSwipe = (active: false, fired: false, travel: CGFloat(0))
    private let commandBar = CommandBarController()
    let littleArc = LittleArcController()
    /// A Little Melon peek is open over this window.
    var isPeeking: Bool { littleArc.presentedURL != nil }
    let quickAsk = QuickAskController()
    let findBar = FindController()
    private var container: ContentContainerView!
    private var sidebarItem: NSSplitViewItem!
    private var splitVC: NSSplitViewController!
    private(set) var chromeBackground: ChromeBackgroundView!
    private var cancellables: Set<AnyCancellable> = []
    /// The first window owns session restore; other windows start with one tab; private windows also record nothing.
    enum Role { case primary, secondary, privateBrowsing }
    private(set) var role: Role = .primary
    var isPrivate: Bool { role == .privateBrowsing }

    /// The browser window in front, looking through child panels (command bar, peek) to their parent window.
    /// Windows a dev hook opened (kept alive for the capture).
    static var testWindows: [NSWindow] = []

    static var frontmost: MainWindowController? {
        func owner(_ w: NSWindow?) -> MainWindowController? {
            var cur = w
            while let c = cur {
                if let m = c.windowController as? MainWindowController { return m }
                cur = c.parent
            }
            return nil
        }
        return owner(NSApp.keyWindow) ?? owner(NSApp.mainWindow)
            ?? NSApp.orderedWindows.lazy.compactMap { $0.windowController as? MainWindowController }.first
    }
    private static var devToolsObserverInstalled = false
    static var all: [MainWindowController] { NSApp.windows.compactMap { $0.windowController as? MainWindowController } }

    convenience init(role: Role = .primary) {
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
        // Drag the window ONLY from the top title-bar strip (added in buildUI), NOT from anywhere in
        // the body — otherwise dragging a sidebar tab (or any click-drag) moves the whole window.
        window.isMovableByWindowBackground = false
        window.isMovable = true
        window.backgroundColor = NSColor(srgbRed: 0x17/255, green: 0x17/255, blue: 0x19/255, alpha: 1)
        window.minSize = NSSize(width: 740, height: 500)   // fits half of a 13" screen (macOS tiling)
        window.isRestorable = false   // Melon restores its own session; macOS must never reopen a private window's state
        // An isolated run (tests, audits: MELON_APP_SUPPORT set) must not overwrite the user's saved window frame.
        let isolated = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"] != nil
        if role == .primary && !isolated {
            window.setFrameAutosaveName("MelonMainWindowV4")
            // Restore the last session's window frame; only fall back to a centered default on first launch
            // (setFrameAutosaveName alone enables SAVING but doesn't RESTORE — that needs setFrameUsingName).
            if !window.setFrameUsingName("MelonMainWindowV4") {
                window.setContentSize(NSSize(width: 1380, height: 900))
                window.center()
            }
        }
        self.init(window: window)
        self.role = role
        // Keep the RESTORED frame: NSWindowController cascades (offsets) the window on showWindow by default,
        // which was overriding the autosaved position so the window never reopened where it was left.
        shouldCascadeWindows = false
        window.delegate = self   // defines the zoom "standard frame" → reliable double-click maximize⇄restore
        browser.isPrivateWindow = isPrivate
        browser.history = isPrivate ? nil : history
        browser.activeSpace = { [weak model] in model?.activeSpaceId }
        browser.session = role == .primary ? session : nil
        browser.onPrivateWindowEmptied = { [weak self] in self?.window?.performClose(nil) }
        browser.onSwitchSpaceForTab = { [weak self] sid in
            guard let self, self.model.spaces.contains(where: { $0.id == sid }) else { return }
            self.model.activeSpaceId = sid
            self.browser.currentSpaceId = sid
        }
        if role == .primary { ImportSheetController.shared.attach(history: history, model: model, browser: browser) }
        if !isPrivate { model.loadCachedSpaces() }
        buildUI()
        if !isPrivate { model.start() }
        bind()
        placeTrafficLights()
        guard role == .primary else {
            // A new window opens beside the one in front, at the same size.
            let from = Self.frontmost?.window?.frame
            let size = from?.size ?? NSSize(width: 1380, height: 900)
            window.setFrame(NSRect(origin: from.map { NSPoint(x: $0.minX + 28, y: $0.minY - 28) } ?? .zero, size: size), display: false)
            if from == nil { window.center() }
            // The Spaces' Favorites, Pinned tabs and folders, as the main window has them (a private window has none).
            if !isPrivate, let main = Self.all.first(where: { $0.role == .primary }) ?? Self.all.first(where: { $0 !== self && !$0.isPrivate }) {
                browser.currentSpaceId = main.browser.currentSpaceId
                browser.adoptPinned(from: main.browser)
            }
            browser.newTab()
            return
        }
        // Restore last session, else open one tab. Dev override: --melon-open <url> or MELON_OPEN_URL.
        let overrideURL = Self.argValue("--melon-open") ?? ProcessInfo.processInfo.environment["MELON_OPEN_URL"]
        if let s = overrideURL, !s.isEmpty, let u = URL(string: s) {
            browser.newTab(url: u)
        } else if !browser.restoreSession() {
            browser.newTab()
        }
        browser.startAutoArchive()
        MemoryRelief.shared.attach(browser)
        MediaController.shared.attach(browser)
        CloudMessages.shared.start()
        CloudSync.shared.attach(model: model, browser: browser)
        // A self-build has no cloud, but the test hook (MELON_TEST_VAULT_CTL, never in an official build) still drives it.
        if VaultTestHook.enabled, SyncExtras.shared.browser == nil, !browser.isPrivateWindow {
            SyncExtras.shared.model = model
            SyncExtras.shared.browser = browser
            VaultTestHook.start()
        }
        // Bookmarks from before they became pinned tabs move into a pinned folder, once the Spaces are known.
        model.$spaces.first { !$0.isEmpty }
            .sink { [weak self] spaces in
                guard let self else { return }
                BookmarksMigration.run(into: self.browser, spaceId: self.model.activeSpaceId ?? spaces.first?.id)
            }
            .store(in: &cancellables)
        // Dev: --melon-install <id|url> installs a Web Store extension on launch (test).
        if let inst = Self.argValue("--melon-install"), #available(macOS 15.4, *) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { WebExtensionsManager.shared.installFromWebStore(inst) }
        }
        // Dev: --melon-new-tab <url> opens a tab in the active Space 6 s after launch (test).
        if let u = Self.argValue("--melon-new-tab") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 14.0) { [weak self] in _ = self?.browser.newTab(url: URL(string: u)) }
        }
        // Dev: --melon-load-ext <folder> loads an unpacked extension a few seconds after launch (test).
        if let dir = Self.argValue("--melon-load-ext") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
                let e = EngineBridge.shared.engine
                let id = e?.loadExtension?(fromPath: dir) ?? nil
                NSLog("%@", "[Melon] load-ext \(dir): \(id ?? "nil")")
                for d in [2.0, 10.0] {
                    DispatchQueue.main.asyncAfter(deadline: .now() + d) {
                        let l = e?.listExtensions() ?? []
                        NSLog("%@", "[Melon] load-ext list after \(d)s: \(l.map { "\($0["name"] ?? "?"):enabled=\($0["enabled"] ?? "?")" })")
                        if d > 5, let v = self.browser.activeTabId.flatMap({ self.browser.host(for: $0)?.view }) {
                            for x in l {
                                let popup = e?.makeExtensionPopupView?(forId: x["id"] as? String ?? "", inActiveView: v) ?? nil
                                NSLog("%@", "[Melon] load-ext popup \(x["name"] ?? "?"): \(popup != nil ? "opened" : "none")")
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-eval "<js>" runs JS in the active tab and writes the result to
        // --melon-eval-out (default /tmp/melon-eval.txt) — lets the agent drive/test pages.
        if let js = Self.argValue("--melon-eval") {
            let out = Self.argValue("--melon-eval-out") ?? "/tmp/melon-eval.txt"
            let delay = Self.argValue("--melon-eval-delay").flatMap { Double($0) } ?? 5.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.browser.evalActive(js) { result in
                    try? (result ?? "<nil>").write(toFile: out, atomically: true, encoding: .utf8)
                    NSLog("%@", "[Melon] eval → \(out): \(result ?? "nil")")
                }
            }
        }
        // Dev: --melon-test-paste-plain <out>: opens a page with a contenteditable #ed, puts rich text on the clipboard,
        // presses ⌘V then ⇧⌘V in it and writes what each pasted (its HTML) to <out>. The clipboard is put back after.
        if let out = Self.argValue("--melon-test-paste-plain") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                self?.browser.newTab(url: URL(string: "data:text/html,%3Cdiv%20id%3D%22ed%22%20contenteditable%20style%3D%22min-height%3A80px%22%3E%3C%2Fdiv%3E"))
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                guard let self, let window = self.window else { return }
                let pb = NSPasteboard.general
                let saved = pb.pasteboardItems?.map { item in item.types.compactMap { t in item.data(forType: t).map { (t, $0) } } } ?? []
                pb.clearContents()
                pb.setString("<b>Bold</b> <i>styled</i>", forType: .html)
                pb.setString("Bold styled", forType: .string)
                func press(_ mods: NSEvent.ModifierFlags) {
                    for type in [NSEvent.EventType.keyDown, .keyUp] {
                        if let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: mods, timestamp: ProcessInfo.processInfo.systemUptime,
                                                    windowNumber: window.windowNumber, context: nil, characters: "v", charactersIgnoringModifiers: "v",
                                                    isARepeat: false, keyCode: 9) { window.sendEvent(e) }
                    }
                }
                var results: [String] = []
                let focus = "(()=>{const e=document.getElementById('ed');e.innerHTML='';e.focus();return {ok:true}})()"
                let read = "(()=>({html:document.getElementById('ed').innerHTML}))()"
                self.browser.evalActive(focus) { _ in
                    press([.command])
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                        self.browser.evalActive(read) { r in
                            results.append("cmd-v: \(r ?? "nil")")
                            self.browser.evalActive(focus) { _ in
                                press([.command, .shift])
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                                    self.browser.evalActive(read) { r2 in
                                        results.append("shift-cmd-v: \(r2 ?? "nil")")
                                        pb.clearContents()
                                        for item in saved {
                                            let it = NSPasteboardItem()
                                            for (t, d) in item { it.setData(d, forType: t) }
                                            pb.writeObjects([it])
                                        }
                                        try? results.joined(separator: "\n").write(toFile: out, atomically: true, encoding: .utf8)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-autofill <password|code|card> opens that AutoFill picker on the active tab's focused field
        // (as AutoFill ▸ … from its context menu would) after --melon-eval-delay + 1 s.
        if let k = Self.argValue("--melon-test-autofill"), let kind = WebAutoFill.Kind(rawValue: k) {
            let delay = (Self.argValue("--melon-eval-delay").flatMap { Double($0) } ?? 5.5) + 1
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self, let id = self.browser.activeTabId, let host = self.browser.host(for: id) else { return }
                WebAutoFill.shared.run(kind, in: host, at: NSPoint(x: 160, y: 120))
            }
        }
        // Dev: --melon-test-ctxmenu <out> --melon-test-ctxmenu-points "x,y;x,y" right-clicks each point of the active
        // page (its own top-left points) after --melon-eval-delay + 1 s, writes each context menu's items (submenus
        // indented) to <out>, and closes it. Events go to this window only.
        if let out = Self.argValue("--melon-test-ctxmenu") {
            let points = (Self.argValue("--melon-test-ctxmenu-points") ?? "100,100").split(separator: ";").map {
                let v = $0.split(separator: ",").compactMap { Double($0) }
                return NSPoint(x: v.first ?? 100, y: v.count > 1 ? v[1] : 100)
            }
            let delay = (Self.argValue("--melon-eval-delay").flatMap { Double($0) } ?? 5.5) + 1
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.dumpContextMenus(at: points, to: out)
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
        // Dev: --melon-test-reorder opens a 2nd tab then programmatically reorders (verifies the
        // moveTab model + sidebar re-render end-to-end; the drag/context-menu gestures that trigger
        // it in normal use are standard SwiftUI and can't be driven by synthetic events).
        if CommandLine.arguments.contains("--melon-test-spacekeys") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in self?.runSpaceKeysTest() }
        }
        // Dev: --melon-test-sidebar-render <png> draws the remote pill's states and the split drop hints.
        if let i = CommandLine.arguments.firstIndex(of: "--melon-test-sidebar-render"), i + 1 < CommandLine.arguments.count {
            let path = CommandLine.arguments[i + 1]
            _ = SSHHostNames.shared.name(for: "sideprojects")
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { SidebarDevRender.render(to: path, accentHex: "#5B8DEF") }
        }
        // Dev: --melon-test-spacerow fills the Space switcher (eight Spaces, three with agent badges) for screenshots.
        if CommandLine.arguments.contains("--melon-test-spacerow") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                // MELON_TEST_ACCENT: the Spaces' colour (the badges must look the same on any). The last Space is on another
                // computer (an SSH host that doesn't answer), for the remote marker.
                let accent = ProcessInfo.processInfo.environment["MELON_TEST_ACCENT"] ?? "#5B8DEF"
                for (n, icon) in [("Travel", "✈️"), ("Film", "🎬"), ("Ring", "💍"), ("Melon", "🍉"), ("Code", "🐙"), ("Calm", "🌸"), ("Work", "💼")] {
                    self.model.createSpace(name: n, folder: n == "Work" ? "/srv/work" : nil, icon: icon, accent: accent, ssh: n == "Work" ? "nohost.invalid" : nil)
                }
                // Once they exist (creating a Space is asynchronous).
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    let ids = self.model.spaces.map(\.id)
                    for (i, state) in [(ids.count - 4, "done"), (ids.count - 3, "waiting"), (ids.count - 2, "running"), (ids.count - 1, "waiting")] where i >= 0 {
                        AgentBadges.shared.note("test-run-\(i)", state: "running", spaceId: ids[i])
                        AgentBadges.shared.note("test-run-\(i)", state: state, spaceId: ids[i])
                    }
                    if let last = ids.last { self.switchToSpace(last) }
                }
            }
        }
        if CommandLine.arguments.contains("--melon-test-reorder") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
                self?.browser.newTab(url: URL(string: "https://example.com"))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) {
                    guard let self else { return }
                    let before = self.browser.visibleTabs.filter { !$0.pinned }
                    NSLog("%@", "[Melon] reorder-test BEFORE: \(before.map { $0.title.prefix(16) })")
                    if before.count >= 2 { self.browser.moveTab(before.last!.id, before: before.first!.id) }
                    let after = self.browser.visibleTabs.filter { !$0.pinned }
                    NSLog("%@", "[Melon] reorder-test AFTER:  \(after.map { $0.title.prefix(16) })")
                }
            }
        }
        // Dev: --melon-test-folder opens a 2nd tab, creates a folder, and nests the 2nd tab in it
        // (verifies the folder model + sidebar grouping render; the context-menu/drag triggers are
        // standard and can't be driven by synthetic events).
        if CommandLine.arguments.contains("--melon-test-folder") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
                self?.browser.newTab(url: URL(string: "https://example.com"))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) {
                    guard let self else { return }
                    let open = self.browser.visibleTabs.filter { !$0.pinned }
                    if let last = open.last {
                        self.browser.newFolder(named: "Work Stuff", containing: last.id, edit: false)
                        NSLog("%@", "[Melon] folder-test: created 'Work Stuff' with \(last.title.prefix(16)); folders=\(self.browser.visibleFolders.count)")
                    }
                }
            }
        }
        // Dev: --melon-test-pwbanner shows the native password Save banner (verifies the card without the engine).
        if CommandLine.arguments.contains("--melon-test-pwbanner") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
                self?.browser.hostView?.showPasswordSavePrompt(promptId: "test", host: "example.com",
                    username: "alice@example.com", isUpdate: false) { NSLog("%@", "[Melon] pwbanner choice: \($0)") }
            }
        }
        // Dev: --melon-test-grid builds a 2-D grid `A B / C B` via the edge-split API (verifies the
        // recursive pane-tree layout + dividers; the drag-to-edge gesture can't be driven synthetically).
        if CommandLine.arguments.contains("--melon-test-grid") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 7.0) { [weak self] in
                guard let self else { NSLog("[Melon] grid-test: self gone"); return }
                NSLog("[Melon] grid-test: START")
                // Build a COMPLEX 5-pane, 3-level grid to stress the recursive layout for overlaps/gaps:
                //   ┌───┬───┐   left column: A over (C | E);  right column: B over D
                //   │ A │ B │   tree: split(h,[ split(v,[A, split(h,[C,E])]), split(v,[B,D]) ])
                //   ├─┬─┼───┤
                //   │C│E│ D │
                //   └─┴─┴───┘
                let a = self.browser.newTab(url: URL(string: "https://example.com/"))   // fresh active pane A
                let b = self.browser.newTab(url: URL(string: "https://example.net/"), activate: false)
                self.browser.splitWithTab(b, onEdgeOf: a, edge: .right)              // A | B
                let c = self.browser.newTab(url: URL(string: "https://example.org/"), activate: false)
                self.browser.splitWithTab(c, onEdgeOf: a, edge: .bottom)             // (A/C) | B
                let d = self.browser.newTab(url: URL(string: "https://example.edu/"), activate: false)
                self.browser.splitWithTab(d, onEdgeOf: b, edge: .bottom)             // (A/C) | (B/D)
                let e = self.browser.newTab(url: URL(string: "https://iana.org/"), activate: false)
                self.browser.splitWithTab(e, onEdgeOf: c, edge: .right)              // (A/(C|E)) | (B/D)
                let nm: [UUID: String] = [a: "A", b: "B", c: "C", d: "D", e: "E"]
                NSLog("%@", "[Melon] grid-test: BUILT leaves=\(self.browser.paneTree?.leaves.count ?? -1) tree=\(self.browser.paneTree?.describe { nm[$0] ?? "?" } ?? "nil")")
                // Limit probes — the layout already sits at depth 3, so a deeper split must be REFUSED and
                // canPlacePane must agree. Splitting E vertically would nest a 4th level under split(h,[C,E]).
                let f = self.browser.newTab(activate: false)
                let canDeeper = self.browser.canPlacePane(f, onEdgeOf: e, edge: .bottom)
                self.browser.splitWithTab(f, onEdgeOf: e, edge: .bottom)
                NSLog("%@", "[Melon] grid-test: LIMIT depth>3 canPlace=\(canDeeper) leavesAfter=\(self.browser.paneTree?.leaves.count ?? -1) (expect canPlace=false leavesAfter=5)")
                // Breadth probe: nested same-axis splits must FLATTEN so the per-axis count is real, and a
                // 5-wide row must exceed the limit (the "columns max isn't applying" bug — too many nested
                // same-axis splits each had ≤4 children yet showed >4 columns).
                let row5 = PaneNode(axis: .horizontal, children: (0..<5).map { _ in PaneNode(leaf: UUID()) }, fractions: [])
                let nested = PaneNode(axis: .horizontal, children: [
                    PaneNode(axis: .horizontal, children: [PaneNode(leaf: UUID()), PaneNode(leaf: UUID())], fractions: []),
                    PaneNode(leaf: UUID())], fractions: [])
                NSLog("%@", "[Melon] grid-test: LIMIT breadth row5.within=\(row5.withinLimits) nestedFlat.widest=\(nested.flattened().widestSplit) (expect within=false widest=3)")
            }
        }
        // Dev: --melon-test-switcher builds a few tabs, visits them (populating MRU + thumbnails), then
        // opens the ⌃Tab switcher so it can be screenshotted (the hold/release gesture isn't synthesizable).
        if CommandLine.arguments.contains("--melon-test-switcher") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
                guard let self else { return }
                let a = self.browser.newTab(url: URL(string: "https://example.com/"))
                let b = self.browser.newTab(url: URL(string: "https://example.net/"))
                let c = self.browser.newTab(url: URL(string: "https://www.iana.org/"))
                // Visit each tab with a pause so its thumbnail is captured (debounced ~0.6s) + MRU builds.
                let visits: [(Double, UUID)] = [(4.0, a), (5.2, b), (6.4, c)]
                for (t, id) in visits { DispatchQueue.main.asyncAfter(deadline: .now() + t) { self.browser.select(id) } }
                DispatchQueue.main.asyncAfter(deadline: .now() + 7.6) {
                    TabSwitcher.shared.step(1, browser: self.browser)   // open onto the previous tab (b)
                    NSLog("%@", "[Melon] switcher-test: OPEN mru=\(self.browser.mruVisibleTabs().map { $0.displayTitle })")
                }
                // Then what releasing ⌃ does: the highlighted tab (the previous one) must become active.
                DispatchQueue.main.asyncAfter(deadline: .now() + 9.1) {
                    TabSwitcher.shared.commit()
                    NSLog("[Melon] switcher-test: COMMIT active=%@ (expected example.net)", self.browser.activeTab?.url ?? "none")
                }
            }
        }
        // Dev: --melon-test-resize swings the window's width back and forth at 60 Hz for 10 s, starting 20 s after launch,
        // so CPU while resizing can be measured against the idle seconds around it.
        // MELON_TEST_VISIT=<n> first opens the Space's first n tabs, 0.8 s apart, so that many pages are live.
        if CommandLine.arguments.contains("--melon-test-resize") {
            let visit = Int(ProcessInfo.processInfo.environment["MELON_TEST_VISIT"] ?? "") ?? 0
            if visit > 0 {
                // Waits for the Space to arrive from the Core (until then only the startup tab is visible).
                Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] t in
                    guard let self else { t.invalidate(); return }
                    guard self.browser.currentSpaceId != nil, self.browser.visibleTabs.count > 1 else { return }
                    t.invalidate()
                    let ids = Array(self.browser.visibleTabs.prefix(visit).map(\.id))
                    // …then back to the first, whose pane was hidden meanwhile.
                    for (i, id) in (ids + ids.prefix(1)).enumerated() {
                        DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.8) { self.browser.select(id) }
                    }
                    NSLog("[Melon] resize-test: visiting %d tabs", ids.count)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 20 + Double(visit) * 0.8) { [weak self] in
                guard let self, let w = self.window else { return }
                let start = Date(), base = w.frame
                func cpu() -> Double {
                    var u = rusage(); getrusage(RUSAGE_SELF, &u)
                    return Double(u.ru_utime.tv_sec + u.ru_stime.tv_sec) + Double(u.ru_utime.tv_usec + u.ru_stime.tv_usec) / 1e6
                }
                let cpu0 = cpu()
                var inFrame = 0.0, frames = 0, worst = 0.0
                NSLog("[Melon] resize-test: start")
                Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { t in
                    let e = Date().timeIntervalSince(start)
                    guard e < 10 else {
                        t.invalidate(); w.setFrame(base, display: true)
                        NSLog("[Melon] resize-test: end — process CPU %.0f%% of a core; %d frames, main thread %.1f ms per frame (worst %.1f)",
                              (cpu() - cpu0) / e * 100, frames, inFrame / Double(max(frames, 1)) * 1000, worst * 1000)
                        return
                    }
                    var f = base
                    f.size.width = base.width - 300 + 300 * CGFloat(sin(e * 2))
                    let t0 = Date()
                    w.setFrame(f, display: true)
                    w.displayIfNeeded(); CATransaction.flush()
                    let d = Date().timeIntervalSince(t0)
                    inFrame += d; frames += 1; worst = max(worst, d)
                }
            }
        }
        // Dev: --melon-test-close checks closing and keys against real pages: "Leave site?" (Stay, then Leave), a page
        // stuck in beforeunload, a page that keeps opening alerts, a hung page, the Shortcuts web priorities, and
        // finally quitting (Stay keeps Melon open, Leave quits). Dialogs are answered by the test; with
        // MELON_TEST_SHOTS=<dir> each one is captured first. Results go to the log as "close-test:" lines.
        // Dev: --melon-test-reveal selects tabs off screen, in a closed folder and in another Space; MELON_SHOT_PATH gets
        // a shot after each (…-1.png, -2.png, -3.png) and the log says where each one ended up.
        if CommandLine.arguments.contains("--melon-test-reveal") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self, self.model.spaces.count >= 2 else { NSLog("[Melon] reveal-test: needs two Spaces"); return }
                let page = { (n: String) in self.pageTab("<title>\(n)</title><h1>\(n)</h1>") }
                var ids: [UUID] = []
                for i in 1...30 { ids.append(page("Tab \(i)")) }
                let inFolder = page("Tab in a folder")
                let folder = self.browser.newFolder(named: "Closed folder", containing: inFolder, edit: false)
                self.browser.toggleFolder(folder)   // closed
                self.browser.select(ids[0])
                let other = self.model.spaces.first { $0.id != self.model.activeSpaceId }!
                let here = self.model.activeSpaceId
                self.model.activeSpaceId = other.id; self.browser.currentSpaceId = other.id
                let away = page("Tab in \(other.name)")
                self.model.activeSpaceId = here; self.browser.currentSpaceId = here
                self.browser.select(ids[0])
                let shot = { (n: Int) in
                    if let p = ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] {
                        WindowCapture.capture(to: p.replacingOccurrences(of: ".png", with: "-\(n).png"))
                    }
                }
                let steps: [(Double, () -> Void)] = [
                    (2, { self.browser.select(ids[29]) }),
                    (1.5, { shot(1); self.browser.select(inFolder) }),
                    (1.5, { shot(2)
                            let open = !(self.browser.folders.first { $0.id == folder }?.collapsed ?? true)
                            NSLog("[Melon] reveal-test: folder opened=%@", open ? "yes" : "no")
                            self.browser.select(away) }),
                    (1.5, { shot(3)
                            NSLog("[Melon] reveal-test: space switched=%@ active=%@", self.model.activeSpaceId == other.id ? "yes" : "no",
                                  self.browser.activeTabId == away ? "away tab" : "other") }),
                ]
                var t = 0.0
                for (d, f) in steps { t += d; DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: f) }
            }
        }
        // Dev: --melon-test-tool-restore <folder> <1|2>: 1 opens Files in a Space on <folder>, goes into its "sub" folder,
        // waits for the tab to be saved and quits; 2 (the next launch) opens the restored Files tab and says which folder
        // it shows ("tool-restore:" lines).
        if let i = CommandLine.arguments.firstIndex(of: "--melon-test-tool-restore"), i + 2 < CommandLine.arguments.count {
            let folder = CommandLine.arguments[i + 1], phase = CommandLine.arguments[i + 2]
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                guard let self else { return }
                struct Sp: Decodable { let id: String }
                let js = { (tab: UUID, code: String) async -> String? in
                    guard let host = self.browser.host(for: tab) else { return nil }
                    return await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
                        MainActor.assumeIsolated { host.evaluateJS(code) { c.resume(returning: $0) } }
                    }
                }
                Task { @MainActor in
                    if phase == "1" {
                        guard let sp = await self.model.client.tryCall("spaces.create", params: ["name": "Restore", "folder": ["path": folder]], as: Sp.self)
                        else { NSLog("[Melon] tool-restore: no Space"); return }
                        await self.model.refresh()
                        self.model.activeSpaceId = sp.id; self.browser.currentSpaceId = sp.id
                        let tab = self.browser.newTab(url: BrowserModel.toolURL("files"), kind: .tool)
                        try? await Task.sleep(for: .seconds(5))
                        let r = await js(tab, "(() => { const e = document.querySelector('[data-path=\"sub\"]'); if (!e) return {ok:false}; e.dispatchEvent(new MouseEvent('dblclick', {bubbles:true})); return {ok:true} })()")
                        try? await Task.sleep(for: .seconds(3))
                        let r2 = await js(tab, "(() => { const e = document.querySelector('[data-path=\"sub/inner.txt\"]'); if (e) e.dispatchEvent(new MouseEvent('click', {bubbles:true})); return {href: location.href} })()")
                        try? await Task.sleep(for: .seconds(2))
                        NSLog("[Melon] tool-restore: 1 dblclick=%@ page=%@ tab=%@", r ?? "nil", r2 ?? "nil", self.browser.info(tab)?.url ?? "nil")
                        self.browser.persistSession()
                        try? await Task.sleep(for: .seconds(1))
                        NSApp.terminate(nil)
                    } else {
                        guard let t = self.browser.tabs.first(where: { $0.kind == .tool && ($0.toolKind ?? "") == "files" }) else { NSLog("[Melon] tool-restore: 2 no Files tab"); return }
                        NSLog("[Melon] tool-restore: 2 saved=%@", t.url)
                        if let sid = t.spaceId { self.model.activeSpaceId = sid; self.browser.currentSpaceId = sid }
                        self.browser.select(t.id)
                        try? await Task.sleep(for: .seconds(6))
                        let r = await js(t.id, "({href: location.href, inner: !!document.querySelector('[data-path=\"sub/inner.txt\"]'), selected: !!document.querySelector('[data-path=\"sub/inner.txt\"][aria-selected=\"true\"]')})")
                        NSLog("[Melon] tool-restore: 2 page=%@", r ?? "nil")
                    }
                }
            }
        }
        // Dev: --melon-test-memory-relief: opens eight pages, visits each, then acts on a memory warning and on critical
        // ("memory-test:" lines say how many stayed loaded); MELON_TEST_POST=1 also checks a POST page's Reload prompt.
        if CommandLine.arguments.contains("--melon-test-memory-relief") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                var ids: [UUID] = []
                for i in 1...8 { ids.append(self.pageTab("<title>Page \(i)</title><h1>Page \(i)</h1>")) }
                for (i, id) in ids.enumerated() { DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 1.2) { self.browser.select(id) } }
                let loaded = { self.browser.unloadableTabs().count }
                DispatchQueue.main.asyncAfter(deadline: .now() + 14) {
                    NSLog("[Melon] memory-test: before %d hidden loaded", loaded())
                    MemoryRelief.shared.relieve(critical: false, reason: "test warning")
                    NSLog("[Melon] memory-test: after warning %d hidden loaded", loaded())
                    MemoryRelief.shared.relieve(critical: true, reason: "test critical")
                    NSLog("[Melon] memory-test: after critical %d hidden loaded, front tab still loaded=%@", loaded(),
                          self.browser.activeTabId.flatMap { self.browser.lifecycleHost($0) } != nil ? "yes" : "no")
                }
                guard let post = ProcessInfo.processInfo.environment["MELON_TEST_POST_URL"], let u = URL(string: post) else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 18) {
                    let tab = self.browser.newTab(url: u)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        self.browser.lifecycleHost(tab)?.evaluateJS("document.forms[0].submit(); ({ok:true})") { _ in }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                            self.browser.lifecycleHost(tab)?.reload()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                                let sheet = self.window?.attachedSheet
                                NSLog("[Melon] memory-test: post reload prompt=%@", sheet.map { _ in "shown" } ?? "none")
                                if let sheet { self.window?.endSheet(sheet, returnCode: .alertFirstButtonReturn) }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-csp <folder>: opens each mini app in a Space on <folder> and says whether it drew, has its
        // page context, and whether a script injected into it ran ("csp-test:" lines; it must not).
        if let folder = Self.argValue("--melon-test-csp") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                guard let self else { return }
                struct Sp: Decodable { let id: String }
                Task { @MainActor in
                    guard let sp = await self.model.client.tryCall("spaces.create", params: ["name": "CSP", "folder": ["path": folder]], as: Sp.self) else { return }
                    await self.model.refresh()
                    self.model.activeSpaceId = sp.id; self.browser.currentSpaceId = sp.id
                    let tools: [(String, [String: String])] = [("terminal", [:]), ("editor", ["path": "a.ts"]), ("files", [:]), ("git", [:]),
                                                               ("agents", [:]), ("notes", [:]), ("tasks", [:]), ("search", ["query": "hello"])]
                    let probe = "(() => { window.__x = 0; const s = document.createElement('script'); s.textContent = 'window.__x = 1'; document.head.appendChild(s); " +
                        "return { text: (document.body.innerText || '').length, nodes: document.querySelectorAll('*').length, ctx: !!window.__melonContext, injected: window.__x, xterm: !!document.querySelector('.xterm-screen'), monaco: !!document.querySelector('.monaco-editor') } })()"
                    for (kind, params) in tools {
                        let tab = self.browser.newTab(url: BrowserModel.toolURL(kind, params: params), kind: .tool)
                        try? await Task.sleep(for: .seconds(6))
                        let r: String? = await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
                            guard let h = self.browser.lifecycleHost(tab) else { return c.resume(returning: nil) }
                            h.evaluateJS(probe) { c.resume(returning: $0) }
                        }
                        NSLog("[Melon] csp-test: %@ %@", kind, r ?? "nil")
                        if let p = ProcessInfo.processInfo.environment["MELON_SHOT_DIR"] { WindowCapture.capture(to: "\(p)/\(kind).png") }
                    }
                }
            }
        }
        // Dev: --melon-test-readme <folder> <outdir>: a Space on <folder> with the editor and a terminal side by side, Git
        // on the change, Files and a page; captures each (workspace.png, git.png, files.png, page.png) for the README.
        if let i = CommandLine.arguments.firstIndex(of: "--melon-test-readme"), i + 2 < CommandLine.arguments.count {
            let folder = CommandLine.arguments[i + 1], out = CommandLine.arguments[i + 2]
            window.setContentSize(NSSize(width: 1560, height: 960)); window.center()
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "atlas", folder: folder, icon: "🍉", accent: "9DD9C4", accent2: "A6CFE8",
                                       background: ProcessInfo.processInfo.environment["MELON_TEST_BG"] ?? "flat dark noise=0.50 see=0.50") { sp in
                    Task { @MainActor in
                        self.model.activeSpaceId = sp.id; self.browser.currentSpaceId = sp.id
                        try? await Task.sleep(for: .seconds(1))
                        // Only this demo's tabs in the Space.
                        for t in self.browser.tabs where t.spaceId == sp.id { self.browser.closeTab(t.id, force: true) }
                        let page = self.browser.newTab(url: URL(string: "https://melon.surf/")!)
                        let files = self.browser.newTab(url: BrowserModel.toolURL("files"), kind: .tool)
                        let git = self.browser.newTab(url: BrowserModel.toolURL("git", params: ["path": "src/limits.ts"]), kind: .tool)
                        let editor = self.browser.newTab(url: BrowserModel.toolURL("editor", params: ["path": "src/upload.ts"]), kind: .tool)
                        let term = self.browser.newTab(url: BrowserModel.toolURL("terminal"), kind: .tool)
                        self.browser.splitTabs(term, with: editor)
                        let shot = { (name: String, id: UUID, wait: Double) async in
                            self.browser.select(id)
                            try? await Task.sleep(for: .seconds(wait))
                            WindowCapture.capture(to: "\(out)/\(name).png")
                            NSLog("[Melon] readme-shot: %@", name)
                        }
                        try? await Task.sleep(for: .seconds(4))
                        await shot("workspace", editor, 8)
                        await shot("git", git, 6)
                        await shot("files", files, 5)
                        await shot("page", page, 10)
                        NSLog("[Melon] readme-shot: done")
                    }
                }
            }
        }
        // Dev: --melon-test-agent-move <folder>: two Spaces on <folder>, a Claude session from CLAUDE_CONFIG_DIR picked up in
        // the first and its tab moved to the second; the log says where the conversation and its badge went
        // ("agent-move:" lines).
        if let folder = Self.argValue("--melon-test-agent-move"), let sid = ProcessInfo.processInfo.environment["MELON_TEST_SESSION"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                guard let self else { return }
                struct Sp: Decodable { let id: String }
                struct Imp: Decodable { let runId: String }
                struct Run: Decodable { let id: String; let spaceId: String? }
                Task { @MainActor in
                    let client = self.model.client
                    guard let a = await client.tryCall("spaces.create", params: ["name": "Move A", "folder": ["path": folder]], as: Sp.self),
                          let b = await client.tryCall("spaces.create", params: ["name": "Move B", "folder": ["path": folder]], as: Sp.self),
                          let imp = await client.tryCall("agents.importSession", params: ["spaceId": a.id, "provider": "claude", "sessionId": sid, "scope": "all"], as: Imp.self)
                    else { NSLog("[Melon] agent-move: setup failed"); return }
                    await self.model.refresh()
                    self.model.activeSpaceId = a.id; self.browser.currentSpaceId = a.id
                    let tab = self.browser.newTab(url: BrowserModel.toolURL("agents", params: ["run": imp.runId]), kind: .tool)
                    try? await Task.sleep(for: .seconds(4))
                    let where_ = { (label: String) async in
                        let inA = (await client.tryCall("agents.list", params: ["spaceId": a.id], as: [Run].self) ?? []).contains { $0.id == imp.runId }
                        let inB = (await client.tryCall("agents.list", params: ["spaceId": b.id], as: [Run].self) ?? []).contains { $0.id == imp.runId }
                        let badge = AgentBadges.shared.runStates[imp.runId]?.spaceId
                        NSLog("[Melon] agent-move: %@ core=%@ badge=%@ tab=%@", label, inA ? "A" : inB ? "B" : "-",
                              badge == a.id ? "A" : badge == b.id ? "B" : "-", self.browser.info(tab)?.spaceId == a.id ? "A" : "B")
                    }
                    await where_("before")
                    self.browser.moveTab(tab, toSpace: b.id)
                    try? await Task.sleep(for: .seconds(4))
                    await where_("after")
                    // The conversation left behind in the old Space (a tab moved before conversations went along): the
                    // app notices the mismatch and moves it to its tab's Space by itself.
                    struct R: Decodable { let outcome: String? }
                    _ = await client.tryCall("agents.move", params: ["commandId": UUID().uuidString, "threadId": imp.runId, "spaceId": a.id], as: R.self)
                    await where_("pushed back")
                    try? await Task.sleep(for: .seconds(5))
                    await where_("healed")
                }
            }
        }
        // Dev: --melon-test-cmdbar opens MELON_TEST_TABS (comma-separated URLs) and visits them in order, so the last one
        // is active and the first is the oldest in tab history, then opens the command bar once per query in
        // MELON_TEST_QUERIES ("|"-separated, an empty one included) for 4 s each. The log gets "cmdbar-test: SHOW <n>
        // <query>" when a query is up, so a script can screenshot it; with MELON_SHOT_PATH Melon also captures it itself.
        if CommandLine.arguments.contains("--melon-test-cmdbar") {
            let env = ProcessInfo.processInfo.environment
            let urls = (env["MELON_TEST_TABS"] ?? "").split(separator: ",").compactMap { URL(string: String($0)) }
            let queries = (env["MELON_TEST_QUERIES"] ?? "|g|gi|github").components(separatedBy: "|")
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let ids = urls.map { self.browser.newTab(url: $0) }
                for (i, id) in ids.enumerated() {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5 + Double(i) * 0.8) { self.browser.select(id) }
                }
                let start = 3.0 + Double(ids.count) * 0.8
                for (n, q) in queries.enumerated() {
                    DispatchQueue.main.asyncAfter(deadline: .now() + start + Double(n) * 4) {
                        self.showCommandBar(.newTab, query: q)
                        NSLog("[Melon] cmdbar-test: SHOW %d %@", n, q)
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + start + Double(n) * 4 + 2.5) {
                        if let p = env["MELON_SHOT_PATH"] { WindowCapture.capture(to: p.replacingOccurrences(of: ".png", with: "-\(n).png")) }
                    }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + start + Double(queries.count) * 4) {
                    self.commandBar.dismiss(); NSLog("[Melon] cmdbar-test: DONE")
                }
            }
        }
        // Dev: --melon-test-close-asleep closes the active tab when the tab that takes its place is asleep (not loaded).
        if CommandLine.arguments.contains("--melon-test-close-asleep") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let a = self.pageTab("<title>Sleeping tab</title><h1 style='font:80px sans-serif'>AAA sleeping tab</h1>")
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    let b = self.pageTab("<title>Closing tab</title><h1 style='font:80px sans-serif'>BBB closing tab</h1>")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                        self.browser.hibernate(a)
                        NSLog("[Melon] close-asleep: a asleep=%@ active is b=%@", self.browser.isAsleep(a) ? "yes" : "no", self.browser.activeTabId == b ? "yes" : "no")
                        self.browser.requestCloseTab(b)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                            NSLog("[Melon] close-asleep: active is a=%@ a loaded=%@", self.browser.activeTabId == a ? "yes" : "no", self.browser.isAsleep(a) ? "no" : "yes")
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-sidebar-arrow scrolls the sidebar's tab list to the bottom (the current tab is near the top),
        // then after 4 s selects the second-to-last tab and scrolls the list back to the top, so screenshots show the
        // up arrow and then the down arrow. Logs "sidebar-arrow: <step>".
        if CommandLine.arguments.contains("--melon-test-sidebar-arrow") {
            func list() -> NSScrollView? {
                func walk(_ v: NSView) -> [NSScrollView] { (v as? NSScrollView).map { [$0] } ?? [] + v.subviews.flatMap(walk) }
                guard let root = window.contentView else { return nil }
                return walk(root).filter { $0.frame.width < 400 && ($0.documentView?.frame.height ?? 0) > $0.contentView.bounds.height + 40 }
                    .max { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }
            }
            func scroll(toBottom: Bool) {
                guard let sv = list(), let doc = sv.documentView else { NSLog("[Melon] sidebar-arrow: no list"); return }
                let flipped = doc.isFlipped
                let maxY = doc.frame.height - sv.contentView.bounds.height
                let y = toBottom == flipped ? maxY : 0
                sv.contentView.scroll(to: NSPoint(x: 0, y: y)); sv.reflectScrolledClipView(sv.contentView)
                NSLog("[Melon] sidebar-arrow: scrolled \(toBottom ? "bottom" : "top")")
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { scroll(toBottom: true) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
                guard let self else { return }
                let open = self.browser.tabs.filter { !$0.pinned && $0.spaceId == self.browser.currentSpaceId }
                if open.count > 2 { self.browser.select(open[open.count - 2].id) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { scroll(toBottom: false) }
            }
        }
        // Dev: --melon-test-close-mru opens A, B, C, visits C then B then A, closes A and logs which tab took over (B, the
        // previous one, not C, the last in the list).
        if CommandLine.arguments.contains("--melon-test-close-mru") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let a = self.pageTab("<title>AAA</title><h1>AAA</h1>")
                let b = self.pageTab("<title>BBB</title><h1>BBB</h1>")
                let c = self.pageTab("<title>CCC</title><h1>CCC</h1>")
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    self.browser.select(c); self.browser.select(b); self.browser.select(a)
                    self.browser.requestCloseTab(a)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                        let name = self.browser.activeTabId == b ? "B" : self.browser.activeTabId == c ? "C" : "other"
                        NSLog("%@", "[Melon] close-mru: took over=\(name) (expect B)")
                    }
                }
            }
        }
        // Dev: --melon-test-peek-keep opens a page in Little Melon, types into it, scrolls it and marks it, presses Open as
        // Tab, then logs whether the tab in front is the same live page (marker, typed text and scroll kept, no reload).
        if CommandLine.arguments.contains("--melon-test-peek-keep") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let html = "<title>Peek page</title><input id=i><div style='height:5000px;background:linear-gradient(#e33,#33e)'>tall</div>"
                self.openLittleArc(URL(string: "data:text/html;charset=utf-8," + html.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!)
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                    let peekId = self.littleArc.presentedHost?.info.id
                    self.littleArc.presentedHost?.evaluateJS("window.__lm='kept';document.getElementById('i').value='typed';scrollTo(0,1500);({ok:scrollY})") { r in
                        NSLog("%@", "[Melon] peek-keep: marked \(r ?? "nil")")
                        let before = self.browser.tabs.count
                        self.littleArc.promoteTapped()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            guard let id = self.browser.activeTabId, let host = self.browser.host(for: id) else { NSLog("[Melon] peek-keep: no active tab"); return }
                            host.evaluateJS("({m:window.__lm||null,v:document.getElementById('i')&&document.getElementById('i').value,y:scrollY})") { r in
                                NSLog("%@", "[Melon] peek-keep: tabs \(before)->\(self.browser.tabs.count) sameId=\(id == peekId) title=\(self.browser.info(id)?.title ?? "") page=\(r ?? "nil")")
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-line-select opens the New Space editor, types into its name field, then sends ⌘→ and ⇧⌘← through
        // NSApp.sendEvent (the real keyboard path), then logs the selection ({0, 11} = ⇧⌘← selected back to the line start).
        if CommandLine.arguments.contains("--melon-test-line-select") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.promptNewSpace()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    func key(_ code: UInt16, _ chars: String, _ mods: NSEvent.ModifierFlags) {
                        guard let w = NSApp.keyWindow else { return }
                        for type in [NSEvent.EventType.keyDown, .keyUp] {
                            if let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: mods.union([.function, .numericPad]),
                                                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
                                                        context: nil, characters: chars, charactersIgnoringModifiers: chars,
                                                        isARepeat: false, keyCode: code) { NSApp.sendEvent(e) }
                        }
                    }
                    func field(_ v: NSView?) -> NSTextField? {
                        guard let v else { return nil }
                        if let f = v as? NSTextField, f.isEditable { return f }
                        for s in v.subviews { if let f = field(s) { return f } }
                        return nil
                    }
                    if let f = field(NSApp.keyWindow?.contentView) { NSApp.keyWindow?.makeFirstResponder(f) }
                    let fr = NSApp.keyWindow?.firstResponder
                    (fr as? NSTextView)?.insertText("hello world", replacementRange: NSRange(location: NSNotFound, length: 0))
                    key(124, String(UnicodeScalar(NSRightArrowFunctionKey)!), [.command])
                    key(123, String(UnicodeScalar(NSLeftArrowFunctionKey)!), [.command, .shift])
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        let tv = NSApp.keyWindow?.firstResponder as? NSTextView
                        NSLog("%@", "[Melon] line-select: key=\(NSApp.keyWindow.map { String(describing: type(of: $0)) } ?? "none") fr=\(fr.map { String(describing: type(of: $0)) } ?? "nil") selected=\(tv.map { NSStringFromRange($0.selectedRange()) } ?? "-") text=\(tv?.string ?? "-")")
                    }
                }
            }
        }
        if CommandLine.arguments.contains("--melon-test-close") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in self?.runCloseTest() }
        }
        // Dev: --melon-test-batch2 checks links from other apps, downloads, notifications, content blocking, the extension
        // side panel, automatic Picture in Picture and translation against the local pages in MELON_TEST_PORT's server.
        if CommandLine.arguments.contains("--melon-test-batch2") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in self?.runBatch2Test() }
        }
        // Dev: --melon-test-spaces with MELON_TEST_PHASE=seed makes three Spaces with pages from MELON_TEST_PORT's server;
        // relaunched without it, it switches Spaces and tabs quickly from the first moment, then makes a new Space and
        // opens a page in it. Results go to the log as "spaces-test:" lines.
        if CommandLine.arguments.contains("--melon-test-spaces") { runSpacesTest() }
        // Dev: --melon-test-split-dnd drives splits into/out of the Pinned section and folders through the sidebar's drop
        // code, plus the split view menu's actions (see SplitSidebarTest.swift).
        if CommandLine.arguments.contains("--melon-test-split-dnd") { runSplitDnDTest() }
        // Dev: --melon-test-multi-select selects several tabs (⌘/⇧-click) and moves them together (MultiSelectTest.swift).
        if CommandLine.arguments.contains("--melon-test-multi-select") { runMultiSelectTest() }
        // Dev: --melon-test-sidebar-states <dir> captures each sidebar state (docked, Spaces column, hidden, floating), in
        // a window and with the full-screen chrome, then a split with the sidebar hidden.
        if let dir = Self.argValue("--melon-test-sidebar-states") { runSidebarStatesTest(dir) }
        // Dev: --melon-test-vsplit stacks two tabs (A over B) to inspect the vertical gap + top spacing.
        if CommandLine.arguments.contains("--melon-test-vsplit") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
                guard let self else { return }
                let a = self.browser.newTab(url: URL(string: "https://example.com/"))
                let b = self.browser.newTab(url: URL(string: "https://example.net/"), activate: false)
                self.browser.splitWithTab(b, onEdgeOf: a, edge: .bottom)
                NSLog("[Melon] vsplit-test: built")
            }
        }
        // Dev: --melon-test-splits builds one split of each kind (two columns, two rows, a column beside a stack, a 2×2
        // grid) from the local lab pages, so the sidebar's split tabs can be screenshot in every Split tabs style.
        if CommandLine.arguments.contains("--melon-test-splits") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.5) { [weak self] in
                guard let self else { return }
                let site = { (s: String) in URL(string: "http://\(s).localhost:18790/lab/\(s).html")! }
                @MainActor func pair(_ a: String, _ b: String, _ edge: PaneEdge) -> (UUID, UUID) {
                    let x = self.browser.newTab(url: site(a))
                    let y = self.browser.newTab(url: site(b), activate: false)
                    self.browser.splitWithTab(y, onEdgeOf: x, edge: edge)
                    return (x, y)
                }
                _ = pair("docs", "code", .right)
                _ = pair("mail", "dash", .bottom)
                let (e, f) = pair("notes", "shop", .right)
                self.browser.splitWithTab(self.browser.newTab(url: site("code"), activate: false), onEdgeOf: f, edge: .bottom)
                let (g, h) = pair("dash", "mail", .right)
                self.browser.splitWithTab(self.browser.newTab(url: site("docs"), activate: false), onEdgeOf: g, edge: .bottom)
                self.browser.splitWithTab(self.browser.newTab(url: site("notes"), activate: false), onEdgeOf: h, edge: .bottom)
                self.browser.select(e)
                NSLog("[Melon] splits-test: built")
            }
        }
        // Dev: --melon-test-littlearc opens a Little Arc peek window (to screenshot it).
        if let peek = Self.argValue("--melon-test-littlearc") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.5) { [weak self] in
                if let u = URL(string: peek) { self?.openLittleArc(u) }
            }
        }
        // Dev: --melon-demo sets a colored space + pinned favorites + a couple tabs, to screenshot the
        // full Arc look (seamless colored frame, large pinned-icon grid, text contrast).
        if CommandLine.arguments.contains("--melon-demo") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { [weak self] in
                guard let self else { return }
                let hex = "#4F9D52"
                // Persist the color on the active (or first) Space so the $spaces sink applies it for real.
                if let sid = self.model.activeSpaceId ?? self.model.spaces.first?.id {
                    self.model.setSpaceAccent(sid, hex)
                }
                self.browser.accentHex = hex
                self.applyFrameColor(hex)
                let favs = ["https://mail.google.com", "https://github.com", "https://x.com", "https://www.youtube.com"]
                for u in favs { if let url = URL(string: u) { let id = self.browser.newTab(url: url, activate: false); self.browser.setPinned(id, true) } }
                self.browser.newTab(url: URL(string: "https://news.ycombinator.com"))
                self.browser.newTab(url: URL(string: "https://en.wikipedia.org"))
            }
        }
        // Dev: MELON_PROMO_TABS="*https://pinned\nhttps://tab\n…" opens those pages (a leading * pins one), for screenshots.
        if let spec = ProcessInfo.processInfo.environment["MELON_PROMO_TABS"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { [weak self] in
                guard let self else { return }
                let urls = spec.split(separator: "\n").map(String.init)
                for (i, raw) in urls.enumerated() {
                    let pinned = raw.hasPrefix("*")
                    guard let url = URL(string: pinned ? String(raw.dropFirst()) : raw) else { continue }
                    let id = self.browser.newTab(url: url, activate: i == urls.count - 1)
                    if pinned { self.browser.setPinned(id, true) }
                }
            }
        }
        // Dev: MELON_PROMO_TOOLS="editor?path=a.ts;terminal?command=git status;git" opens those tools of the active Space side
        // by side in one split (the first one in front), for screenshots.
        if let spec = ProcessInfo.processInfo.environment["MELON_PROMO_TOOLS"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
                guard let self else { return }
                let parts = spec.split(separator: ";").map(String.init)
                var first = true
                for part in parts {
                    let halves = part.split(separator: "?", maxSplits: 1).map(String.init)
                    var params: [String: String] = [:]
                    if halves.count > 1 { for kv in halves[1].split(separator: "&") { let p = kv.split(separator: "=", maxSplits: 1).map(String.init); if p.count == 2 { params[p[0]] = p[1].removingPercentEncoding ?? p[1] } } }
                    if first { _ = self.browser.newToolTab(halves[0], params: params); first = false }
                    else { self.browser.splitWithTab(self.browser.newToolTab(halves[0], params: params, activate: false)) }
                }
            }
        }
        // Dev: MELON_PROMO_AGENT=<Claude session id> (with CLAUDE_CONFIG_DIR) imports that session into the active Space and
        // opens it in the Agents tool, for screenshots.
        if let sid = ProcessInfo.processInfo.environment["MELON_PROMO_AGENT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 9) { [weak self] in
                guard let self else { return }
                Task { @MainActor in
                    struct Imp: Decodable { let runId: String }
                    guard let spaceId = self.model.activeSpaceId ?? self.model.spaces.first?.id,
                          let imp = await self.model.client.tryCall("agents.importSession", params: ["spaceId": spaceId, "provider": "claude", "sessionId": sid, "scope": "all"], as: Imp.self)
                    else { NSLog("[Melon] promo-agent: import failed"); return }
                    await self.model.refresh()
                    _ = self.browser.newTab(url: BrowserModel.toolURL("agents", params: ["run": imp.runId]), kind: .tool)
                }
            }
        }
        // Dev: --melon-lab <hex> fills the window with realistic local content, for the design-review screenshots.
        if let hex = Self.argValue("--melon-lab") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { [weak self] in
                guard let self else { return }
                if hex != "seed" {
                    if let sid = self.model.activeSpaceId ?? self.model.spaces.first?.id { self.model.setSpaceAccent(sid, "#" + hex) }
                    self.browser.accentHex = "#" + hex
                    self.applyFrameColor("#" + hex)
                }
                let site = { (s: String) in URL(string: "http://\(s).localhost:18790/lab/\(s).html")! }
                for s in ["mail", "dash", "code"] { let id = self.browser.newTab(url: site(s), activate: false); self.browser.setPinned(id, true) }
                for s in ["notes", "shop"] { self.browser.newTab(url: site(s), activate: false) }
                self.browser.newTab(url: site("docs"))
            }
        }
        // Dev: --melon-split opens a second tab and splits, to screenshot split view. An optional shape
        // arg drives the flexible layouts (§9): "3" = three panes, "v" = stacked (top/bottom), "3v" =
        // three stacked. Lets the agent screenshot per-pane headers, N-pane + axis, and the sidebar group.
        if CommandLine.arguments.contains("--melon-split") {
            let shape = (Self.argValue("--melon-split") ?? "").lowercased()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self else { return }
                self.browser.newTab(url: URL(string: "https://example.com"))
                self.browser.toggleSplit()
                if shape.contains("3") { self.browser.addPane() }   // a third pane (blank)
                if shape.contains("v") { self.browser.setSplitAxis(.vertical) }
            }
        }
        // Dev: --melon-test-tools agents,git,files opens those workspace tools side by side in one split, so the
        // design audit can see each tool at a real narrow pane width (the window itself can't go below 960pt).
        if let spec = Self.argValue("--melon-test-tools") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                guard let self else { return }
                let kinds = spec.split(separator: ",").map { String($0) }.filter { !$0.isEmpty }
                guard let first = kinds.first else { return }
                _ = self.browser.newToolTab(first, params: [:])
                for k in kinds.dropFirst() { self.browser.splitWithTab(self.browser.newToolTab(k, params: [:], activate: false)) }
            }
        }
        // Dev: --melon-test-tabcycle stress-tests the Browser-backed tab lifecycle from cold start —
        // open several tabs (a normal page, a chrome:// page that is Browser-hosted, and more), then
        // close them all, then open one more. Verifies insert (AppendWebContents) + close
        // (DestroyTabFeatures → DetachAndDelete) never crash. Each step NSLogs so the log proves survival.
        // Dev: --melon-test-lifecycle opens every tab in the Space, goes back to the first, discards the rest the way
        // Memory Saver would, then reopens one: the log shows the pages unloading and reloading in place.
        if CommandLine.arguments.contains("--melon-test-lifecycle") { browser.runLifecycleTest() }
        // Dev: --melon-test-switch opens three pages, then switches between them every 2s (to film tab switching).
        if CommandLine.arguments.contains("--melon-test-switch") {
            let urls = ["https://en.wikipedia.org/wiki/Watermelon", "https://news.ycombinator.com", "https://example.com"]
            var ids: [UUID] = []
            for (i, u) in urls.enumerated() {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2 + Double(i)) { [weak self] in
                    if let id = self?.browser.newTab(url: URL(string: u)) { ids.append(id) }
                }
            }
            for k in 0..<8 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 12 + Double(k) * 2) { [weak self] in
                    guard !ids.isEmpty else { return }
                    NSLog("[Melon] switch-test: select %d", k % ids.count)
                    self?.browser.select(ids[k % ids.count])
                }
            }
        }
        // Dev: --melon-test-perm <page> checks that a permission request waits while its tab is off screen. The page
        // asks (after ?delay= seconds) for notifications + location. A: opened, then hidden behind a terminal tab when it
        // asks; shown again later. B: asks while the window is minimized. Screenshots go to MELON_TEST_OUT (a directory).
        if let page = Self.argValue("--melon-test-perm") {
            let out = ProcessInfo.processInfo.environment["MELON_TEST_OUT"] ?? "/tmp"
            func at(_ t: Double, _ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: body) }
            func log(_ what: String) {
                NSLog("%@", "[Melon] perm-test: \(what) active=\(self.browser.activeTabId?.uuidString.prefix(8) ?? "-") \(PermissionStore.shared.debugSummary) panel=\(self.browser.activeTabId.map { InWindowPanel.isShowing($0) } ?? false)")
            }
            func shot(_ name: String) { WindowCapture.capture(to: "\(out)/\(name).png"); log("shot \(name)") }
            var a: UUID?, b: UUID?
            at(3) { a = self.browser.newTab(url: URL(string: "\(page)?delay=9&n=a")); log("opened A \(a!.uuidString.prefix(8))") }
            at(6) { _ = self.browser.newToolTab("terminal"); log("switched to a terminal tab") }
            at(16) { shot("p1-hidden-tab-asked") }
            at(18) { if let a { self.browser.select(a) }; log("back to A") }
            at(21) { shot("p2-tab-shown") }
            at(23) { PermissionStore.shared.respond(allow: false); log("blocked #1") }
            at(25) { shot("p3-next-request") }
            at(27) { PermissionStore.shared.respond(allow: false); log("blocked #2") }
            at(29) { b = self.browser.newTab(url: URL(string: "\(page.replacingOccurrences(of: "localhost", with: "127.0.0.1"))?delay=6&n=b")); log("opened B \(b!.uuidString.prefix(8))") }
            at(30) { self.window?.miniaturize(nil); log("minimized") }
            at(42) { log("while minimized (B asked)") }
            at(43) { self.window?.deminiaturize(nil); log("restored") }
            at(47) { shot("p4-restored") }
            at(49) { log("done") }
        }
        // Dev: --melon-test-favicons <url,url,…> opens each site in a new tab, closes them, then opens them again (a site
        // seen before), with window shots right after each open into MELON_TEST_OUT. Pair with MELON_DEBUG_FAVICONS=1.
        // Dev: --melon-test-perm-list <page> allows the page's requests from the banner and logs what the tool menu's
        // per-site rows read (they must follow each decision while the menu stays open).
        if let page = Self.argValue("--melon-test-perm-list") {
            let out = ProcessInfo.processInfo.environment["MELON_TEST_OUT"] ?? "/tmp"
            func at(_ t: Double, _ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: body) }
            var tab: UUID?
            func states() -> String {
                guard let id = tab, let v = self.browser.host(for: id)?.view, let u = self.browser.info(id)?.url else { return "-" }
                return (EngineBridge.shared.engine?.permissionStates?(forView: v, url: u) ?? [:]).sorted { $0.key < $1.key }
                    .map { "\($0.key)=\($0.value)" }.joined(separator: " ")
            }
            func log(_ what: String) { NSLog("%@", "[Melon] perm-test: \(what) \(PermissionStore.shared.debugSummary) states: \(states())") }
            at(3) { tab = self.browser.newTab(url: URL(string: "\(page)?delay=2&n=list")); log("opened") }
            at(9) { log("shot l1-asked"); WindowCapture.capture(to: "\(out)/l1.png") }
            at(10) { PermissionStore.shared.respond(allow: true); log("allowed #1") }
            at(12) { log("shot l2-after-first-allow") }
            at(13) { PermissionStore.shared.respond(allow: true); log("allowed #2") }
            at(15) { log("shot l3-after-second-allow") }
            at(16) {
                if let id = tab, let v = self.browser.host(for: id)?.view, let u = self.browser.info(id)?.url {
                    EngineBridge.shared.engine?.setPermission?(forView: v, url: u, type: "location", state: "block")
                }
                log("set location=block from the list")
            }
            at(18) { log("done") }
        }
        // Dev: --melon-test-perm-once <page> allows the page's location request "once" from the banner, then closes the
        // tab and opens it again; logs the page's own permission state each time. Screenshots go to MELON_TEST_OUT.
        // With ?cameras it only lets the site see cameras (no camera is opened) and logs the list the page gets.
        if let page = Self.argValue("--melon-test-perm-once") {
            let out = ProcessInfo.processInfo.environment["MELON_TEST_OUT"] ?? "/tmp"
            func at(_ t: Double, _ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: body) }
            var tab: UUID?
            func log(_ what: String) {
                self.browser.evalActive("({ text: document.getElementById('o').textContent })") { r in
                    NSLog("%@", "[Melon] perm-once: \(what) \(PermissionStore.shared.debugSummary) once=\(PermissionStore.shared.pending?.canAllowOnce ?? false) page=\(r ?? "-")")
                }
            }
            at(3) { tab = self.browser.newTab(url: URL(string: page)) }
            if page.contains("cameras") {
                at(6) {
                    if let id = tab, let v = self.browser.host(for: id)?.view, let u = self.browser.info(id)?.url {
                        EngineBridge.shared.engine?.setPermission?(forView: v, url: u, type: "camera", state: "allow")
                    }
                }
                at(11) { log("cameras") }
            } else {
                at(9) {
                    log("asked")
                    // The system's capture of the window, so the banner's popover (a child window) is in the picture.
                    if let n = self.window?.windowNumber {
                        _ = try? Process.run(URL(fileURLWithPath: "/usr/sbin/screencapture"), arguments: ["-x", "-o", "-l", "\(n)", "\(out)/once-asked.png"])
                    }
                }
                at(11) { PermissionStore.shared.respond(allow: true, once: true) }
                at(13) { log("allowed once") }
                at(15) { if let tab { self.browser.closeTab(tab) } }
                at(24) { tab = self.browser.newTab(url: URL(string: page)) }
                at(30) { log("reopened") }
            }
        }
        if let list = Self.argValue("--melon-test-favicons") {
            let out = ProcessInfo.processInfo.environment["MELON_TEST_OUT"] ?? "/tmp"
            let urls = list.split(separator: ",").compactMap { URL(string: String($0)) }
            var opened: [UUID] = []
            var t = 3.0
            for pass in 1...2 {
                for (i, u) in urls.enumerated() {
                    DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak self] in
                        guard let self else { return }
                        NSLog("%@", "[Melon] favicon-test: pass \(pass) open \(u.absoluteString)")
                        opened.append(self.browser.newTab(url: u))
                        for d in [0.3, 0.8, 1.6] {
                            DispatchQueue.main.asyncAfter(deadline: .now() + d) {
                                WindowCapture.capture(to: "\(out)/fav-p\(pass)-\(i)-\(Int(d * 1000))ms.png")
                            }
                        }
                    }
                    t += 6
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak self] in
                    NSLog("[Melon] favicon-test: pass %d done, closing", pass)
                    for id in opened { self?.browser.closeTab(id) }
                    opened.removeAll()
                }
                t += 3
            }
        }
        if CommandLine.arguments.contains("--melon-test-tabcycle") {
            var opened: [UUID] = []
            func at(_ t: Double, _ body: @escaping () -> Void) {
                DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: body)
            }
            at(1.5) { NSLog("[Melon] tabcycle: open example.com");   opened.append(self.browser.newTab(url: URL(string: "https://example.com"))) }
            at(3.5) { NSLog("[Melon] tabcycle: open chrome://settings"); opened.append(self.browser.newTab(url: URL(string: "chrome://settings"))) }
            at(5.5) { NSLog("[Melon] tabcycle: open github.com");      opened.append(self.browser.newTab(url: URL(string: "https://github.com"))) }
            at(7.5) { NSLog("[Melon] tabcycle: open wikipedia.org");   opened.append(self.browser.newTab(url: URL(string: "https://en.wikipedia.org"))) }
            at(10.0) { NSLog("%@", "[Melon] tabcycle: CLOSE #1 (\(opened.count) open)"); if let id = opened.popLast() { self.browser.closeTab(id) } }
            at(11.5) { NSLog("%@", "[Melon] tabcycle: CLOSE #2 (\(opened.count) open)"); if let id = opened.popLast() { self.browser.closeTab(id) } }
            at(13.0) { NSLog("%@", "[Melon] tabcycle: CLOSE #3 (\(opened.count) open)"); if let id = opened.popLast() { self.browser.closeTab(id) } }
            at(14.5) { NSLog("%@", "[Melon] tabcycle: CLOSE #4 (\(opened.count) open)"); if let id = opened.popLast() { self.browser.closeTab(id) } }
            at(16.0) { NSLog("[Melon] tabcycle: re-open after closes"); _ = self.browser.newTab(url: URL(string: "https://example.org")) }
            at(18.0) { NSLog("[Melon] tabcycle: COMPLETE — survived open+close cycle") }
        }
        // Dev: --melon-test-private proves a private window's data doesn't outlive it and doesn't reach this window: it sets
        // a cookie in a private window, closes every private window, then reads the cookie back from a new one.
        if let page = Self.argValue("--melon-test-private"), let url = URL(string: page) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in self?.runPrivateWindowTest(url) }
        }
        // Dev: --melon-selftest exercises the LOGIC behind the gesture-driven features (drag-to-split,
        // move-to-end, pin-persists, View-Source/Print/Open-in-new-tab context actions) through the same
        // model/engine paths the gestures call, and writes PASS/FAIL to /tmp/melon-selftest.txt. The
        // gestures themselves (SwiftUI drag, native NSMenu) can't be driven by synthetic events, so this
        // verifies everything except the OS gesture-recognition layer.
        if CommandLine.arguments.contains("--melon-selftest") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.0) { [weak self] in self?.runSelfTest() }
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

    private func runPrivateWindowTest(_ url: URL) {
        func eval(_ b: BrowserModel, _ js: String, _ done: @escaping (String) -> Void) { b.evalActive(js) { done($0 ?? "<nil>") } }
        newPrivateWindowCommand(nil)
        guard let first = Self.frontmost, first.isPrivate else { NSLog("[Melon] private-test: FAIL no private window"); return }
        first.commandBar.dismiss()
        first.browser.go(url.absoluteString)
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
            eval(first.browser, "document.cookie='melonPrivate=1;path=/';({cookie:document.cookie})") { set in
                NSLog("%@", "[Melon] private-test: set in private window → \(set); incognito=\(first.browser.activeTab?.incognito == true)")
                // Close it first: a page in a window that isn't frontmost may not answer script calls.
                first.window?.performClose(nil)
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
                    if let id = self.browser.activeTabId { self.browser.load(id, url) } else { self.browser.newTab(url: url) }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                        eval(self.browser, "({cookie:document.cookie})") { normal in
                            NSLog("%@", "[Melon] private-test: seen from normal window → \(normal)")
                            self.newPrivateWindowCommand(nil)
                            guard let second = Self.frontmost, second.isPrivate else { return }
                            second.commandBar.dismiss()
                            second.browser.go(url.absoluteString)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                                eval(second.browser, "({cookie:document.cookie})") { after in
                                    NSLog("%@", "[Melon] private-test: new private window after closing the last → \(after)")
                                    let leaked = self.history.recent(100).filter { $0.url.contains("cookie.localhost") }.count
                                    NSLog("%@", "[Melon] private-test: DONE windows=\(Self.all.count) private-history-entries=\(leaked == 1 ? "only the normal visit" : String(leaked))")
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// Read a `--flag value` pair from the launch arguments (dev helper).
    /// The saved window frame made to fit today's screens: on the screen it overlaps most (else the first), no larger
    /// than that screen's visible area and moved inside it. nil when there's no saved size worth keeping: one at the
    /// window's minimum size is what the old launch bug saved, not a size anyone chose.
    nonisolated static func fittedFrame(_ saved: NSRect, minSize: NSSize, screens: [NSRect]) -> NSRect? {
        guard saved.width > minSize.width + 24 || saved.height > minSize.height + 24, let first = screens.first else { return nil }
        let screen = screens.max { a, b in
            let ia = a.intersection(saved), ib = b.intersection(saved)
            return (ia.isNull ? 0 : ia.width * ia.height) < (ib.isNull ? 0 : ib.width * ib.height)
        } ?? first
        var f = saved
        f.size.width = min(max(f.width, minSize.width), screen.width)
        f.size.height = min(max(f.height, minSize.height), screen.height)
        f.origin.x = min(max(f.minX, screen.minX), screen.maxX - f.width)
        f.origin.y = min(max(f.minY, screen.minY), screen.maxY - f.height)
        return f
    }

    static func argValue(_ flag: String) -> String? {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    private func buildUI() {
        let split = NSSplitViewController()
        split.splitView = SeamlessSplitView()   // invisible dividers — the sidebar/content/rail read as one frame
        self.splitVC = split

        // Wrap the sidebar in a DragHostingView so its TOP strip (the traffic-light / title-bar zone)
        // drags the window and double-click-ZOOMS — the natural place a user double-clicks to maximize.
        let sidebar = NSViewController()
        sidebar.view = SidebarSlideView(DragHostingView(rootView: makeSidebarRoot()))
        // Plain item (not `sidebarWithViewController`): the SwiftUI view paints its own opaque
        // Arc-dark background — no system vibrancy (which also wouldn't snapshot for dev capture).
        let sidebarItem = NSSplitViewItem(viewController: sidebar)
        sidebarItem.minimumThickness = sidebarMinWidth
        sidebarItem.maximumThickness = Self.sidebarMaxWidth
        sidebarItem.canCollapse = true
        // High holding priority: the sidebar keeps its width; the content pane absorbs resizes.
        sidebarItem.holdingPriority = NSLayoutConstraint.Priority(260)
        self.sidebarItem = sidebarItem
        split.addSplitViewItem(sidebarItem)

        let container = ContentContainerView(
            browser: browser,
            openCommandBar: { [weak self] mode, id in self?.showCommandBar(mode, target: id) },
            openEditURL: { [weak self] in self?.showCommandBar(.editURL) },
            toggleSidebar: { [weak self] in self?.toggleSidebar() },
            toggleSplit: { [weak self] in self?.browser.toggleSplit() }
        )
        self.container = container
        browser.hostView = container.tabHost
        container.tabHost.tabMenu = { [weak self] id in self?.paneHeaderMenu(id) ?? AnyView(EmptyView()) }
        let contentVC = NSViewController()
        contentVC.view = container
        let contentItem = NSSplitViewItem(viewController: contentVC)
        contentItem.minimumThickness = 520
        split.addSplitViewItem(contentItem)

        // (The right rail was removed — it wasn't useful.)

        // Host the split OVER a single chrome-background view (the glass blur, when glass mode is on). The
        // split is transparent in glass mode, so the background shows through every region + divider gap.
        let bg = ChromeBackgroundView(frame: .zero)
        self.chromeBackground = bg
        let root = NSViewController()
        let rootView = NSView()
        root.view = rootView
        bg.frame = rootView.bounds; bg.autoresizingMask = [.width, .height]
        rootView.addSubview(bg)
        split.view.frame = rootView.bounds; split.view.autoresizingMask = [.width, .height]
        root.addChild(split)
        rootView.addSubview(split.view)
        // Setting contentViewController RESIZES the window to fit the (empty) root view, and the frame autosave writes
        // that shrunken frame over the saved one at once, so reading the saved frame back afterwards gave a window at
        // its minimum size on every launch. Keep the frame the init restored and put it back afterwards instead.
        let isolated = ProcessInfo.processInfo.environment["MELON_APP_SUPPORT"] != nil
        let restored = role == .primary && !isolated ? window?.frame : nil
        window?.contentViewController = root
        if role == .primary, let window {
            let minimum = window.minSize
            if let restored, let fitted = Self.fittedFrame(restored, minSize: minimum,
                                                           screens: NSScreen.screens.map(\.visibleFrame)) {
                window.setFrame(fitted, display: false)
            } else {
                // First launch, an isolated run, or a saved frame at the minimum size (written by the bug above).
                window.setContentSize(NSSize(width: 1380, height: 900)); window.center()
            }
            // Dev: MELON_WINDOW_FRAME="x,y,w,h" (top-left origin, points) places an isolated run's window, for screenshots.
            if isolated, let f = ProcessInfo.processInfo.environment["MELON_WINDOW_FRAME"]?.split(separator: ",").compactMap({ Double($0) }),
               f.count == 4, let screen = NSScreen.main {
                window.setFrame(NSRect(x: f[0], y: screen.frame.height - f[1] - f[3], width: f[2], height: f[3]), display: false)
            }
        }
        NotificationCenter.default.addObserver(self, selector: #selector(appearanceChanged),
                                               name: .melonAppearanceChanged, object: nil)
        // Reduce Transparency / Increase Contrast / Reduce Motion toggled in System Settings → re-apply live.
        a11yObserver = A11y.observeDisplayOptions { [weak self] in
            A11yState.shared.refresh()
            self?.applyAppearance()
        }

        // Paint the LAST session's Space color immediately (before the window shows + before the Core
        // sends spaces) so the window opens already in the right tone — no slate flash / load delay.
        let cached = isPrivate ? Theme.privateAccent : AppDefaults.store.string(forKey: "melon.lastAccentHex")
        lastAccentHex = .some(cached)
        applyAppearance()            // sets mode (noise/glass) + opacity + the cached frame color
        browser.accentHex = cached   // seed the per-pane header tint too, so the WHOLE chrome opens in the
                                     // right tone instead of the headers snapping to color a beat later.
    }

    /// Called after the window is shown (frame restored), so the sidebar width isn't clobbered by
    /// the autosaved frame restore.
    func applyWindowLayout() {
        // The width the sidebar was left at (Arc's 240 the first time), within what it allows.
        let saved = AppDefaults.store.double(forKey: Self.sidebarWidthKey)
        // The minimum depends on where the Space switcher is, so read the settings before asking for it.
        _ = Prefs.shared
        sidebarItem.minimumThickness = sidebarMinWidth
        let width = min(max(saved > 0 ? saved : 240, sidebarItem.minimumThickness), sidebarItem.maximumThickness)
        splitVC.splitView.setPosition(width, ofDividerAt: 0)
        placeTrafficLights()
        rememberSidebarWidth()
        followSidebarDrag()
        // Then as it was left: shown, only the Spaces column, or hidden.
        if !isPrivate, let state = AppDefaults.store.string(forKey: Self.sidebarStateKey).flatMap(SidebarState.init), state != .shown {
            setSidebarState(state, persist: false, animated: false)
        }
    }

    private var sidebarDragObserver: NSObjectProtocol?
    /// Dragging the divider can shut the sidebar (or pull a shut one open) without going through `setSidebarState`,
    /// which is what moves the Show Sidebar button in and the pane headers clear of the traffic lights.
    private func followSidebarDrag() {
        guard sidebarDragObserver == nil else { return }
        sidebarDragObserver = NotificationCenter.default.addObserver(
            forName: NSSplitView.didResizeSubviewsNotification, object: splitVC.splitView, queue: .main
        ) { [weak self] note in
            // Only a divider under the pointer says which one it is.
            guard note.userInfo?["NSSplitViewDividerIndex"] != nil else { return }
            // Once the drag is over: the default run loop mode doesn't run during it.
            RunLoop.main.perform(inModes: [.default]) { MainActor.assumeIsolated { self?.sidebarDragEnded() } }
        }
    }

    private func sidebarDragEnded() {
        guard !htmlFullscreenActive, sidebarAnimation == nil else { return }
        if sidebarState == .shown, sidebarItem.isCollapsed {
            // It comes back as wide as it was before the drag.
            let saved = AppDefaults.store.double(forKey: Self.sidebarWidthKey)
            if saved > 0 { floatWidth = min(max(saved, sidebarMinWidth), Self.sidebarMaxWidth) }
            setSidebarState(.hidden, animated: false)
        } else if sidebarState == .hidden, !sidebarItem.isCollapsed {
            setSidebarState(.shown, animated: false)
        }
    }

    static let sidebarWidthKey = "melon.sidebarWidth"
    private var sidebarWidthObserver: NSObjectProtocol?
    private var sidebarWidthSave: DispatchWorkItem?
    /// Keep the sidebar's width for the next launch (and new windows) whenever it's resized by hand. Not while it's
    /// collapsed, in HTML fullscreen or in a private window.
    private func rememberSidebarWidth() {
        guard sidebarWidthObserver == nil, !isPrivate else { return }
        sidebarWidthObserver = NotificationCenter.default.addObserver(
            forName: NSSplitView.didResizeSubviewsNotification, object: splitVC.splitView, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.sidebarState == .shown, !self.sidebarItem.isCollapsed, !self.htmlFullscreenActive, self.sidebarAnimation == nil else { return }
                let w = self.sidebarItem.viewController.view.frame.width
                guard w >= self.sidebarItem.minimumThickness, w <= self.sidebarItem.maximumThickness else { return }
                self.sidebarWidthSave?.cancel()
                let work = DispatchWorkItem { AppDefaults.store.set(Double(w), forKey: Self.sidebarWidthKey) }
                self.sidebarWidthSave = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
            }
        }
    }

    /// The engine hooks are process-wide, so they're installed once and act on whichever window is in front.
    func applyInitialLayout() {
        applyWindowLayout()
        // Chrome loads its search engine list on first use; start it now so ⌘T can offer tab-to-search right away.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self else { return }
            let sid = self.browser.currentSpaceId ?? self.model.activeSpaceId
            _ = EngineBridge.shared.engine?.searchEngines?(forProfileId: sid.flatMap { SpaceProfiles.map[$0] } ?? sid ?? "default")
        }
        // Dev: --melon-test-downloads <dir> fills the downloads list (the files in <dir> as finished downloads, plus an
        // active, a paused and a failed one) and opens the popover; --melon-test-downloads-menu <row> then opens that
        // row's context menu (its items written to --melon-test-downloads-out), --melon-test-downloads-ql <row> Quick Looks it.
        if let dir = Self.argValue("--melon-test-downloads") {
            let delay = Self.argValue("--melon-eval-delay").flatMap { Double($0) } ?? 5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self else { return }
                if dir != "-" { DownloadsManager.shared.seedForTest(dir: URL(fileURLWithPath: dir)) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                    DownloadsPopover.testShow(browser: self.browser,
                                              menuRow: Self.argValue("--melon-test-downloads-menu").flatMap { Int($0) },
                                              quickLookRow: Self.argValue("--melon-test-downloads-ql").flatMap { Int($0) },
                                              dump: Self.argValue("--melon-test-downloads-out"))
                }
            }
        }
        // Dev: --melon-open-tool <kind> opens that tool for the active Space, as its menu item does.
        if let kind = Self.argValue("--melon-open-tool") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.openTool(kind) }
        }
        // Dev: --melon-test-recording <screen.mp4> [<camera.mp4> [<offset seconds> [<camAt x,y,size>]]] opens the Video Studio on those files
        // as a finished recording (the camera as its own clip), through the same code a real recording ends with.
        if let screen = Self.argValue("--melon-test-recording"), #available(macOS 13.0, *) {
            let args = CommandLine.arguments
            let at = args.firstIndex(of: "--melon-test-recording")! + 1
            let camera = at + 1 < args.count && !args[at + 1].hasPrefix("--") ? URL(fileURLWithPath: args[at + 1]) : nil
            let offset = at + 2 < args.count ? Double(args[at + 2]) ?? 0 : 0
            let place = at + 3 < args.count && !args[at + 3].hasPrefix("--") ? args[at + 3] : nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                guard let self, let window = self.window else { return }
                RecordingController.shared.openStudio(screen: URL(fileURLWithPath: screen), camera: camera.map { ($0, offset, place) },
                                                      radius: 0, fps: 30, alphaStacked: false, tint: nil,
                                                      spaceId: self.browser.currentSpaceId, over: window)
            }
        }
        // Dev: --melon-test-record <tab|window|display> <seconds> [audio] records that scope (with the system's audio) for that long
        // and opens the Video Studio on it, as Record ▸ Stop does.
        if let scopeName = Self.argValue("--melon-test-record"), #available(macOS 13.0, *) {
            let args = CommandLine.arguments
            let at = args.firstIndex(of: "--melon-test-record")! + 1
            let seconds = at + 1 < args.count ? Double(args[at + 1]) ?? 6 : 6
            ScreenRecorder.recordsSystemAudio = args.contains("audio")
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self, let tab = self.browser.activeTabId else { return }
                let scope: ScreenRecorder.Scope = scopeName == "window" ? .window : scopeName == "display" ? .display : .tab
                RecordingController.shared.start(scope: scope, tabId: tab, browser: self.browser)
                DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { Task { await RecordingController.shared.stopAndSave() } }
            }
        }
        // Dev: --melon-test-term-timing <folder> opens a terminal in a Space on that folder and logs how long each step
        // took: the page starting after the tab was made, its font, the shell asked for, created, and its first output.
        if let folder = Self.argValue("--melon-test-term-timing") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                guard let self else { return }
                Task { @MainActor in
                    if self.model.spaces.isEmpty { self.model.createSpace(name: "Timing", folder: folder, icon: "⏱️", accent: "#4F8FF7") }
                    var tries = 0
                    while self.model.spaces.isEmpty, tries < 60 { tries += 1; try? await Task.sleep(nanoseconds: 500_000_000) }
                    if let first = self.model.spaces.first?.id { self.switchToSpace(first) }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    for run in 1...3 {
                        let t0 = Date().timeIntervalSince1970 * 1000
                        let tab = self.browser.newToolTab("terminal", params: ["sid": "timing-\(run)-\(UUID().uuidString.prefix(6))"])
                        // Poll what's on screen: the terminal's grid, then its first output (a prompt), every 50 ms.
                        var page: Double?, grid: Double?, text: Double?
                        let probe = "({g: !!document.querySelector('.xterm-screen'), t: /Running/.test((document.body || {}).innerText || '') ? 1 : 0})"
                        while Date().timeIntervalSince1970 * 1000 - t0 < 15_000 && text == nil {
                            let now = Date().timeIntervalSince1970 * 1000 - t0
                            if let host = self.browser.host(for: tab) {
                                let r: String? = await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
                                    MainActor.assumeIsolated { host.evaluateJS(probe) { c.resume(returning: $0) } }
                                }
                                if let r, page == nil { page = now }
                                if let r, r.contains("\"g\":true"), grid == nil { grid = now }
                                if let r, r.range(of: #""t":[1-9]"#, options: .regularExpression) != nil { text = now }
                            }
                            try? await Task.sleep(nanoseconds: 50_000_000)
                        }
                        NSLog("%@", "[Melon] term-timing run \(run): page answers \(Int(page ?? -1)) ms, grid \(Int(grid ?? -1)) ms, first output \(Int(text ?? -1)) ms")
                        self.browser.requestCloseTab(tab, force: true)
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                    }
                }
            }
        }
        // Dev: --melon-test-delete-space seeds notes in the active Space, opens Notes, reloads it (logging the reload), then
        // asks to delete the Space (the dialog stays up for a screenshot; nothing is deleted unless someone clicks).
        // Dev: --melon-test-devtools opens and closes a second window (which used to take the DevTools observer with it),
        // then opens a page and docks DevTools on it; MELON_SHOT_PATH gets a capture.
        if role == .primary, CommandLine.arguments.contains("--melon-test-devtools") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.newWindowCommand(nil)
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                    AppDelegate.extraWindows.first?.window?.performClose(nil)
                    self.window?.makeKeyAndOrderFront(nil)
                    let id = self.browser.newTab(url: URL(string: "data:text/html,<h1 style='font:48px sans-serif'>Inspected page</h1>"))
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        self.browser.hostView?.toggleDevTools(for: id)
                        NSLog("%@", "[Melon] devtools-test: toggled, hasDevTools=\(self.browser.hostView?.paneWithDevTools != nil)")
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                            WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-devtools.png")
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-open-blank opens a page that does what link shims do (window.open() a blank window, then set
        // its location); the Little Melon must end up on the target page, not about:blank. MELON_SHOT_PATH gets a capture.
        if role == .primary, CommandLine.arguments.contains("--melon-test-open-blank") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let id = self.browser.newTab(url: URL(string: "data:text/html,<h1>Opener</h1>"))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    // As a click would (a popup without a user gesture is blocked).
                    (self.browser.host(for: id) as? EngineWebTab)?.evaluateJSWithGesture(
                        "(() => { const w = window.open('', '_blank'); setTimeout(() => { w.location = 'https://example.com/'; }, 300); return {opened: !!w}; })()"
                    ) { NSLog("%@", "[Melon] open-blank-test: \($0 ?? "nil")") }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                        WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-open-blank.png")
                    }
                }
            }
        }
        // Dev: --melon-test-editor-files <folder> opens <folder>/README.md in the editor, then (as a breadcrumb click does)
        // moves that tab to Files in place and logs the tab's tool kind; MELON_SHOT_PATH gets a capture of Files.
        if role == .primary, let folder = Self.argValue("--melon-test-editor-files") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Docs", folder: folder) { space in
                    DispatchQueue.main.async {
                        self.switchToSpace(space.id)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            let id = self.browser.newToolTab("editor", params: ["path": folder + "/README.md"])
                            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                                let js = "(() => { const u = new URL(location.href); const f = new URL('melon://files/'); f.searchParams.set('spaceId', u.searchParams.get('spaceId') || ''); f.searchParams.set('dir', '\(folder)/docs'); location.href = f.toString(); return {ok: true}; })()"
                                (self.browser.host(for: id) as? EngineWebTab)?.evaluateJS(js) { _ in }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                                    let t = self.browser.info(id)
                                    NSLog("%@", "[Melon] editor-files-test: tabs=\(self.browser.tabs.count) toolKind=\(t?.toolKind ?? "nil") url=\(t?.url ?? "nil")")
                                    WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-editor-files.png")
                                }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-badges makes four Spaces whose agents are in each badge state (working + done, waiting for you,
        // failed, working), opens an agent tab in the first, and captures (MELON_SHOT_PATH).
        if role == .primary, CommandLine.arguments.contains("--melon-test-badges") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                let names = [("Work", "💼"), ("Server", "🛰️"), ("Design", "🎨"), ("Docs", "📚")]
                var made: [String] = []
                for (n, icon) in names {
                    self.model.createSpace(name: n, folder: nil, icon: icon) { sp in made.append(sp.id) }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    let ids = made
                    guard ids.count == 4 else { return }
                    let b = AgentBadges.shared
                    b.note("r1", state: "running", spaceId: ids[0])
                    b.note("r2", state: "running", spaceId: ids[0]); b.note("r2", state: "done", spaceId: ids[0])
                    b.note("r3", state: "waiting", spaceId: ids[1])
                    b.note("r4", state: "running", spaceId: ids[2]); b.note("r4", state: "error", spaceId: ids[2])
                    b.note("r5", state: "running", spaceId: ids[3])
                    self.switchToSpace(ids[0])
                    let agent = self.browser.newTab(url: URL(string: "melon://agents/?run=r1"), kind: .tool)
                    _ = self.browser.newTab(url: URL(string: "melon://agents/?run=r2"), kind: .tool)
                    // MELON_TEST_SPLIT=1: the working agent in a three-way split with two pages (the split row's badge).
                    if ProcessInfo.processInfo.environment["MELON_TEST_SPLIT"] == "1" {
                        let p1 = self.pageTab("<title>GitHub</title><h1>One</h1>"), p2 = self.pageTab("<title>Docs</title><h1>Two</h1>")
                        self.browser.splitTabs(p1, with: agent)
                        self.browser.splitWithTab(p2)
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-badges.png")
                        NSLog("%@", "[Melon] badges-test: done")
                    }
                }
            }
        }
        // Dev: --melon-test-spaces <n> makes n Spaces (switcher screenshots), then captures (MELON_SHOT_PATH).
        if role == .primary, let ns = Self.argValue("--melon-test-spaces"), let n = Int(ns) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                let icons = ["🚀", "💼", "🎨", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙", "🔥", "🧠"]
                for i in 0..<n { self.model.createSpace(name: "Space \(i + 1)", folder: nil, icon: icons[i % icons.count]) { _ in } }
                DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                    WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-spaces.png")
                    NSLog("%@", "[Melon] spaces-test: \(self.model.spaces.count)")
                }
            }
        }
        // Dev: --melon-test-open-here: a page open in another Space, then "Open" on it from ⌘T in this Space (a history
        // row): it must open here, not switch Space. Logs "open-here-test: …".
        if role == .primary, CommandLine.arguments.contains("--melon-test-open-here") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Home", folder: nil) { home in
                    self.model.createSpace(name: "Other", folder: nil) { other in
                        let url = URL(string: "https://www.instagram.com/")!
                        self.model.activeSpaceId = other.id; self.browser.currentSpaceId = other.id
                        _ = self.browser.newTab(url: url)
                        self.model.activeSpaceId = home.id; self.browser.currentSpaceId = home.id
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                            let before = self.browser.tabs.filter { $0.spaceId == home.id }.count
                            self.openCommandBarResult(URL(string: "https://instagram.com")!, mode: .newTab, target: nil)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                                let after = self.browser.tabs.filter { $0.spaceId == home.id }.count
                                NSLog("%@", "[Melon] open-here-test: stayed=\(self.browser.currentSpaceId == home.id) homeTabs \(before)→\(after)")
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-new-window: two Spaces, then File ▸ New Window; logs and captures what the new window shows.
        if role == .primary, CommandLine.arguments.contains("--melon-test-new-window") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Home", folder: nil, icon: "🏠") { _ in
                    self.model.createSpace(name: "Work", folder: nil, icon: "💼") { work in
                        self.model.activeSpaceId = work.id; self.browser.currentSpaceId = work.id
                        let fav = self.browser.newTab(url: URL(string: "https://example.com/")!)
                        self.browser.setPinned(fav, true)
                        let inFolder = self.browser.newTab(url: URL(string: "https://example.org/")!)
                        _ = self.browser.newFolder(named: "Docs", containing: inFolder, edit: false)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            self.newWindowCommand(nil)
                            for delay in [0.3, 4.0] {
                                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                                    guard let wc = AppDelegate.extraWindows.last else { return }
                                    let tabs = wc.browser.tabs.map { t in "\(t.title)|fav=\(t.pinned)|folder=\(wc.browser.folders.first { f in f.id == t.folderId }?.name ?? "-")|asleep=\(wc.browser.isAsleep(t.id))" }.joined(separator: ", ")
                                    NSLog("%@", "[Melon] new-window-test +\(delay)s: spaces=\(wc.model.spaces.map(\.name)) active=\(wc.model.activeSpaceId ?? "nil") current=\(wc.browser.currentSpaceId ?? "nil") tabs=[\(tabs)] connected=\(wc.model.connected) primaryActive=\(self.model.activeSpaceId ?? "nil")")
                                    if delay > 1, let p = ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] { WindowCapture.png(of: wc.window) { d in try? d?.write(to: URL(fileURLWithPath: p)) } }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-history-newtab <urlA> <urlB>: A, then B in the same tab, then Back's middle-click (history -1 in a
        // new tab). Logs "history-newtab-test: …".
        if role == .primary, let a = Self.argValue("--melon-test-history-newtab"),
           let i = CommandLine.arguments.firstIndex(of: "--melon-test-history-newtab"), CommandLine.arguments.count > i + 2,
           let ua = URL(string: a), let ub = URL(string: CommandLine.arguments[i + 2]) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                let id = self.browser.newTab(url: ua)
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    self.browser.go(ub.absoluteString)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        let before = self.browser.tabs.count
                        self.browser.openHistoryInNewTab(id, offset: -1)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            let ids = self.browser.tabs.map(\.id)
                            let idx = ids.firstIndex(of: id) ?? -1
                            let next = idx >= 0 && idx + 1 < ids.count ? self.browser.info(ids[idx + 1]) : nil
                            NSLog("%@", "[Melon] history-newtab-test: tabs \(before)→\(self.browser.tabs.count) original=\(self.browser.info(id)?.url ?? "-") active=\(self.browser.activeTabId == id) newRight=\(next?.url ?? "-")")
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-conn-tip <lan|tunnel|offline>: the Space connection hover card, shown under a point near the
        // sidebar's top (a stand-in connection), to capture with the window.
        if role == .primary, let kind = Self.argValue("--melon-test-conn-tip") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self, let content = self.window?.contentView else { return }
                let tipXY = (ProcessInfo.processInfo.environment["MELON_PROMO_TIP_XY"] ?? "190,96").split(separator: ",").compactMap { Double($0) }   // from the window's top-left
                let a = NSView(frame: NSRect(x: tipXY.count == 2 ? tipXY[0] : 190, y: content.bounds.height - (tipXY.count == 2 ? tipXY[1] : 96), width: 20, height: 20))
                content.addSubview(a)
                let route: ActiveRouteInfo? = kind == "lan" ? ActiveRouteInfo(kind: "direct", via: "lan", host: "192.168.0.12:43118", latencyMs: 4, source: "bonjour")
                    : kind == "tunnel" ? ActiveRouteInfo(kind: "tunnel", via: nil, host: "example-tunnel.trycloudflare.com", latencyMs: 92, source: "lease") : nil
                let conn = RemoteConn(spaceId: "x", host: "prod-eu-1", via: "environment", state: kind == "offline" ? .offline : .connected,
                                      detail: kind == "offline" ? "The server didn't answer on any of its addresses." : nil, since: 0,
                                      retryAt: kind == "offline" ? (Date().timeIntervalSince1970 + 12) * 1000 : nil, route: route)
                HoverTip.shared.show(AnyView(ConnectionTipCard(conn: conn, host: "prod-eu-1")), owner: UUID(), anchor: a, edge: .bottom)
            }
        }
        // Dev: --melon-test-titlebar-dblclick "x,y;x,y": double-clicks at those points (window coordinates from its top-left),
        // through the window's own event path, logging the window frame after each. Logs "titlebar-dblclick-test: …".
        if role == .primary, let spec = Self.argValue("--melon-test-titlebar-dblclick") {
            let points = spec.split(separator: ";").compactMap { pair -> NSPoint? in
                let v = pair.split(separator: ",").compactMap { Double($0) }
                return v.count == 2 ? NSPoint(x: v[0], y: v[1]) : nil
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self, let window = self.window else { return }
                func step(_ i: Int) {
                    guard i < points.count else { return }
                    let at = NSPoint(x: points[i].x, y: window.frame.height - points[i].y)
                    let hit = window.contentView?.superview?.hitTest(at)
                    let before = window.frame
                    // Only the second click: a first click on a drag strip starts the window server's drag, which synthetic
                    // events can't end.
                    for n in 2...2 {
                        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                            // Straight to the view under the point: AppKit sends a synthetic double-click to the view that took
                            // the previous click, wherever it lands.
                            if let e = NSEvent.mouseEvent(with: type, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                          windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: n, pressure: 1) {
                                if type == .leftMouseDown { hit?.mouseDown(with: e) } else { hit?.mouseUp(with: e) }
                            }
                        }
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                        NSLog("%@", "[Melon] titlebar-dblclick-test: \(Int(points[i].x)),\(Int(points[i].y)) hit=\(hit.map { String(describing: type(of: $0)) } ?? "-") \(NSStringFromRect(before)) → \(NSStringFromRect(window.frame))")
                        step(i + 1)
                    }
                }
                step(0)
            }
        }
        // Dev: --melon-test-synced-bg <urlA> <urlB> <urlX>: A loaded in the background, B in front; another device moves A
        // to X (a synced record). A must not load X until it is opened (the loop). Logs "synced-bg-test: …".
        if role == .primary, let a = Self.argValue("--melon-test-synced-bg"),
           let i = CommandLine.arguments.firstIndex(of: "--melon-test-synced-bg"), CommandLine.arguments.count > i + 3,
           let ua = URL(string: a), let ub = URL(string: CommandLine.arguments[i + 2]) {
            let x = CommandLine.arguments[i + 3]
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                let ta = self.browser.newTab(url: ua)
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    _ = self.browser.newTab(url: ub)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        let t = self.browser.info(ta)!
                        self.browser.updateSyncedTab(id: ta, url: x, title: "X", spaceId: t.spaceId, pinned: false, folderId: nil)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                            NSLog("%@", "[Melon] synced-bg-test: background after sync url=\(self.browser.info(ta)?.url ?? "-") pending=\(self.browser.info(ta)?.syncedURL ?? "-")")
                            self.browser.select(ta)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                                NSLog("%@", "[Melon] synced-bg-test: after opening url=\(self.browser.info(ta)?.url ?? "-") pending=\(self.browser.info(ta)?.syncedURL ?? "-")")
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-leave-site: a page that asks before leaving (clicked once, as a person would), then another tab in
        // front, then the pages are asked as on quit; while "Leave site?" is up, logs which tab is in front and closes the
        // dialog with Stay. Logs "leave-site-test: …".
        if role == .primary, CommandLine.arguments.contains("--melon-test-leave-site") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                guard let self else { return }
                let page = "data:text/html,%3Ctitle%3EUnsaved%3C%2Ftitle%3E%3Cbody%20style%3D%22height%3A100vh%22%3E%3Cscript%3Eonbeforeunload%3De%3D%3E%7Be.preventDefault()%3Be.returnValue%3D''%7D%3C%2Fscript%3Edraft%3C%2Fbody%3E"
                let a = self.browser.newTab(url: URL(string: page))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    // A click in the page: beforeunload only asks once the person has used the page.
                    if let v = self.browser.host(for: a)?.view, let w = v.window {
                        let at = v.convert(NSPoint(x: v.bounds.midX, y: v.bounds.midY), to: nil)
                        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                            if let e = NSEvent.mouseEvent(with: type, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                          windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) { w.sendEvent(e) }
                        }
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                        let b = self.browser.newTab(url: URL(string: "about:blank"))
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                            NSLog("%@", "[Melon] leave-site-test: before active=\(self.browser.activeTabId == b ? "other tab" : "page")")
                            // While the dialog is up (a modal run loop), look at what's in front, then answer Stay.
                            let t = Timer(timeInterval: 1.2, repeats: false) { _ in
                                MainActor.assumeIsolated {
                                    NSLog("%@", "[Melon] leave-site-test: during dialog active=\(self.browser.activeTabId == a ? "page" : "other tab") modal=\(NSApp.modalWindow != nil)")
                                    NSApp.abortModal()
                                }
                            }
                            RunLoop.main.add(t, forMode: .common)
                            PageCloser.ask(self.browser.loadedPages) { ok in NSLog("%@", "[Melon] leave-site-test: answer \(ok ? "leave" : "stay")") }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-connections opens the Connections window filled with sample servers (one of each lifetime, a
        // server no Space uses), for screenshots. Logs "connections-test: window <n>".
        if role == .primary, CommandLine.arguments.contains("--melon-test-connections") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                let json = #"""
                [{"environmentId":"a","name":"prod-eu-1","fingerprint":"7iwi-dkxr-…","state":"connected","activeRoute":"tunnel",
                  "active":{"kind":"tunnel","host":"example-tunnel.trycloudflare.com","latencyMs":92},"routes":[
                  {"id":"tunnel","kind":"tunnel","priority":20,"enabled":true,"url":"wss://example-tunnel.trycloudflare.com","source":"lease","state":"healthy","latencyMs":92},
                  {"id":"ssh","kind":"ssh","priority":30,"enabled":true,"sshHost":"prod-eu-1","state":"unknown"}],
                  "coreVersion":"0.9.35","platform":"linux/x64","managedBy":"service","sshHost":"prod-eu-1","serverId":"ms2_x","addressSource":"lease",
                  "spaces":[{"spaceId":"s1","name":"Northwind API","icon":"🛒","accent":"#2F8F83"},{"spaceId":"s2","name":"Orchard Backend","icon":"🍎","accent":"#E86A3A"}]},
                 {"environmentId":"b","name":"staging","fingerprint":"","state":"connected","activeRoute":"tunnel","active":{"kind":"tunnel","latencyMs":88},
                  "routes":[],"coreVersion":"0.9.35","platform":"linux/x64","managedBy":"ephemeral","sshHost":"staging","serverId":"ms2_y",
                  "spaces":[{"spaceId":"s3","name":"Blog Preview","icon":"📝","accent":"#E24C7C"}]},
                 {"environmentId":"c","name":"Work MacBook","fingerprint":"","state":"connected","activeRoute":"direct",
                  "active":{"kind":"direct","via":"lan","host":"192.168.0.17","latencyMs":4,"source":"bonjour"},"routes":[],"coreVersion":"0.9.35",
                  "platform":"darwin/arm64","managedBy":"foreground","serverId":"ms2_z","spaces":[{"spaceId":"s4","name":"Laptop","icon":"💻"}]},
                 {"environmentId":"d","name":"Melon Server","fingerprint":"","state":"disconnected","routes":[{"id":"direct-0","kind":"direct","priority":14,"enabled":true,"url":"ws://[2001:db8::1]:43118","source":"lease"}],
                  "coreVersion":"0.9.35","platform":"linux/x64","managedBy":"ephemeral","serverId":"ms2_w","idle":true,"spaces":[]},
                 {"environmentId":"e","name":"build-runner","fingerprint":"","state":"disconnected","routes":[],
                  "coreVersion":"158.0.8127.36","platform":"linux/x64","managedBy":"service","serverId":"ms2_v","idle":true,"spaces":[]}]
                """#
                let m = ConnectionsModel()
                m.environments = (try? JSONDecoder().decode([EnvironmentInfo].self, from: Data(json.utf8))) ?? []
                let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 900), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
                win.title = "Connections"
                win.contentView = NSHostingView(rootView: ConnectionsView(model: m))
                win.center(); win.makeKeyAndOrderFront(nil)
                Self.testWindows.append(win)
                NSLog("%@", "[Melon] connections-test: window \(win.windowNumber) servers=\(m.environments.count)")
            }
        }
        // Dev: --melon-test-settings-spaces opens Settings ▸ Spaces, then (as a click on a row does) a Space's editor over it.
        if role == .primary, CommandLine.arguments.contains("--melon-test-settings-spaces") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Work", folder: nil) { _ in }
                self.model.createSpace(name: "Personal", folder: nil) { _ in }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    self.showSettings(pane: .spaces)
                    NSLog("%@", "[Melon] settings-spaces-test: pane")
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                    if let sp = self.model.spaces.first, let w = SettingsDialog.window { SpaceEditor.present(space: sp, model: self.model, over: w) }
                    NSLog("%@", "[Melon] settings-spaces-test: settings=\(SettingsDialog.window != nil) spaces=\(self.model.spaces.count)")
                }
            }
        }
        // Dev: --melon-test-git-repo <space folder> <repo> <file>: Source Control on a repository outside the Space folder,
        // opened on <file>; then the same tab shows <repo>/<file> in the editor. Captures each (MELON_SHOT_PATH, -2).
        if role == .primary, let folder = Self.argValue("--melon-test-git-repo"),
           let i = CommandLine.arguments.firstIndex(of: "--melon-test-git-repo"), CommandLine.arguments.count > i + 3 {
            let repo = CommandLine.arguments[i + 2], file = CommandLine.arguments[i + 3]
            let shot = ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-git-repo.png"
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Git", folder: folder) { space in
                    DispatchQueue.main.async {
                        self.switchToSpace(space.id)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            let id = self.browser.newToolTab("git", params: ["repo": repo, "path": file])
                            DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                                WindowCapture.capture(to: shot)
                                let js = "(() => { location.href = 'melon://editor/?path=' + encodeURIComponent('\(repo)/\(file)'); return {ok: true}; })()"
                                (self.browser.host(for: id) as? EngineWebTab)?.evaluateJS(js) { _ in }
                                DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                                    WindowCapture.capture(to: shot.replacingOccurrences(of: ".png", with: "-2.png"))
                                    NSLog("%@", "[Melon] git-repo-test: done")
                                }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-page-context <folder> opens <folder>/README.md in the editor and logs what the page was told
        // (its Space, theme) and its URL; then sends the tab to a Files URL naming another Space and a folder outside this
        // one (/etc): the page must stay in its tab's Space and list /etc. MELON_SHOT_PATH gets a capture of that.
        if role == .primary, let folder = Self.argValue("--melon-test-page-context") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self else { return }
                self.model.createSpace(name: "Docs", folder: folder) { space in
                    DispatchQueue.main.async {
                        self.switchToSpace(space.id)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                            let id = self.browser.newToolTab("editor", params: ["path": folder + "/README.md", "spaceId": "not-this-one"])
                            let probe = "(() => ({ ctx: window.__melonContext ?? null, url: location.href, text: (document.body.innerText || '').slice(0, 160) }))()"
                            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                                let tab = self.browser.host(for: id) as? EngineWebTab
                                tab?.evaluateJS(probe) { r in
                                    NSLog("%@", "[Melon] page-context-test: space=\(space.id) editor=\(r ?? "nil") tabURL=\(self.browser.info(id)?.url ?? "nil")")
                                    tab?.evaluateJS("(() => { location.href = 'melon://files/?spaceId=bogus&dir=%2Fetc'; return {ok: true}; })()") { _ in }
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                                        tab?.evaluateJS(probe) { r2 in
                                            NSLog("%@", "[Melon] page-context-test: files=\(r2 ?? "nil")")
                                            WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-page-context.png")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-pinned-link pins an example.com tab and clicks (with a user gesture) a link to another site
        // and one within the site: the first must open Little Melon with the tab unchanged. Logs both, then captures.
        if role == .primary, CommandLine.arguments.contains("--melon-test-pinned-link") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let id = self.browser.newTab(url: URL(string: "https://example.com/"))
                self.browser.togglePinnedSection(id)
                DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                    let tab = self.browser.host(for: id) as? EngineWebTab
                    tab?.evaluateJSWithGesture("(() => { location.href = 'https://example.org/'; return {ok: true}; })()") { _ in }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                        NSLog("%@", "[Melon] pinned-link-test: cross-site peek=\(self.littleArc.presentedURL?.absoluteString ?? "none") tab=\(self.browser.info(id)?.url ?? "nil") keepsHome=\(self.browser.info(id)?.keepsHomePage ?? false)")
                        WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-pinned-link.png")
                    }
                }
            }
        }
        // Dev: --melon-test-color opens a page with <input type=color> and opens its picker as a click would; logs what the
        // page saw, and MELON_SHOT_PATH gets a capture.
        if role == .primary, CommandLine.arguments.contains("--melon-test-color") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let page = "<input type='color' id='c' value='#3366ff' style='width:120px;height:60px'><input type='date' id='d'>"
                let id = self.browser.newTab(url: URL(string: "data:text/html," + (page.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    (self.browser.host(for: id) as? EngineWebTab)?.evaluateJSWithGesture(
                        "(() => { const c = document.getElementById('c'); try { c.showPicker(); return {ok: true}; } catch (e) { return {error: String(e)}; } })()"
                    ) { NSLog("%@", "[Melon] color-test: \($0 ?? "nil")") }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        NSLog("%@", "[Melon] color-test: windows=\(NSApp.windows.filter { $0.isVisible }.map { "\(type(of: $0)) \(Int($0.frame.width))x\(Int($0.frame.height))" })")
                        WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-color.png")
                    }
                }
            }
        }
        // Dev: --melon-test-devtools-pinned: a Pinned tab with docked DevTools is closed (unloaded) and opened again; DevTools
        // must show again on the new page. MELON_SHOT_PATH gets a capture.
        if role == .primary, CommandLine.arguments.contains("--melon-test-devtools-pinned") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                let id = self.browser.newTab(url: URL(string: "https://example.com/"))
                self.browser.togglePinnedSection(id)
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    self.browser.hostView?.toggleDevTools(for: id)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                        self.browser.requestCloseTab(id)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                            self.browser.select(id)
                            DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                                NSLog("%@", "[Melon] devtools-pinned-test: hasDevTools=\(self.browser.hostView?.paneWithDevTools != nil) url=\(self.browser.info(id)?.url ?? "nil")")
                                WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-devtools-pinned.png")
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-task-manager opens two pages and the Task Manager; logs what it lists. MELON_SHOT_PATH gets a
        // capture of the main window (the Task Manager window is captured by the harness).
        if role == .primary, CommandLine.arguments.contains("--melon-test-task-manager") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                _ = self.browser.newTab(url: URL(string: "https://example.com/"))
                _ = self.browser.newTab(url: URL(string: "https://example.org/"))
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    TaskManagerWindow.shared.show()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                        NSLog("%@", "[Melon] task-manager-test: \(TaskManagerWindow.shared.debugRows)")
                        WindowCapture.capture(to: ProcessInfo.processInfo.environment["MELON_SHOT_PATH"] ?? "/tmp/melon-task-manager.png")
                    }
                }
            }
        }
        if CommandLine.arguments.contains("--melon-test-delete-space") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self else { return }
                struct Made: Decodable { struct N: Decodable { let id: String }; let node: N }
                Task { @MainActor in
                    var tries = 0
                    if self.model.spaces.isEmpty { self.model.createSpace(name: "Garden Club", folder: nil, icon: "🌱", accent: "#7AC74F") }
                    while self.model.spaces.isEmpty, tries < 60 { tries += 1; try? await Task.sleep(nanoseconds: 500_000_000) }
                    if let first = self.model.spaces.first?.id, self.model.activeSpaceId == nil { self.switchToSpace(first) }
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    guard let sid = self.browser.currentSpaceId ?? self.model.activeSpaceId ?? self.model.spaces.first?.id else {
                        NSLog("%@", "[Melon] delete-space-test: no Space"); return
                    }
                    let c = self.model.client
                    func make(_ p: [String: Any]) async -> String? {
                        await c.tryCall("notes.create", params: p.merging(["spaceId": sid]) { a, _ in a }, as: Made.self)?.node.id
                    }
                    let first = await make(["parentId": NSNull(), "kind": "note", "title": "Roadmap", "icon": "🚀"])
                    NSLog("%@", "[Melon] delete-space-test: seeded \(first ?? "nothing")")
                    let f = await make(["parentId": NSNull(), "kind": "folder", "title": "Meetings"])
                    _ = await make(["parentId": f ?? NSNull(), "kind": "note", "title": "Standup, Monday"])
                    _ = await make(["parentId": f ?? NSNull(), "kind": "note", "title": "Design review", "icon": "🎨"])
                    _ = await make(["parentId": NSNull(), "kind": "note", "title": ""])
                    let tab = self.browser.newToolTab("notes")
                    try? await Task.sleep(nanoseconds: 4_000_000_000)
                    // A reload gives the page a new time origin (evaluateJS returns the value JSON-encoded).
                    @MainActor func origin() async -> String? {
                        let host = self.browser.host(for: tab)
                        return await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
                            MainActor.assumeIsolated {
                                if let host { host.evaluateJS("({t: performance.timeOrigin})") { c.resume(returning: $0) } }
                                else { c.resume(returning: nil) }
                            }
                        }
                    }
                    let before = await origin()
                    self.browser.reload(tab)
                    try? await Task.sleep(nanoseconds: 4_000_000_000)
                    let after = await origin()
                    NSLog("%@", "[Melon] delete-space-test: notes tab reload \(before != nil && after != nil && before != after ? "ran" : "did NOT run") (\(before ?? "nil") → \(after ?? "nil"))")
                    guard let space = self.model.spaces.first(where: { $0.id == sid }) else { return }
                    SpaceDeleteDialog.present(space: space, tabCount: self.browser.tabs.filter { $0.spaceId == sid }.count,
                                              model: self.model, over: self.window)
                }
            }
        }
        // Dev: --melon-open-settings pops the Settings window (to screenshot the appearance picker).
        if CommandLine.arguments.contains("--melon-open-settings") {
            let pane = Self.argValue("--melon-settings-pane").flatMap(SettingsDialog.Pane.init(rawValue:))
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                guard let w = self?.window else { return }
                SettingsDialog.present(over: w, pane: pane)
            }
        }
        // Dev: --melon-open-feedback [form|sending|sent] opens Report a Problem in that state, sending nothing (screenshots).
        if let state = Self.argValue("--melon-open-feedback") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { FeedbackWindowController.presentForScreenshot(state: state) }
        }
        // Dev: --melon-edit-space opens the Space editor on the current Space once Spaces have loaded (screenshots);
        // --melon-edit-space-icon <emoji> then picks that icon in it, unsaved.
        if CommandLine.arguments.contains("--melon-edit-space") {
            func open(_ tries: Int) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                    guard let self, let w = self.window else { return }
                    guard let sp = self.model.spaces.first(where: { $0.id == self.model.activeSpaceId }) ?? self.model.spaces.first else {
                        if tries > 0 { open(tries - 1) }
                        return
                    }
                    SpaceEditor.present(space: sp, model: self.model, over: w)
                }
            }
            open(20)
        }
        // Dev: --melon-test-peek hides the sidebar and reveals it floating, as a hover at the left edge does (screenshots).
        // MELON_TEST_PEEK_DRAG=<points> then drags its edge by that much and pins it again, logging the widths.
        if CommandLine.arguments.contains("--melon-test-peek") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.0) { [weak self] in
                self?.hideSidebarToFloat()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                    self?.revealFloatingSidebar()
                    guard let drag = ProcessInfo.processInfo.environment["MELON_TEST_PEEK_DRAG"].flatMap(Double.init) else { return }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                        guard let self, let float = self.floatOverlay else { return }
                        let handle = float.subviews.compactMap { $0 as? DividerView }.first
                        NSLog("[Melon] peek test: floating %.0f", float.frame.width)
                        handle?.onDrag?(CGFloat(drag))
                        NSLog("[Melon] peek test: dragged to %.0f", float.frame.width)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
                            self?.showSidebarPinned()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                                NSLog("[Melon] peek test: pinned %.0f", self?.sidebarItem.viewController.view.frame.width ?? -1)
                            }
                        }
                    }
                }
            }
        }
        // Dev: --melon-test-fullscreen enters full screen, logs the title bar's windows and frames, then leaves it.
        if CommandLine.arguments.contains("--melon-test-fullscreen") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.0) { [weak self] in self?.runFullScreenTest() }
        }
        // Dev: --melon-test-video-fullscreen puts the page in full screen and takes it out again, once from a
        // normal window and once from a window already in full screen, logging the window's state each time.
        if CommandLine.arguments.contains("--melon-test-video-fullscreen") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in self?.runVideoFullScreenTest() }
        }
        // Dev: --melon-test-quithud shows the "Hold ⌘Q to Quit" notice without quitting (screenshots).
        if CommandLine.arguments.contains("--melon-test-quithud") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { QuitConfirm.showTestHUD() }
        }
        if let src = Self.argValue("--melon-test-import").flatMap(ImportSource.init(rawValue:)) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
                guard let w = self?.window else { return }
                ImportSheetController.shared.runTestImport(src, over: w)
            }
        }
        // Connect the Web Extension controller to this window's tabs (announces existing tabs).
        if #available(macOS 15.4, *) { WebExtensionsManager.shared.attach(browser: browser) }
        // Chromium-engine downloads show up in the same downloads tray as WKWebView ones.
        DownloadsManager.shared.observeEngine()
        // window.close() inside an extension popup / side panel: close the host window (which dismisses the engine side).
        NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionPopupCloseRequested"), object: nil, queue: .main) { _ in
            ExtensionPopupWindow.dismiss()
        }
        NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionSidePanelCloseRequested"), object: nil, queue: .main) { _ in
            SidePanelWindow.close()
        }
        // The DevTools front-end's own ⋮ "Dock side" menu + close button: when the user picks one
        // from inside DevTools, the engine relays the action so we can re-lay (or close) the split —
        // this is what makes docked DevTools feel native (close/dock-right/etc. all work from within).
        // The engine holds ONE observer for the app, so it's installed once and routes each action, by the inspected page's
        // view, to the window and pane that page is in (a per-window closure was replaced by every new window and lost
        // when that window closed, so the docked front-end never got its layout and stayed hidden behind the page).
        if !Self.devToolsObserverInstalled {
            Self.devToolsObserverInstalled = true
            EngineBridge.shared.engine?.setDevToolsViewDockObserver? { inspected, action in
                DispatchQueue.main.async {
                    let hosts = MainWindowController.all.compactMap { $0.browser.hostView }
                    if let host = hosts.first(where: { $0.ownsDevTools(of: inspected) }) {
                        host.applyDevToolsDockAction(action, for: inspected)
                    } else if action == "close" {   // a Little Melon page's own developer tools window
                        MainWindowController.all.first { $0.littleArc.inspects(inspected) }?.littleArc.closeDevTools()
                    }
                }
            }
        }
        // Context-menu / renderer actions the engine can't do itself (Melon owns tabs + the print
        // path): Open Link/Image in New Tab, Search the web, target=_blank, window.open, View Page
        // Source, Print. The engine relays them here.
        EngineBridge.shared.engine?.setContextMenuObserver? { action, url in
            DispatchQueue.main.async { Self.frontmost?.handleContextAction(action, url) }
        }
        // EXTENSION-initiated tabs (chrome.tabs.create/remove drive the host Browser strip directly, not
        // the context-menu path above). The engine ADOPTS the new tab (preserving its chrome.tabs id) and
        // hands us its view to peek; on extension-remove it asks us to close that peek.
        EngineBridge.shared.engine?.setEngineTabAdoptObserver? { [weak self] view, url, asPeek in
            DispatchQueue.main.async {
                // Extensions don't run in private windows, so an extension's tab always belongs in a normal one.
                let target = Self.all.first { !$0.isPrivate } ?? self
                if asPeek { target?.peekAdoptedEngineTab(view, url) }   // chrome-extension:// → Little Melon
                else { target?.browser.adoptEngineViewAsTab(view: view, url: url) }  // http(s) → regular tab
            }
        }
        // A page opened a window or tab: the engine kept the page Chromium made (opener and all), so it shows in a Little
        // Melon of the opener's window (a background open becomes a tab there).
        EngineBridge.shared.engine?.setOpenedPageObserver? { view, opener, url, background in
            DispatchQueue.main.async {
                var w = opener.window
                while let c = w, !(c.windowController is MainWindowController) { w = c.parent }
                guard let target = (w?.windowController as? MainWindowController) ?? Self.frontmost else { return }
                if background { target.browser.adoptEngineViewAsTab(view: view, url: url, activate: false, fromLink: true) }
                // A Claude artifact (a link in an agent's reply, say) opens in a split beside the conversation.
                else if BrowserModel.isClaudeArtifact(url) { target.browser.splitWithTab(target.browser.adoptEngineViewAsTab(view: view, url: url, activate: false)) }
                else { target.peekAdoptedEngineTab(view, url) }
            }
        }
        EngineBridge.shared.engine?.setEngineTabDropObserver? { view in
            DispatchQueue.main.async { for wc in Self.all { wc.closeEngineHostedView(view) } }
        }
        // Clicking INSIDE a webview focuses its pane (not just clicking the address bar) — key in split view.
        EngineBridge.shared.engine?.setWebContentsFocusedObserver? { view in
            DispatchQueue.main.async { for wc in Self.all { wc.browser.focusPaneHostingEngineView(view) } }
        }
        // Inspecting an extension popup pins the popover open so it survives DevTools stealing focus; when
        // that DevTools window closes, un-pin so the normal dismiss-on-blur resumes.
        EngineBridge.shared.engine?.setExtensionPopupInspectObserver? {
            DispatchQueue.main.async { ExtensionPopupWindow.pinOpenForInspect() }
        }
        EngineBridge.shared.engine?.setExtensionPopupDevToolsClosedObserver? {
            DispatchQueue.main.async { ExtensionPopupWindow.unpinAfterInspect() }
        }
        installExtensionCommandMonitor()
        // Keys a page didn't use come back from the engine: Prefer Websites / Use Both shortcuts run then.
        // Arc: in a Favorite or Pinned tab, a link to another site opens in a peek and the tab keeps its page (a link
        // within the site navigates as usual). The engine asks only for clicked links that leave the site, and for the
        // history and start pages' own action links (Remove, Clear all, dismiss), which the shell carries out.
        EngineBridge.shared.engine?.setCrossSiteLinkObserver? { view, url in
            for wc in Self.all {
                guard let id = wc.browser.tabId(hostingEngineView: view) else { continue }
                if url.hasPrefix("melon://"), let u = URL(string: url) {
                    DispatchQueue.main.async { wc.browser.runPageAction(id, u) }
                    return true
                }
                guard let t = wc.browser.info(id), t.kind == .web, t.keepsHomePage, let u = URL(string: url) else { return false }
                DispatchQueue.main.async { wc.openLittleArc(u) }
                return true
            }
            return false
        }
        // Renaming an agent tab renames its conversation (Core `agents.rename`, which a remote Space's server handles).
        // Tools stay with the computer they run on: a Space's computer is its server (or SSH host), else this Mac.
        browser.spaceMachine = { [weak self] sid in
            guard let f = self?.model.spaces.first(where: { $0.id == sid })?.folder else { return "local" }
            if let e = f.environmentId, !e.isEmpty { return "env:" + e }
            if let h = f.ssh, !h.isEmpty { return "ssh:" + h }
            return "local"
        }
        browser.onMoveRefused = { [weak self] ids, sid in
            guard let self, let window = self.window else { return }
            let names = ids.compactMap { self.browser.info($0)?.displayTitle }
            let target = self.model.spaces.first { $0.id == sid }?.name ?? L10n.t("that Space")
            let a = NSAlert()
            a.messageText = names.count == 1 ? L10n.t("“{names}” can’t move to {target}", ["names": names[0], "target": target]) : L10n.tn(names.count, "{count} tab can’t move to {target}", "{count} tabs can’t move to {target}", ["target": target])
            a.informativeText = L10n.t("Agents, terminals, files and the editor run on their Space’s computer, and {target} is on a different one. Web pages can move anywhere.", ["target": target])
            a.addButton(withTitle: L10n.t("OK"))
            a.beginSheetModal(for: window)
        }
        browser.onRenameAgent = { [weak self] threadId, title, done in
            guard let client = self?.model.client else { return done(false) }
            struct R: Decodable { let outcome: String? }
            Task { @MainActor in
                let r = await client.tryCall("agents.rename", params: ["commandId": UUID().uuidString, "threadId": threadId, "title": title], as: R.self)
                done(r?.outcome != nil)
            }
        }
        browser.onMoveAgent = { [weak self] threadId, spaceId in
            guard let client = self?.model.client else { return }
            struct R: Decodable { let outcome: String? }
            Task { @MainActor in
                if let r = await client.tryCall("agents.move", params: ["commandId": UUID().uuidString, "threadId": threadId, "spaceId": spaceId], as: R.self) {
                    if r.outcome == "moved" { NSLog("[Melon] agents: %@ moved to its tab's Space %@", threadId, spaceId) }
                } else {
                    NSLog("[Melon] agents: could not move %@ to Space %@", threadId, spaceId)
                }
            }
        }
        // Agent tabs renamed (or moved to another Space) before that reached their conversation: carry it over once the
        // Core is up (again a minute later, in case it wasn't yet).
        if role == .primary {
            DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
                self?.browser.pushAgentTabNames()
            }
        }
        for delay in [12.0, 60] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.browser.pushAgentTabSpaces(all: true) { AgentBadges.shared.runStates[$0]?.spaceId }
            }
        }
        // A conversation reported in another Space than the tab showing it (its tab moved while this Mac's Core was
        // out of reach, or another device moved the tab): it follows its tab.
        AgentBadges.shared.$runStates
            .debounce(for: .seconds(1), scheduler: RunLoop.main)
            .sink { [weak self] states in self?.browser.pushAgentTabSpaces { states[$0]?.spaceId } }
            .store(in: &cancellables)
        // Little Melon's ⌘⇧O: which Space keeps the page.
        littleArc.spaceChoices = { [weak self] in
            guard let self, !self.isPrivate else { return [] }
            return self.model.spaces.map { (id: $0.id, name: $0.name) }
        }
        littleArc.onPromoteToSpace = { [weak self] u, h, sid in
            guard let self else { return }
            self.keepPeek(h, u, split: false)
            if let id = self.browser.activeTabId, sid != self.browser.currentSpaceId {
                self.browser.moveTab(id, toSpace: sid)
                self.switchToSpace(sid)
                self.browser.select(id)
            }
        }
        EngineBridge.shared.engine?.setUnhandledKeyObserver? { event in
            // ⎋ the peeked page didn't use closes its Little Melon window (the peek is a child of its browser window).
            if let owner = event.window?.parent?.windowController as? MainWindowController,
               owner.littleArc.handleUnhandledPageKey(event, pageFullscreen: owner.htmlFullscreenActive) { return true }
            let target = (event.window?.windowController as? MainWindowController)
                ?? (event.window?.parent?.windowController as? MainWindowController)
                ?? Self.all.first { $0.littleArc.isFocused } ?? Self.frontmost
            if target?.handleUnhandledKey(event) == true { return true }
            return Self.runEditCommand(for: event)
        }
        // A page asked to come forward (window.focus(), or client.focus() after its notification was clicked).
        EngineBridge.shared.engine?.setActivateContentsObserver? { view in
            DispatchQueue.main.async {
                for wc in Self.all {
                    guard let id = wc.browser.tabId(hostingEngineView: view) else { continue }
                    if let s = wc.browser.info(id)?.spaceId, s != wc.browser.currentSpaceId {
                        wc.browser.rememberFrontTab(id, inSpace: s)   // the Space opens on it: no other tab shown first
                        wc.model.activeSpaceId = s
                        wc.browser.currentSpaceId = s
                    }
                    wc.browser.select(id)
                    NSApp.activate(ignoringOtherApps: true)
                    wc.window?.makeKeyAndOrderFront(nil)
                    return
                }
            }
        }
        // An extension asked for its side panel.
        EngineBridge.shared.engine?.setExtensionSidePanelOpenObserver? { extId in
            DispatchQueue.main.async {
                guard let wc = Self.frontmost, let w = wc.window else { return }
                SidePanelWindow.open(extId: extId, browser: wc.browser, over: w)
            }
        }
        // An extension asked for its action popup (chrome.action.openPopup(); iCloud Passwords' pairing code): the same
        // popup a click on its toolbar button opens, at the card's top right. Only while Melon has the focus, as Chrome.
        EngineBridge.shared.engine?.setExtensionActionPopupOpenObserver? { extId in
            MainActor.assumeIsolated {
                guard NSApp.isActive, let wc = Self.frontmost, let id = wc.browser.activeTabId,
                      let view = wc.browser.host(for: id)?.view else { return false }
                ExtensionPopupWindow.dismiss()   // before the new popup: dismissing frees the engine's popup page
                guard let popup = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: extId, inActiveView: view) ?? nil else { return false }
                ExtensionPopupWindow.show(popup, anchorScreenPoint: wc.browser.activeCardTopRight ?? NSEvent.mouseLocation) {
                    EngineBridge.shared.engine?.dismissExtensionPopup?()
                }
                return true
            }
        }
        // Chrome's Page Unresponsive: a visible page stopped answering input.
        EngineBridge.shared.engine?.setRendererHangObserver? { view, hung in
            DispatchQueue.main.async { HungPageController.shared.update(view: view, hung: hung) }
        }
        // Per-Space permission prompts (clipboard / camera / mic / geolocation / …): the engine relays
        // each request here; we show an Arc-style card and the decision is persisted per Space.
        PermissionPromptController.shared.install()
        // Chrome's password engine: native Save/Update banner + one-time legacy-store import.
        PasswordPromptController.shared.install(hostView: { Self.frontmost?.browser.hostView })
        AutofillPromptController.shared.install(hostView: { Self.frontmost?.browser.hostView })
        WebAppsController.shared.install(hostView: { [weak self] in self?.browser.hostView }, model: { [weak self] in self?.browser },
                                         activeSpace: { [weak self] in self?.model.activeSpaceId })
    }

    /// Show an EXTENSION-created tab (chrome.tabs.create) as a Little-Melon peek, hosting the engine view
    /// the engine already adopted. "Open as Tab" promotes it into a real sidebar tab at the same URL.
    private func peekAdoptedEngineTab(_ view: NSView, _ url: String) {
        guard let window = self.window else { return }
        let host = TabFactory.makeAdopting(view: view, spaceId: browser.currentSpaceId, url: url)
        littleArc.present(adopting: host, url: URL(string: url) ?? BrowserModel.startPage, over: window,
                          onSplit: { [weak self] u, h in self?.keepPeek(h, u, split: true) }) { [weak self] u, h in
            self?.keepPeek(h, u, split: false)
        }
    }

    /// A Little Melon page kept as a tab or put in a split: its live page moves into the tab strip as is (same
    /// WebContents, so scroll, form input, history and playing media survive, nothing reloads). Only a page that's
    /// gone falls back to opening the URL fresh.
    private func keepPeek(_ host: WebTabHosting?, _ url: URL, split: Bool) {
        guard let host else {
            if split { browser.openInSplitWithCurrent(url) } else { browser.newTab(url: url) }
            return
        }
        let id = host.info.id
        if split { browser.splitWithTab(browser.adoptHost(host, id: id, activate: false)) }
        else { browser.adoptHost(host, id: id) }
    }

    /// The engine asked to close the UI hosting `view` — a tab's WebContents requested close (an extension
    /// chrome.tabs.remove, or a page's window.close()). Close the peek if it hosts it, else the sidebar tab.
    /// Either path runs the host's teardown → destroyWebContentsView, which finally frees the WebContents.
    private func closeEngineHostedView(_ view: NSView) {
        if littleArc.dismissIfHosting(view) { return }
        browser.closeTabHostingEngineView(view)
    }

    /// If `url` is a Melon TOOL url (a per-tool origin `melon://<kind>/…`, or the legacy `…/?tool=<kind>&…`),
    /// open it as a native TOOL tab (web-view tool surface with the slim ToolHeader, no address bar, not
    /// reloadable) instead of a regular web tab — so a file opened from the agent / file explorer is the
    /// proper native editor view. Returns true when it handled the URL.
    @discardableResult
    private func openToolURL(_ url: URL, activate: Bool = true) -> Bool {
        guard let kind = BrowserModel.toolKind(for: url.absoluteString), !kind.isEmpty else { return false }
        var params: [String: String] = [:]
        for it in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        where it.name != "tool" { if let v = it.value { params[it.name] = v } }
        // `peek=1` (a file an agent's message links to): a quick look in Little Melon, which can still make it a tab.
        if params.removeValue(forKey: "peek") == "1" {
            openLittleArc(BrowserModel.toolURL(kind, params: params))
            return true
        }
        // `open=` (a tool page's modified click, as on a web link): bg = background tab, tab = new tab in front,
        // split = beside the current tab, peek = Little Melon.
        switch params.removeValue(forKey: "open") {
        case "peek": openLittleArc(BrowserModel.toolURL(kind, params: params)); return true
        case "split": browser.splitWithTab(browser.newToolTab(kind, params: params, activate: false)); return true
        case "bg": browser.newToolTab(kind, params: params, activate: false); return true
        case "tab": browser.newToolTab(kind, params: params, activate: true); return true
        default: break
        }
        browser.newToolTab(kind, params: params, activate: activate)
        return true
    }

    private var htmlFullscreenActive = false
    /// The tab whose page is full screen: closing it or leaving it takes the window out of full screen too.
    private var htmlFullscreenTab: UUID?
    private var htmlFullscreenSidebarWasCollapsed = false
    /// True when the video put the window into full screen, so leaving the video should leave it too.
    /// A window that was already full screen stays full screen when the video exits.
    private var htmlFullscreenOwnsWindow = false
    /// HTML5 `element.requestFullscreen()` — hide the chrome (collapse the sidebar) and present the window
    /// fullscreen so the page fills the screen, matching a normal browser.
    private func enterHTMLFullscreen() {
        guard !htmlFullscreenActive else { return }
        htmlFullscreenActive = true
        htmlFullscreenTab = browser.activeTabId
        finishSidebarAnimation()
        htmlFullscreenSidebarWasCollapsed = sidebarItem?.isCollapsed ?? false
        sidebarItem?.animator().isCollapsed = true
        hideFloatingSidebar()
        showSidebarBtn?.isHidden = true; edgeReveal?.isHidden = true   // the page has the whole screen
        // Make the page's content card fill the window edge-to-edge (no header/inset) so the fullscreen
        // ELEMENT fills the screen — not just the window switching to fullscreen with chrome still around it.
        browser.hostView?.setHTMLFullscreen(browser.activeTabId)
        htmlFullscreenOwnsWindow = window?.styleMask.contains(.fullScreen) == false
        if htmlFullscreenOwnsWindow { window?.toggleFullScreen(nil) }
        // The chrome is gone, so say who holds the screen and how to leave: a page can draw a browser of its own.
        let url = htmlFullscreenTab.flatMap { browser.info($0)?.url }
        let site = url.flatMap { URLComponents(string: $0) }.flatMap(SiteName.host) ?? L10n.t("This page")
        let text = L10n.t("{site} is full screen · Press Esc to exit", ["site": site])
        let notice = NoticeHUD(text, spoken: text)
        notice.present()
        notice.dismiss(after: 4)
    }
    private func exitHTMLFullscreen() {
        guard htmlFullscreenActive else { return }
        htmlFullscreenActive = false
        htmlFullscreenTab = nil
        browser.hostView?.setHTMLFullscreen(nil)
        if htmlFullscreenOwnsWindow, window?.styleMask.contains(.fullScreen) == true { window?.toggleFullScreen(nil) }
        htmlFullscreenOwnsWindow = false
        sidebarItem?.animator().isCollapsed = htmlFullscreenSidebarWasCollapsed
        showSidebarBtn?.isHidden = false; edgeReveal?.isHidden = false
    }

    /// Perform an engine-relayed context-menu/renderer action (see setContextMenuObserver).
    private func handleContextAction(_ action: String, _ url: String) {
        // DevTools' own windows are not pages to open: its front-end opens a `devtools://…/device_mode_emulation_frame.html`
        // popup (the device-mode "toolbox") when it undocks, and that showed up as a blank Little Melon beside the window.
        if ["open-tab", "open-bg-tab", "open-peek", "open-window", "opensplit"].contains(action),
           URL(string: url)?.scheme?.lowercased() == "devtools" { return }
        // The editor's Print button: a Melon page can't open a print dialog itself. Only a tool tab may ask.
        if ["open-tab", "open-peek", "open-window"].contains(action), url.hasPrefix("melon://print") {
            if let id = browser.activeTabId, let info = browser.info(id), info.kind == .tool, let host = browser.host(for: id) {
                printPage(of: host, title: info.title)
            }
            return
        }
        switch action {
        case "open-tab":      if let u = URL(string: url) { if !openToolURL(u) { browser.newTab(url: u, fromLink: true) } }
        case "open-bg-tab":
            // ⌘-click and middle-click open the link in a background tab, as in Arc (⌘⇧-click is "open-tab").
            if let u = URL(string: url) { if !openToolURL(u, activate: false) { browser.newTab(url: u, activate: false, fromLink: true) } }
        // A web page opened a NEW browsing context (target=_blank / window.open) — peek it in a Little
        // Melon window (Arc parity) rather than cluttering the tab strip; "Open as Tab" promotes it.
        // EXCEPT a per-tool origin `melon://<tool>/…` URL (an editor/files/… opened via window.open): that
        // must use the native web-view tool-tab system, never a peek window or a regular tab.
        case "open-peek", "open-window":
            if let u = URL(string: url) { if !openToolURL(u) { openLittleArc(u) } }
        case "view-source":
            if littleArc.isFocused { viewPeekSource(url) } else if let u = URL(string: "view-source:" + url) { browser.newTab(url: u) }
        case "copy-link":     NSPasteboard.general.copyURL(url)   // Copy Link Address, without its trackers
        case "enter-fullscreen": enterHTMLFullscreen()
        case "exit-fullscreen":  exitHTMLFullscreen()
        case "hover-url":        browser.hoveredLink = url   // engine UpdateTargetURL → bottom-left link pill
        case "inspect":
            if littleArc.isFocused { littleArc.toggleDevTools(openOnly: true) }
            else if let id = browser.activeTabId { browser.hostView?.openDevTools(for: id) }
        case "opensplit":     if let u = URL(string: url) { browser.openInSplitWithCurrent(u) }
        case "open-private":  if let u = URL(string: url) { openInPrivateWindow(u) }
        // Search the web for “…” (url = the selected text), with the engine chosen in Settings.
        case "search":        if !url.isEmpty { browser.newTab(url: Prefs.shared.searchURL(url)) }
        case "translate":     translatePageCommand(nil)
        case "print":         printCommand(nil)
        // AutoFill ▸ … on a page's text field (url = "x,y", the click in the web view), and a text field taking focus
        // (the engine's focus tracking; Melon then checks for a verification-code field). Both act on the page in front:
        // Little Melon's when it has the keyboard.
        case "autofill-contact", "autofill-password", "autofill-card":
            guard let host = focusedPageHost,
                  let kind = WebAutoFill.Kind(rawValue: String(action.dropFirst("autofill-".count))) else { break }
            let xy = url.split(separator: ",").compactMap { Double($0) }
            WebAutoFill.shared.run(kind, in: host, at: NSPoint(x: xy.first ?? 0, y: xy.count > 1 ? xy[1] : 0))
        case "autofill-field-focus":
            if let host = focusedPageHost, !host.info.incognito { WebAutoFill.shared.fieldFocused(in: host) }
        default: break
        }
    }

    /// Exercise the logic behind the gesture-driven features end-to-end (the gestures themselves can't
    /// be driven by synthetic events). Writes PASS/FAIL to /tmp/melon-selftest.txt.
    private func runSelfTest() {
        var results: [String] = []
        func check(_ name: String, _ pass: Bool, _ detail: String = "") {
            results.append("\(pass ? "PASS" : "FAIL")  \(name)\(detail.isEmpty ? "" : "  — \(detail)")")
        }
        let t2 = browser.newTab(url: URL(string: "https://example.com/"))
        let t3 = browser.newTab(url: URL(string: "https://example.org/"))

        // Move a tab to the END of the list (the drag-to-end logic).
        let beforeIDs = browser.visibleTabs.filter { !$0.pinned }.map { $0.id }
        if let first = beforeIDs.first {
            browser.moveTab(first, before: nil)
            let afterIDs = browser.visibleTabs.filter { !$0.pinned }.map { $0.id }
            check("move-to-end", afterIDs.last == first, "moved first→last")
        } else { check("move-to-end", false, "no tabs") }

        // Drag-a-tab-onto-the-page split (the splitWithTab logic).
        browser.splitWithTab(t2, onLeft: false)
        check("drag-to-split", browser.paneOrder.count == 2, "panes=\(browser.paneOrder.count)")
        if browser.paneOrder.count >= 2 { browser.toggleSplit() }   // collapse

        // Pin a tab — must report pinned (and stay pinned across navigation via the apply() merge).
        browser.togglePin(t3)
        check("pin", browser.visibleTabs.first { $0.id == t3 }?.pinned == true, "pinned set")

        // Context-menu View Source → opens a view-source: tab.
        let nVS = browser.tabs.count
        handleContextAction("view-source", "https://example.com/")
        check("ctx-view-source", browser.tabs.count > nVS && browser.tabs.contains { $0.url.hasPrefix("view-source:") },
              "tabs \(nVS)→\(browser.tabs.count)")

        // Context-menu Open-in-New-Tab.
        let nOT = browser.tabs.count
        handleContextAction("open-tab", "https://example.net/")
        check("ctx-open-tab", browser.tabs.count > nOT, "tabs \(nOT)→\(browser.tabs.count)")

        // Context-menu Print (runs the ⌘P path; just confirm no crash).
        handleContextAction("print", "")
        check("ctx-print", true, "invoked")

        let report = results.joined(separator: "\n")
        try? report.write(toFile: "/tmp/melon-selftest.txt", atomically: true, encoding: .utf8)
        NSLog("[Melon][selftest]\n%@", report)
    }

    @objc func toggleSidebarCommand(_ sender: Any?) { toggleSidebar() }

    // MARK: - Sidebar hide / floating (Arc auto-hide)

    /// The three states the toggle cycles through. `rail` (the sidebar gone, its Spaces column kept) exists only with
    /// the Space switcher on the left; otherwise the toggle goes between `shown` and `hidden`.
    enum SidebarState: String { case shown, rail, hidden }
    private(set) var sidebarState: SidebarState = .shown
    /// The sidebar isn't docked: it floats in from the window's left edge instead.
    private var sidebarHidden: Bool { sidebarState != .shown }
    private var floatOverlay: NSView?
    /// The width the floating sidebar is shown at: the docked sidebar's, as it was when hidden or as dragged since.
    private var floatWidth: CGFloat = 240
    private var floatHost: NSView?
    private var floatAnimation: Timer?
    private var edgeReveal: NSView?
    /// The docked sidebar is sliding between two of its states.
    private var sidebarAnimation: Timer?
    private var sidebarAnimationEnd: (() -> Void)?
    private var sidebarSlide: SidebarSlideView? { sidebarItem?.viewController.view as? SidebarSlideView }
    private var showSidebarBtn: NSHostingView<ShowSidebarButton>?
    /// Whether this window is (or is going) full screen, for the sidebar's toggle placement.
    let chromeState = WindowChromeState()
    /// The tabs' column, plus the Spaces column when it is beside it.
    private var sidebarMinWidth: CGFloat { SidebarView.columnMinWidth + (railAvailable ? ChromeMetrics.railWidth : 0) }
    private static let sidebarMaxWidth: CGFloat = 320
    static let sidebarStateKey = "melon.sidebarState"

    private var railAvailable: Bool { !isPrivate && Theme.look.switcherPosition == .left }

    /// Where the Show Sidebar button goes: 10pt past the zoom button, wherever AppKit put it. Full screen has no
    /// traffic lights, so it goes where the sidebar's own toggle sits, at the left edge.
    private var showSidebarButtonX: CGFloat {
        if chromeState.fullScreen { return SidebarView.fullScreenToggleX(rail: railAvailable) }
        guard let zoom = window?.standardWindowButton(.zoomButton) else { return 80 }
        let zoomEnd = L10n.isRightToLeft ? (zoom.superview?.bounds.width ?? 0) - zoom.frame.minX : zoom.frame.maxX
        return zoomEnd + 10
    }

    /// The window side the sidebar is on: a frame `inset` from that side (the right one in a right-to-left language).
    private func fromSidebarEdge(_ inset: CGFloat, width: CGFloat, in container: CGFloat) -> CGFloat {
        L10n.isRightToLeft ? container - inset - width : inset
    }

    /// Full screen hides the traffic lights: move the Show Sidebar button (and what clears it) to the left edge.
    private func setFullScreenChrome(_ on: Bool) {
        guard chromeState.fullScreen != on else { return }
        chromeState.fullScreen = on
        placeHiddenSidebarChrome()
    }

    /// Put the Show Sidebar button where it belongs and have the pane headers stand clear of it.
    private func placeHiddenSidebarChrome() {
        let x = showSidebarButtonX
        browser.chromeInset.sidebarHidden = sidebarHidden
        browser.chromeInset.toggleEnd = sidebarHidden ? x + ChromeMetrics.sidebarButton : 0
        if let btn = showSidebarBtn {
            let across = window?.contentView?.bounds.width ?? 0
            btn.setFrameOrigin(NSPoint(x: fromSidebarEdge(x, width: btn.frame.width, in: across), y: btn.frame.minY))
            btn.rootView.label = sidebarState == .rail ? L10n.t("Hide Spaces") : L10n.t("Show Sidebar")
        }
        NotificationCenter.default.post(name: .melonChromeLayoutChanged, object: nil)
    }

    /// Settings ▸ Language changed: the sidebar may have changed sides, and the pages have to read the language again.
    func languageChanged(previous: [String: Any]) {
        hideFloatingSidebar(animated: false)
        removeHiddenSidebarChrome()
        // The window buttons first: a hidden sidebar's button and the top bar's inset are measured from them.
        window?.layoutIfNeeded()
        placeTrafficLights()
        setSidebarState(sidebarState, persist: false, animated: false)
        splitVC.splitView.adjustSubviews()
        placeTrafficLights()
        DispatchQueue.main.async { [weak self] in self?.placeTrafficLights(); self?.placeHiddenSidebarChrome() }
        browser.languageChanged(previous: previous)
    }

    /// A tab's sidebar menu, for a right-click on its pane header.
    private func paneHeaderMenu(_ id: UUID) -> AnyView { AnyView(makeSidebarRoot().headerMenu(id)) }

    private func makeSidebarRoot(floating: Bool = false) -> SidebarView {
        SidebarView(
            browser: browser, model: model,
            openCommandBar: { [weak self] mode in self?.showCommandBar(mode) },
            onNewSpace: { [weak self] in self?.promptNewSpace() },
            // The floating sidebar's own toggle pins it.
            onToggleSidebar: { [weak self] in floating ? self?.showSidebarPinned() : self?.toggleSidebar() },
            floating: floating,
            chrome: chromeState
        )
    }

    /// The toggle (button, shortcut, menu): shown → Spaces column only → nothing → shown.
    private func toggleSidebar() {
        switch sidebarState {
        // Dragged shut by its divider: bring it back rather than stepping on.
        case .shown where sidebarItem.isCollapsed: setSidebarState(.shown)
        case .shown: setSidebarState(railAvailable ? .rail : .hidden)
        case .rail: setSidebarState(.hidden)
        case .hidden: setSidebarState(.shown)
        }
    }

    private func hideSidebarToFloat() { setSidebarState(.hidden) }
    private func showSidebarPinned() { setSidebarState(.shown) }

    /// `persist`: remember it for the next launch and new windows (not for a private window or a one-off blank one).
    func setSidebarState(_ state: SidebarState, persist: Bool = true, animated: Bool = true) {
        guard let cv = window?.contentView else { return }
        let state = state == .rail && !railAvailable ? .hidden : state
        let was = sidebarState
        finishSidebarAnimation()
        // Where the sidebar's edge is now; pinned from the floating one, it carries on from that one's edge.
        var from = sidebarItem.isCollapsed ? 0 : sidebarItem.viewController.view.frame.width
        if was == .shown, from >= sidebarMinWidth, from <= sidebarItem.maximumThickness { floatWidth = from }
        if state == .shown, let float = floatOverlay { from = float.frame.width }
        sidebarState = state
        if persist, !isPrivate { AppDefaults.store.set(state.rawValue, forKey: Self.sidebarStateKey) }
        hideFloatingSidebar(animated: false)
        edgeReveal?.removeFromSuperview(); edgeReveal = nil

        if state == .shown {
            removeHiddenSidebarChrome()
            chromeState.railOnly = false
            placeHiddenSidebarChrome()
        }
        let target: CGFloat = state == .shown ? max(floatWidth, sidebarMinWidth) : state == .rail ? ChromeMetrics.railWidth : 0
        // Between the whole sidebar and its Spaces the column stays put and the tabs are uncovered or covered; to or
        // from nothing the sidebar slides past the window's edge.
        let slidesOut = state == .hidden || was == .hidden
        let layoutWidth = slidesOut ? max(state == .hidden ? from : target, ChromeMetrics.railWidth) : max(target, from)
        if !slidesOut { chromeState.railOnly = false }
        if state == .hidden { chromeState.railOnly = was == .rail }
        if was == .hidden { chromeState.railOnly = state == .rail }

        let settle: () -> Void = { [weak self] in
            guard let self else { return }
            self.sidebarSlide?.hold(nil)
            self.chromeState.railOnly = state == .rail
            self.sidebarItem.minimumThickness = NSSplitViewItem.unspecifiedDimension
            self.sidebarItem.maximumThickness = state == .rail ? ChromeMetrics.railWidth : Self.sidebarMaxWidth
            self.sidebarItem.minimumThickness = state == .rail ? ChromeMetrics.railWidth : self.sidebarMinWidth
            self.sidebarItem.canCollapse = state != .rail
            self.sidebarItem.isCollapsed = state == .hidden
            if state != .hidden { self.splitVC.splitView.setPosition(target, ofDividerAt: 0) }
        }
        if animated, abs(target - from) > 1, window?.isVisible == true, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            sidebarSlide?.hold(layoutWidth, trailing: slidesOut)
            sidebarItem.minimumThickness = NSSplitViewItem.unspecifiedDimension
            sidebarItem.maximumThickness = Self.sidebarMaxWidth
            sidebarItem.canCollapse = false
            sidebarItem.isCollapsed = false
            splitVC.splitView.setPosition(from, ofDividerAt: 0)
            sidebarAnimationEnd = settle
            sidebarAnimation = Self.animateWidth(from: from, to: target, duration: 0.22) { [weak self] width, t in
                    guard let self else { return }
                    self.splitVC.splitView.setPosition(width, ofDividerAt: 0)
                    if t >= 1 { self.finishSidebarAnimation() }
            }
        } else {
            settle()
        }
        guard state != .shown else { return }

        // Reaching for the Spaces column, or for the window's edge when nothing is there, brings the sidebar out.
        let edgeWidth = state == .rail ? ChromeMetrics.railWidth : 6
        let edge = EdgeHoverView(frame: NSRect(x: fromSidebarEdge(0, width: edgeWidth, in: cv.bounds.width), y: 0, width: edgeWidth,
                                              height: cv.bounds.height - (state == .rail ? Theme.chromeCenterY * 2 : 0)))
        edge.autoresizingMask = L10n.isRightToLeft ? [.height, .minXMargin] : [.height]
        edge.onEnter = { [weak self] in self?.revealFloatingSidebar() }
        cv.addSubview(edge)
        edgeReveal = edge
        if showSidebarBtn == nil {
            // The same control the sidebar shows, one gap past the zoom button, on the line the traffic lights sit on.
            let btn = NSHostingView(rootView: ShowSidebarButton(accentHex: lastAccentHex.flatMap { $0 }) { [weak self] in self?.toggleSidebar() })
            let side = ChromeMetrics.sidebarButton
            btn.frame = NSRect(x: fromSidebarEdge(showSidebarButtonX, width: side, in: cv.bounds.width),
                               y: cv.bounds.height - Theme.chromeCenterY - side / 2, width: side, height: side)
            btn.autoresizingMask = L10n.isRightToLeft ? [.minYMargin, .minXMargin] : [.minYMargin]
            cv.addSubview(btn)
            showSidebarBtn = btn
        }
        placeHiddenSidebarChrome()
    }

    /// Steps a width frame by frame: AppKit's own animation left a resized view's layers at their old width.
    private static func animateWidth(from: CGFloat, to: CGFloat, duration: Double,
                                     step: @escaping @MainActor (CGFloat, Double) -> Void) -> Timer {
        let began = CACurrentMediaTime()
        let timer = Timer(timeInterval: 1.0 / 120, repeats: true) { timer in
            MainActor.assumeIsolated {
                let t = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 1 : min(1, (CACurrentMediaTime() - began) / duration)
                if t >= 1 { timer.invalidate() }
                step(from + (to - from) * (t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2), t)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }

    private func finishSidebarAnimation() {
        sidebarAnimation?.invalidate(); sidebarAnimation = nil
        let end = sidebarAnimationEnd
        sidebarAnimationEnd = nil
        end?()
    }

    private func runSidebarStatesTest(_ dir: String) {
        let start = Double(ProcessInfo.processInfo.environment["MELON_TEST_DELAY"] ?? "") ?? 12
        var steps: [(String, () -> Void)] = []
        for full in [false, true] {
            let tag = full ? "full" : "window"
            steps.append(("", { [weak self] in self?.setFullScreenChrome(full); self?.setSidebarState(.shown, persist: false) }))
            for i in 0..<3 {
                steps.append(("\(tag)-\(i)", {}))
                steps.append(("", { [weak self] in self?.toggleSidebar() }))
            }
            steps.append(("", { [weak self] in self?.toggleSidebar(); self?.revealFloatingSidebar() }))
            steps.append(("\(tag)-float", { [weak self] in self?.hideFloatingSidebar() }))
        }
        steps.append(("", { [weak self] in self?.setFullScreenChrome(false); self?.browser.toggleSplit() }))
        steps.append(("", { [weak self] in self?.setSidebarState(.hidden, persist: false) }))
        steps.append(("split-hidden", { [weak self] in self?.setSidebarState(.rail, persist: false) }))
        steps.append(("split-rail", { [weak self] in self?.setSidebarState(.shown, persist: false) }))
        steps.append(("split-shown", { [weak self] in self?.toggleSidebar() }))
        for (i, step) in steps.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + start + Double(i) * 1.5) { [weak self] in
                guard let self else { return }
                if !step.0.isEmpty {
                    NSLog("[Melon] sidebar-states %@: %@ width %.0f collapsed %d", step.0, self.sidebarState.rawValue,
                          self.sidebarItem.viewController.view.frame.width, self.sidebarItem.isCollapsed ? 1 : 0)
                    WindowCapture.capture(to: "\(dir)/\(step.0).png")
                }
                step.1()
            }
        }
    }

    private func removeHiddenSidebarChrome() {
        edgeReveal?.removeFromSuperview(); edgeReveal = nil
        showSidebarBtn?.removeFromSuperview(); showSidebarBtn = nil
    }

    private func revealFloatingSidebar() {
        guard sidebarHidden, floatOverlay == nil, let cv = window?.contentView else { return }
        // The revealed floating sidebar shows its OWN toggle (which pins it), so hide the persistent
        // "Show Sidebar" button while it's open — otherwise two identical buttons appear.
        showSidebarBtn?.isHidden = true
        let width = max(floatWidth, sidebarMinWidth)
        // With the Spaces column showing, the floating sidebar grows out of it: the column stays where it is and the
        // panel widens to uncover the tabs. With nothing showing it slides in from the window's edge.
        let grows = sidebarState == .rail
        let rtl = L10n.isRightToLeft
        let startWidth = grows ? ChromeMetrics.railWidth : width
        let container = FloatHoverView(frame: NSRect(x: fromSidebarEdge(grows ? 0 : -width, width: startWidth, in: cv.bounds.width), y: 0,
                                                     width: startWidth, height: cv.bounds.height))
        container.assumesInside = grows
        container.autoresizingMask = rtl ? [.height, .minXMargin] : [.height]
        container.wantsLayer = true
        // The shadow lives on the container; the clip inside it shapes the surface. Only the right corners are
        // rounded: the left edge sits on the window's edge, whose own corners round it in a window and which is
        // the screen's straight edge in full screen.
        let light = Theme.look.background.isLight
        container.layer?.shadowColor = NSColor.black.cgColor
        container.layer?.shadowOpacity = light ? 0.18 : 0.45; container.layer?.shadowRadius = 18
        container.layer?.shadowOffset = NSSize(width: rtl ? -6 : 6, height: 0)
        let clip = NSView(frame: container.bounds)
        clip.autoresizingMask = [.width, .height]
        clip.wantsLayer = true
        clip.layer?.cornerRadius = 12
        clip.layer?.cornerCurve = .continuous
        clip.layer?.maskedCorners = rtl ? [.layerMinXMinYCorner, .layerMinXMaxYCorner] : [.layerMaxXMinYCorner, .layerMaxXMaxYCorner]
        clip.layer?.masksToBounds = true
        clip.layer?.borderWidth = 0.5
        clip.layer?.borderColor = (light ? NSColor.black.withAlphaComponent(0.08) : NSColor.white.withAlphaComponent(0.12)).cgColor
        container.addSubview(clip)
        // The Space's own surface, as behind the docked sidebar: its flat color and grain, or glass. A see-through
        // window's glass would show the page through, so the float always stays readable over it.
        // Grown from the column it is the window's own frame under it, gradient and grain lined up.
        let surface = ChromeBackgroundView(frame: grows ? cv.bounds : clip.bounds)
        surface.autoresizingMask = [.width, .height]
        if grows && rtl {   // lined up with the window's frame, which the float is now at the right end of
            surface.frame.origin.x = clip.bounds.width - surface.frame.width
            surface.autoresizingMask = [.minXMargin, .height]
        }
        surface.blurWithinWindow()
        surface.apply(hex: Theme.look.accentHex, hex2: Theme.look.accent2Hex, background: Theme.look.background, animated: false)
        clip.addSubview(surface)
        let host = NSHostingView(rootView: makeSidebarRoot(floating: true))
        host.sizingOptions = []
        host.frame = NSRect(x: 0, y: 0, width: width, height: clip.bounds.height); host.autoresizingMask = [.height]
        clip.addSubview(host)
        floatHost = host
        addFloatResizeHandle(to: container, above: clip)
        container.onExit = { [weak self] in self?.hideFloatingSidebar() }
        cv.addSubview(container, positioned: .above, relativeTo: edgeReveal)
        floatOverlay = container
        if grows {
            floatAnimation = Self.animateWidth(from: ChromeMetrics.railWidth, to: width, duration: 0.18) { [weak container] w, _ in
                guard let container else { return }
                Self.setFloatWidth(container, w)
            }
        } else {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.18; ctx.allowsImplicitAnimation = true
                container.animator().setFrameOrigin(NSPoint(x: fromSidebarEdge(0, width: width, in: cv.bounds.width), y: 0))
            }
        }
    }
    /// The floating sidebar's right edge drags its width, within the docked sidebar's limits; the width is the one the
    /// sidebar has when pinned again.
    private func addFloatResizeHandle(to container: FloatHoverView, above clip: NSView) {
        let rtl = L10n.isRightToLeft
        let handle = DividerView(frame: NSRect(x: rtl ? 0 : container.bounds.width - 6, y: 0, width: 6, height: container.bounds.height))
        handle.autoresizingMask = rtl ? [.maxXMargin, .height] : [.minXMargin, .height]
        handle.axis = .horizontal
        handle.label = L10n.t("Resize sidebar")
        // The pointer's own position, which may run past the limits: the edge follows it again once it is back.
        var wanted: CGFloat?
        handle.onDrag = { [weak self, weak container] dx in
            guard let self, let container else { return }
            container.resizing = true
            let raw = (wanted ?? container.frame.width) + (rtl ? -dx : dx)
            wanted = raw
            self.floatWidth = min(max(raw, self.sidebarMinWidth), max(Self.sidebarMaxWidth, self.sidebarMinWidth))
            Self.setFloatWidth(container, self.floatWidth)
            if let host = self.floatHost { host.setFrameSize(NSSize(width: self.floatWidth, height: host.frame.height)) }
        }
        handle.onDragEnded = { [weak self, weak container] in
            wanted = nil
            guard let self, let container else { return }
            container.resizing = false
            if !self.isPrivate { AppDefaults.store.set(Double(self.floatWidth), forKey: Self.sidebarWidthKey) }
            // Let go beside the sidebar: the pointer is no longer on it.
            guard let window = container.window else { return }
            let at = container.convert(window.mouseLocationOutsideOfEventStream, from: nil)
            if !container.bounds.contains(at) { self.hideFloatingSidebar() }
        }
        container.addSubview(handle, positioned: .above, relativeTo: clip)
    }

    private func hideFloatingSidebar(animated: Bool = true) {
        // Restore the persistent "Show Sidebar" button (hidden while the float was revealed).
        showSidebarBtn?.isHidden = false
        guard let c = floatOverlay else { return }
        floatOverlay = nil
        floatHost = nil
        floatAnimation?.invalidate(); floatAnimation = nil
        guard animated else { return c.removeFromSuperview() }
        if sidebarState == .rail {
            // Back into the column it grew from. A float revealed meanwhile has its own timer.
            _ = Self.animateWidth(from: c.frame.width, to: ChromeMetrics.railWidth, duration: 0.15) { w, t in
                Self.setFloatWidth(c, w)
                if t >= 1 { c.removeFromSuperview() }
            }
        } else {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.15
                c.animator().setFrameOrigin(NSPoint(x: L10n.isRightToLeft ? c.superview?.bounds.width ?? 0 : -c.frame.width, y: 0))
            }, completionHandler: { c.removeFromSuperview() })
        }
    }

    /// The floating sidebar at width `w`, staying against its side of the window.
    private static func setFloatWidth(_ float: NSView, _ w: CGFloat) {
        let right = float.frame.maxX
        float.setFrameSize(NSSize(width: w, height: float.frame.height))
        if L10n.isRightToLeft { float.setFrameOrigin(NSPoint(x: right - w, y: float.frame.minY)) }
    }

    private var lastAccentHex: String??   // double-optional: outer = "have we set it", inner = the value

    /// Paint the active Space's chrome: the shared background view behind every region, plus the window background (which
    /// shows under the title bar). When `animated`, the background cross-fades (Arc's smooth Space switch).
    private func applyFrameColor(_ accentHex: String?, hex2: String?? = nil, background: String?? = nil, animated: Bool = false) {
        let p = Prefs.shared
        let space = isPrivate ? nil : model.spaces.first { $0.id == model.activeSpaceId }
        // A live preview from the Space editor passes its own values; otherwise they come from the Space.
        let bg = isPrivate ? SpaceBackground(style: .flat, tone: .dark) : p.effectiveBackground(space: background ?? space?.background)
        let second = isPrivate || bg.style == .glass ? nil : (hex2 ?? space?.accent2)
        let toneChanged = Theme.look.background.isLight != bg.isLight
        // Ink (black or white) depends on the whole visible frame: Glass's see-through and the color, not only the tone.
        // Views that already drew under the old look (tool glyphs, recolored favicons) only redraw on a refresh.
        let lookChanged = Theme.look.background != bg || Theme.look.accentHex != accentHex || Theme.look.accent2Hex != second
        Theme.look.background = bg
        Theme.look.accentHex = accentHex
        Theme.look.accent2Hex = second
        Theme.look.isPrivate = isPrivate
        // A see-through window must stop being opaque before the blur shows; going back to opaque waits until the
        // background has finished fading over the blur (an opaque window can't show it mid-fade).
        if bg.isTranslucent {
            window?.isOpaque = false
            window?.backgroundColor = .clear
        }
        // Native menus and sheets opened from this window match its chrome rather than the system setting.
        window?.appearance = NSAppearance(named: bg.isLight ? .aqua : .darkAqua)
        showSidebarBtn?.rootView.accentHex = accentHex
        chromeBackground?.apply(hex: accentHex, hex2: second, background: bg, animated: animated && !A11y.reduceMotion) { [weak self] in
            guard !bg.isTranslucent else { return }
            self?.window?.isOpaque = true
            self?.window?.backgroundColor = Theme.nsFrame(accentHex)
        }
        // SwiftUI can't see Theme.look change on its own: a row drawn before this (a Space switch renders the sidebar
        // first, launch draws with the default look) would keep the wrong ink until something else redrew it.
        if toneChanged || lookChanged { A11yState.shared.refresh() }
        if toneChanged { browser.pushToolTheme() }
        placeTrafficLights()
    }

    /// Centers the traffic lights on the line the sidebar toggle and pane headers share. AppKit re-lays them out on
    /// resize and full screen, so this runs again from the window delegate.
    ///
    /// Full screen keeps the system's title bar: AppKit moves it into its own reveal window there, so it is left alone
    /// in full screen, while going in or out (a resize mid-transition no longer reshapes it), and whenever it isn't in
    /// this window.
    private func placeTrafficLights() {
        guard let w = window, !w.styleMask.contains(.fullScreen), !fullScreenTransition,
              let close = w.standardWindowButton(.closeButton), let mini = w.standardWindowButton(.miniaturizeButton),
              let zoom = w.standardWindowButton(.zoomButton), let bar = close.superview?.superview else { return }
        guard bar.window === w else {
            NSLog("[Melon] title bar left alone: it is in %@", bar.window.map { "\(type(of: $0))" } ?? "no window")
            return
        }
        let barHeight = Theme.chromeCenterY * 2
        var f = bar.frame
        f.size.height = barHeight
        f.origin.y = w.frame.height - barHeight
        if bar.frame != f { bar.frame = f }
        let step = mini.frame.minX - close.frame.minX
        // Right to left they sit over the sidebar at the right, close outermost. AppKit already orders them that way
        // when the whole system is right to left.
        for (i, b) in [close, mini, zoom].enumerated() {
            let inset = Theme.chromeLeading + CGFloat(i) * abs(step)
            let x = fromSidebarEdge(inset, width: b.frame.width, in: bar.bounds.width)
            b.setFrameOrigin(NSPoint(x: x, y: (barHeight - b.frame.height) / 2))
        }
    }
    /// Dev (`--melon-test-spacekeys`): two more Spaces, then ⌥⌘→/⌥⌘←, ⌃1…⌃9 and ⌥⌘↓/⇧⌘] through the shortcut path,
    /// logging the Space (and tab) after each key.
    func runSpaceKeysTest() {
        func log(_ line: String) {
            NSLog("[Melon] spacekeys %@", line)
            if let out = Self.argValue("--melon-test-out"), let h = FileHandle(forWritingAtPath: out) ?? {
                FileManager.default.createFile(atPath: out, contents: nil); return FileHandle(forWritingAtPath: out) }() {
                h.seekToEndOfFile(); h.write(Data((line + "\n").utf8)); try? h.close()
            }
        }
        func name() -> String { model.spaces.first { $0.id == model.activeSpaceId }?.name ?? "?" }
        func press(_ label: String, _ chars: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags) -> (Double, () -> Void) {
            (1.0, { [weak self] in
                guard let self else { return }
                let handled = self.handleShortcut(self.keyEvent(chars, code, flags))
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    let pool = self.browser.visibleTabs.map { String($0.id.uuidString.prefix(4)) + ":" + $0.title.prefix(8) }
                    log("\(label) handled=\(handled) space=\(name()) tab=\(self.browser.activeTabId.map { String($0.uuidString.prefix(4)) } ?? "-") pool=\(pool)")
                }
            })
        }
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!), right = String(UnicodeScalar(NSRightArrowFunctionKey)!)
        let down = String(UnicodeScalar(NSDownArrowFunctionKey)!)
        sequence([
            (0, { [weak self] in
                self?.model.createSpace(name: "Work", folder: nil, icon: "💼", accent: "#5B8DEF")
                self?.model.createSpace(name: "Code", folder: nil, icon: "🧑‍💻", accent: "#E5734A")
            }),
            (3, { [weak self] in
                guard let self else { return }
                log("spaces=\(self.model.spaces.map(\.name)) start=\(name())")
                if let first = self.model.spaces.first?.id { self.switchToSpace(first) }
                self.browser.newTab(url: URL(string: "https://example.com/"))
                self.browser.newTab(url: URL(string: "https://example.net/"))
            }),
            press("opt-cmd-right", right, 124, [.command, .option, .function, .numericPad]),
            press("opt-cmd-right", right, 124, [.command, .option, .function, .numericPad]),
            press("opt-cmd-right(end)", right, 124, [.command, .option, .function, .numericPad]),
            press("opt-cmd-left", left, 123, [.command, .option, .function, .numericPad]),
            press("ctrl-1", "1", 18, [.control]),
            press("ctrl-9", "9", 25, [.control]),
            press("ctrl-2", "2", 19, [.control]),
            press("ctrl-1", "1", 18, [.control]),
            press("opt-cmd-down", down, 125, [.command, .option, .function, .numericPad]),
            press("shift-cmd-]", "]", 30, [.command, .shift]),
            press("shift-cmd-[", "[", 33, [.command, .shift]),
            (1.5, { [weak self] in
                guard let self, let w = self.window, let out = Self.argValue("--melon-test-shot") else { return }
                if let img = CGWindowListCreateImage(.null, .optionIncludingWindow, CGWindowID(w.windowNumber), [.boundsIgnoreFraming, .bestResolution]) {
                    try? NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: out))
                }
                log("done")
            }),
        ])
    }

    /// Dev (`--melon-test-video-fullscreen`): page full screen in and out, from a normal window then from a full screen one.
    private func runVideoFullScreenTest() {
        func state(_ when: String) {
            let line = "video-fullscreen test \(when): window fullScreen=\(window?.styleMask.contains(.fullScreen) == true ? 1 : 0)\n"
            NSLog("[Melon] %@", line)
            if let out = Self.argValue("--melon-test-out"), let h = FileHandle(forWritingAtPath: out) ?? {
                FileManager.default.createFile(atPath: out, contents: nil); return FileHandle(forWritingAtPath: out) }() {
                h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close()
            }
        }
        func page(_ js: String, gesture: Bool) {
            guard let id = browser.activeTabId, let host = browser.host(for: id) else { return }
            if gesture { host.evaluateJSWithGesture(js) { _ in } } else { host.evaluateJS(js) { _ in } }
        }
        let enter = "document.documentElement.requestFullscreen().then(()=>({ok:1}),e=>({err:String(e)}))"
        let exit = "document.exitFullscreen().then(()=>({ok:1}),e=>({err:String(e)}))"
        func step(_ after: Double, _ f: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + after, execute: f) }
        state("A start")
        page(enter, gesture: true)
        step(3) { state("A page full screen (expect 1)"); page(exit, gesture: false)
            step(3) { state("A page left (expect 0)")
                // Closing the tab that is full screen must end it (--melon-test-fullscreen-close).
                if CommandLine.arguments.contains("--melon-test-fullscreen-close") {
                    page(enter, gesture: true)
                    step(3) { state("C page full screen (expect 1)")
                        if let id = self.browser.activeTabId { self.browser.closeTab(id, force: true) }
                        step(3) { state("C tab closed (expect 0)") }
                    }
                    return
                }
                self.window?.toggleFullScreen(nil)
                step(3) { state("B window full screen (expect 1)"); page(enter, gesture: true)
                    step(3) { state("B page full screen (expect 1)"); page(exit, gesture: false)
                        step(3) { state("B page left (expect 1)") }
                    }
                }
            }
        }
    }
    /// Dev (`--melon-test-fullscreen`): full screen in and out, logging where the title bar is at each step.
    private func runFullScreenTest() {
        func dump(_ when: String) {
            guard let w = window else { return }
            var lines = ["[Melon] fullscreen test \(when): window \(w.frame) fullScreen=\(w.styleMask.contains(.fullScreen)) "
                         + "presentation=\(NSApp.currentSystemPresentationOptions.rawValue)"]
            if let close = w.standardWindowButton(.closeButton) {
                var v: NSView? = close
                while let c = v { lines.append("  \(type(of: c)) \(c.frame) window=\(c.window.map { "\(type(of: $0))#\($0.windowNumber)" } ?? "nil")"); v = c.superview }
            }
            for x in NSApp.windows where x.isVisible {
                lines.append("  win \(type(of: x))#\(x.windowNumber) \(x.frame) level=\(x.level.rawValue) alpha=\(x.alphaValue)")
            }
            NSLog("%@", lines.joined(separator: "\n"))
        }
        dump("before")
        window?.toggleFullScreen(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            dump("in")
            // A resize while in full screen (the sidebar toggling, a split), as happens in normal use.
            self?.placeTrafficLights()
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                dump("in, later")
                // The sidebar hidden in full screen: its Show Sidebar button sits at the left edge.
                self?.hideSidebarToFloat()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.revealFloatingSidebar() }
                DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                    self?.hideFloatingSidebar()
                    NSLog("[Melon] fullscreen test: sidebar hidden, show button x=%.0f", self?.showSidebarBtn?.frame.minX ?? -1)
                    self?.showSidebarPinned()
                    self?.window?.toggleFullScreen(nil)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { dump("after") }
                }
            }
        }
    }

    /// Between willEnter and didEnter, willExit and didExit (or a failed transition): the title bar is AppKit's.
    private var fullScreenTransition = false

    func windowWillEnterFullScreen(_ notification: Notification) { fullScreenTransition = true; setFullScreenChrome(true) }
    func windowDidEnterFullScreen(_ notification: Notification) { fullScreenTransition = false }
    func windowDidFailToEnterFullScreen(_ window: NSWindow) { fullScreenTransition = false; setFullScreenChrome(false); placeTrafficLights() }
    func windowWillExitFullScreen(_ notification: Notification) { fullScreenTransition = true; setFullScreenChrome(false) }
    func windowDidFailToExitFullScreen(_ window: NSWindow) { fullScreenTransition = false; setFullScreenChrome(true) }
    func windowDidResize(_ notification: Notification) {
        if fullScreenTransition, let w = window, !w.styleMask.contains(.fullScreen),
           CommandLine.arguments.contains("--melon-test-fullscreen") {
            let bar = w.standardWindowButton(.closeButton)?.superview?.superview
            NSLog("[Melon] fullscreen test: resize while leaving full screen, title bar in %@", bar?.window.map { "\(type(of: $0))" } ?? "none")
        }
        placeTrafficLights()
    }
    func windowDidExitFullScreen(_ notification: Notification) { fullScreenTransition = false; placeTrafficLights() }

    /// Theme.look is shared, so the window coming forward puts its own look back.
    func windowDidBecomeKey(_ notification: Notification) {
        guard Self.all.count > 1 else { return }
        // Windows showing one Space share its Chromium tab strip: the tab this window shows becomes the strip's active
        // one again (chrome.tabs `active`, and Chrome then lets its permission requests through).
        browser.syncEngineActiveTab()
        applyFrameColor(lastAccentHex.flatMap { $0 })
        A11yState.shared.refresh()
    }

    /// Set once this window's pages agreed to close, so quitting right after doesn't ask them again.
    private(set) var pagesAgreedToClose = false

    /// Closing a window asks its pages first (beforeunload), like closing each tab would.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if pagesAgreedToClose { return true }
        var answer: Bool?
        PageCloser.ask(browser.loadedPages) { [weak self] ok in
            guard let self else { return }
            if answer == nil { answer = ok; return }   // answered at once: windowShouldClose returns it below
            guard ok else { return }
            self.pagesAgreedToClose = true
            sender.close()
        }
        if answer == nil { answer = false; return false }   // still waiting: the close finishes when they agree
        pagesAgreedToClose = answer == true
        return answer == true
    }

    func windowWillClose(_ notification: Notification) {
        guard role != .primary else { return }
        browser.tearDownForWindowClose()
        // Released on the next turn: the close is still using this controller's window.
        DispatchQueue.main.async { [self] in AppDelegate.extraWindows.removeAll { $0 === self } }
    }

    private var a11yObserver: NSObjectProtocol?
    @objc private func appearanceChanged() {
        applyAppearance()
        // The switcher moved off the left edge: there is no column to keep.
        if sidebarState == .rail, !railAvailable { setSidebarState(.hidden) }
        // The page margin or the switcher's place may have changed, and the sidebar's widths follow them.
        else if sidebarState == .rail { setSidebarState(.rail, persist: false, animated: false) }
        else if sidebarHidden { placeHiddenSidebarChrome() }
        else if sidebarAnimation == nil {
            sidebarItem.minimumThickness = sidebarMinWidth
            // Raising the minimum doesn't move the divider: widen a sidebar that is now too narrow for its content.
            if sidebarItem.viewController.view.frame.width < sidebarMinWidth {
                splitVC.splitView.setPosition(sidebarMinWidth, ofDividerAt: 0)
            }
        }
    }

    /// Apply the browser-wide appearance (noise vs glass) + per-mode intensity from Prefs to the chrome.
    private func applyAppearance() {
        applyFrameColor(lastAccentHex.flatMap { $0 })   // re-apply so the window bg / background match the mode
        A11yState.shared.refresh()                      // SwiftUI chrome re-reads Theme.look
        NotificationCenter.default.post(name: .melonChromeLayoutChanged, object: nil)
        browser.pushToolTheme()
    }

    /// Recompute the frame tint from the CURRENT active Space — call when the active Space changes OR
    /// when its color is edited (so changing a Space's color updates the whole frame live, not only on
    /// the next Space switch). The FIRST application (and the launch-cached one) is INSTANT — only real
    /// Space switches animate, so the window opens already in the right color with no slate flash/delay.
    // The "zoomed" frame the green button + double-click target. Returning the screen's full visible frame
    // makes -[NSWindow zoom:] a clean maximize⇄restore toggle (without an explicit standard frame, the
    // transparent/full-size-content-view chrome made it only ever maximize).
    func windowWillUseStandardFrame(_ window: NSWindow, defaultFrame newFrame: NSRect) -> NSRect {
        window.screen?.visibleFrame ?? newFrame
    }

    // MARK: - Extension keyboard commands (Bucket A)
    private var extCommandMonitor: Any?
    private var extCommands: [[String: Any]] = []
    /// Match key events against installed extensions' registered shortcuts and fire the command in the
    /// engine (action commands open the popup; named commands dispatch commands.onCommand).
    private func installExtensionCommandMonitor() {
        let refresh = { [weak self] in self?.extCommands = EngineBridge.shared.engine?.extensionCommands?() ?? [] }
        refresh()
        EngineBridge.shared.engine?.observeExtensions { DispatchQueue.main.async { refresh() } }
        extCommandMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            guard let self, !self.extCommands.isEmpty else { return e }
            let chars = e.charactersIgnoringModifiers?.lowercased() ?? ""
            let m = e.modifierFlags
            let cmd = m.contains(.command), ctrl = m.contains(.control), alt = m.contains(.option), shift = m.contains(.shift)
            // Extension commands always carry a Cmd/Ctrl/Alt modifier — never intercept plain typing.
            guard !chars.isEmpty, cmd || ctrl || alt else { return e }
            for c in self.extCommands {
                guard (c["key"] as? String) == chars,
                      (c["cmd"] as? Bool ?? false) == cmd, (c["ctrl"] as? Bool ?? false) == ctrl,
                      (c["alt"] as? Bool ?? false) == alt, (c["shift"] as? Bool ?? false) == shift,
                      let id = c["id"] as? String, let name = c["name"] as? String else { continue }
                guard let activeView = self.browser.activeTabId.flatMap({ self.browser.host(for: $0)?.view }) else { return nil }
                ExtensionPopupWindow.dismiss()
                if let v = EngineBridge.shared.engine?.fireExtensionCommand?(id, name: name, inActiveView: activeView) ?? nil {
                    ExtensionPopupWindow.show(v, anchorScreenPoint: self.browser.activeCardTopRight ?? NSEvent.mouseLocation) {
                        EngineBridge.shared.engine?.dismissExtensionPopup?()
                    }
                }
                return nil   // matched → consume the key
            }
            return e
        }
    }

    /// The Space whose look was painted last (double-optional: outer = "has one been painted").
    private var paintedSpaceId: String??

    private func syncActiveSpaceAccent() {
        guard !isPrivate else { return }
        let space = model.spaces.first { $0.id == model.activeSpaceId }
        if browser.accentHex != space?.accent { browser.accentHex = space?.accent }   // per-pane header tint follows the space
        let animate = (lastAccentHex != nil) && (lastAccentHex! != space?.accent)
        lastAccentHex = .some(space?.accent)
        paintedSpaceId = .some(space?.id)
        applyFrameColor(space?.accent, animated: animate)
        AppDefaults.store.set(space?.accent, forKey: "melon.lastAccentHex")  // cache for next launch
    }

    /// Agent runs shown in this window's panes while it is the key window.
    private func visibleAgentRuns() -> Set<String> {
        guard let w = window, w.isKeyWindow || w.childWindows?.contains(where: \.isKeyWindow) == true else { return [] }
        let shown = browser.paneOrder.isEmpty ? [browser.activeTabId].compactMap { $0 } : browser.paneOrder
        return Set(shown.compactMap { browser.info($0).flatMap { BrowserModel.agentRunId(for: $0.url) } })
    }

    private func bind() {
        // A page's full screen ends with its tab: a closed tab never tells the engine to leave it (its page is gone), and a
        // tab switched away from must not keep the whole window full screen with another page in it.
        Publishers.Merge(browser.$activeTabId.map { _ in () }, browser.$tabs.map { _ in () })
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in
                guard let self, self.htmlFullscreenActive, let id = self.htmlFullscreenTab else { return }
                let closed = !self.browser.tabs.contains { $0.id == id }
                guard closed || self.browser.activeTabId != id else { return }
                if !closed { self.browser.host(for: id)?.evaluateJS("document.fullscreenElement ? document.exitFullscreen() : 0") { _ in } }
                self.exitHTMLFullscreen()
            }
            .store(in: &cancellables)
        // Agent badges: a run whose tab is on screen in the key window is seen; its turn ending there leaves no dot.
        AgentBadges.shared.visibleProviders[ObjectIdentifier(self)] = { [weak self] in self?.visibleAgentRuns() ?? [] }
        Publishers.Merge3(browser.$activeTabId.map { _ in () }, browser.$paneOrder.map { _ in () }, browser.$tabs.map { _ in () })
            .merge(with: NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification, object: window).map { _ in () })
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in
                guard let self else { return }
                AgentBadges.shared.markRunsSeen(self.visibleAgentRuns())
            }
            .store(in: &cancellables)
        // The new Space's look, the moment it is chosen: the sidebar draws the Space in this same turn of the run loop,
        // and a look applied after that drew every row a second time.
        model.activeSpaceDidChange
            .sink { [weak self] in self?.syncActiveSpaceAccent() }
            .store(in: &cancellables)
        // Keep the browser's visible-tab scope + content tint in sync with the active Space (§1.1).
        model.$activeSpaceId
            .receive(on: DispatchQueue.main)
            .sink { [weak self] id in
                // No Space yet (a first launch, before the Core answers): keep the restored tab and the cached colour.
                guard let self, !self.isPrivate, id != nil || !self.model.spaces.isEmpty else { return }
                // Apply the new Space's accent FIRST, then switch the content. The focused-pane border in
                // TabHostView is AppKit and only re-reads browser.accentHex when refreshContent re-lays the
                // panes — which currentSpaceId triggers — so the accent must already be updated by then, or
                // the active pane's outline keeps the previous Space's colour.
                if self.paintedSpaceId != .some(id) { self.syncActiveSpaceAccent() }
                // Writing the same value still announces a change, which drew the whole sidebar again.
                if self.browser.currentSpaceId != id { self.browser.currentSpaceId = id }
                // Extensions are per-Space: point the engine at this Space's profile (same profileId its
                // tabs use) so the toolbar shows only this Space's extensions. The engine notifies the
                // WebExtensionsManager, which re-queries the scoped list.
                let pid = id.flatMap { SpaceProfiles.map[$0] } ?? id ?? "default"
                EngineBridge.shared.engine?.setActiveExtensionProfileId?(pid)
                if self.role == .primary { SyncExtras.shared.extensionsChanged(activeProfile: pid) }   // synced per profile
                // Force EVERY pane's focus-outline to the new accent: a reused pane whose ring/split state
                // didn't change skips updateBorder() in refreshContent, so its outline kept the old color.
                self.browser.hostView?.refreshPaneAccents()
                self.prewarmShell(for: id)
            }
            .store(in: &cancellables)
        // ALSO react to the spaces list changing (e.g. a Space's color edited, or spaces arriving from
        // the Core) so the frame tint stays correct without needing a Space switch.
        model.$spaces
            .receive(on: DispatchQueue.main)
            .sink { [weak self] spaces in
                guard let self, !self.isPrivate else { return }
                self.syncActiveSpaceAccent(); self.browser.hostView?.refreshPaneAccents()
                // A blank tab opened at launch under a cached Space id that no longer exists would belong to no
                // Space (invisible, yet alive): give it to the active one.
                if !spaces.isEmpty { self.browser.adoptBlankOrphans(knownSpaces: Set(spaces.map(\.id))) }
                // One-time import of the legacy Keychain password store into each Space's Chrome login DB.
                PasswordMigration.runIfNeeded(spaces: spaces)
            }
            .store(in: &cancellables)
        // Live colour preview while editing a Space — repaint the frame INSTANTLY (no animation) so it
        // tracks the wheel as the user drags; nil reverts to the saved colour.
        model.$livePreviewAccent
            .receive(on: DispatchQueue.main)
            .sink { [weak self] preview in
                guard let self, !self.isPrivate else { return }
                if let preview, preview.id == self.model.activeSpaceId {
                    self.browser.accentHex = preview.hex
                    self.applyFrameColor(preview.hex, hex2: .some(preview.hex2), background: .some(preview.background), animated: false)
                } else {
                    self.syncActiveSpaceAccent()
                }
            }
            .store(in: &cancellables)
        // (initial frame color already painted from the launch cache in buildUI)

        // target=_blank / window.open from web content → a new Melon tab (a TOOL url → a native tool tab).
        NotificationCenter.default.publisher(for: .melonOpenInNewTab)
            .compactMap { $0.object as? URL }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] url in
                guard let self, Self.frontmost === self else { return }
                if !self.openToolURL(url) { self.browser.newTab(url: url) }
            }
            .store(in: &cancellables)

        // Browser keyboard shortcuts. Melon's NSApplication is Chromium's `BrowserCrApplication`,
        // whose event loop does NOT dispatch NSMenu key-equivalents (menu items fire on click only,
        // verified in-app). So every browser-chrome shortcut is driven from this local key monitor —
        // which DOES fire — returning nil to consume the event so the focused web view doesn't also
        // see it. Text-editing shortcuts (⌘C/V/X/A/Z) are deliberately left to the web view / field.
        installSpaceSwipe()
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged]) { [weak self] event in
            guard let self else { return event }
            // Releasing ⌃ while the ⌃Tab switcher is open commits the highlighted tab (⌘Tab-style). Handled
            // before the key-window guard so it fires even if focus shifted.
            if event.type == .flagsChanged {
                if TabSwitcher.shared.isOpen, !event.modifierFlags.contains(.control) { TabSwitcher.shared.commit() }
                return event
            }
            // Little Melon's and Quick Ask's keys too: their commands act on them (PeekCommands.swift), never on the tab
            // underneath.
            guard self.window?.isKeyWindow == true || self.floatingPageHolds(event.window) else { return event }
            return self.handleShortcut(event) ? nil : event
        }
    }

    /// Map a key event to a browser command. Returns true if handled (event should be consumed).
    private func handleShortcut(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let cmd = mods.contains(.command), shift = mods.contains(.shift)
        let ctrl = mods.contains(.control), opt = mods.contains(.option)
        let key = (event.charactersIgnoringModifiers ?? "").lowercased()

        // While the ⌃Tab switcher is open: Esc cancels, Return commits, ←/→ step the highlight.
        let inPeek = floatingPageHolds(event.window)
        if inPeek, isPeekOwnKey(event) { return false }
        if TabSwitcher.shared.isOpen {
            switch event.keyCode {
            case 53: TabSwitcher.shared.cancel(); return true                    // Esc
            case 36, 76: TabSwitcher.shared.commit(); return true                // Return / Enter
            case 123: TabSwitcher.shared.step(-1, browser: browser); return true // ←
            case 124: TabSwitcher.shared.step(1, browser: browser); return true  // →
            default: break
            }
        }
        // ⌃Tab / ⌃⇧Tab — step the switcher through tabs in MOST-RECENTLY-USED order (returns to the tab you
        // were just on, like ⌘Tab between apps). The switcher commits when ⌃ is released. (keyCode 48 = Tab.)
        if ctrl && !cmd && event.keyCode == 48 && !inPeek {
            TabSwitcher.shared.step(shift ? -1 : 1, browser: browser); return true
        }
        // Everything else is a Shortcuts command (Settings ▸ Shortcuts), with Arc's rule for keys a page also wants.
        guard !Shortcuts.shared.isRecording, let combo = KeyCombo(event: event), combo.isAssignable,
              let command = Shortcuts.shared.command(for: combo) else { return false }
        // ⌘←/⌘→ (Back/Forward, as in Arc) still move the caret in a text field of Melon's own (command bar, rename…).
        if command.id == "backAlt" || command.id == "forwardAlt",
           event.window?.firstResponder is NSText || NSApp.keyWindow?.firstResponder is NSText { return false }
        if pageHasKeyFocus {
            switch Shortcuts.shared.priority(for: command.id) {
            case .melon: break
            case .website: return false   // the page first; handleUnhandledKey runs it if the page doesn't use it
            case .both: if !Shortcuts.shared.isSecondPress(combo) { return false }
            }
        }
        return runShortcut(command.id)
    }

    /// True when a web page (or a mini app) has keyboard focus, so it may want the key itself.
    private var pageHasKeyFocus: Bool {
        guard let fr = (floatingPageHolds(NSApp.keyWindow) ? NSApp.keyWindow : window)?.firstResponder else { return false }
        return NSStringFromClass(type(of: fr)).contains("RenderWidgetHostView")
    }

    /// A key the page let through (no preventDefault) comes back from the engine: run its shortcut if it has one.
    /// Prefer Melon shortcuts never reach the page, so this only runs Prefer Websites and Use Both ones.
    func handleUnhandledKey(_ event: NSEvent) -> Bool {
        guard !Shortcuts.shared.isRecording, let combo = KeyCombo(event: event), combo.isAssignable,
              let command = Shortcuts.shared.command(for: combo) else { return false }
        return runShortcut(command.id)
    }

    /// ⌘A/⌘C/⌘V/⌘X/⌘Z/⇧⌘Z (and ⇧⌘V / ⌥⇧⌘V, Paste and Match Style) the page let through: run the edit command on the focused web view. Chrome
    /// does this by redispatching the key to its Edit menu; Blink doesn't select, copy or paste on these keys itself,
    /// and Melon's Edit menu stands aside for web views (WebAwareEditMenu), so without this a mini app's text field
    /// (the agent composer, a search box) ignored them. A page that handles the key itself (Monaco, xterm) never
    /// gets here.
    static func runEditCommand(for event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
        let key = (event.charactersIgnoringModifiers ?? "").lowercased()
        let sel: Selector?
        switch (mods, key) {
        case ([.command], "a"): sel = #selector(NSText.selectAll(_:))
        case ([.command], "c"): sel = #selector(NSText.copy(_:))
        case ([.command], "v"): sel = #selector(NSText.paste(_:))
        case ([.command], "x"): sel = #selector(NSText.cut(_:))
        case ([.command], "z"): sel = Selector(("undo:"))
        case ([.command, .shift], "z"): sel = Selector(("redo:"))
        case ([.command, .shift, .option], "v"), ([.command, .shift], "v"): sel = Selector(("pasteAndMatchStyle:"))
        default: sel = nil
        }
        guard let sel, let responder = (event.window ?? NSApp.keyWindow)?.firstResponder,
              NSStringFromClass(type(of: responder)).contains("RenderWidgetHostView"),
              responder.responds(to: sel) else { return false }
        return NSApp.sendAction(sel, to: responder, from: nil)
    }

    /// Run a Shortcuts command. False when it didn't apply (Save outside the editor), so the key goes on to the page.
    @discardableResult
    func runShortcut(_ id: String) -> Bool {
        switch id {
        case "save":
            // Little Melon's editor saves itself; any other page of it gets the key.
            if littleArc.isFocused { return peekTakes(.save) && littleArc.presentedHost?.info.toolKind == "editor" }
            return saveActiveDocument()
        case "quit": QuitConfirm.quit()
        case "moveTabUp", "moveTabDown":
            guard let a = browser.activeTabId else { return false }
            browser.moveTab(a, by: id == "moveTabUp" ? -1 : 1)
        case "closeWindow": if peekTakes(.close) { return true }; window?.performClose(nil)
        case "minimize": window?.performMiniaturize(nil)
        case "fullScreen": window?.toggleFullScreen(nil)
        case "newSpace": if isPrivate { return false }; promptNewSpace()
        case "backAlt": goBackCommand(nil)
        case "forwardAlt": goForwardCommand(nil)
        case "addSplit": browser.addPane()
        case "openClipboard": openClipboardCommand(nil)
        case "blankWindow": newBlankWindowCommand(nil)
        default:
            if id.hasPrefix("tab"), let n = Int(id.dropFirst(3)) { browser.selectTab(number: n); return true }
            if id.hasPrefix("space"), let n = Int(id.dropFirst(5)) { return selectSpace(number: n) }
            if id == "nextTabAlt" { browser.selectNextTab(); return true }
            if id == "previousTabAlt" { browser.selectPrevTab(); return true }
            guard let sel = Shortcuts.shared.command(id)?.selector, responds(to: sel) else { return false }
            perform(sel, with: nil)
        }
        return true
    }

    // MARK: - Command bar

    /// Open a native tool tab (terminal / agent / files / editor …) honouring the omnibar modifier held at
    /// activation — ⌥ opens it in a SPLIT beside the current tab, ⌘ in a BACKGROUND tab, else foreground.
    /// Mirrors the URL routing in `showCommandBar`'s `onRun` so ⌥⏎/⌘⏎ behave the same for tool tabs.
    private func openTool(_ kind: String, params: [String: String] = [:]) {
        let route = Self.commandBarRoute()
        if route == .little, !isPrivate {
            // ⇧: a quick look in Little Melon (Open as Tab there keeps it).
            var p = params
            if kind == "terminal", p["sid"] == nil { p["sid"] = UUID().uuidString }
            openLittleArc(BrowserModel.toolURL(kind, params: p))
        } else if route == .split {
            browser.splitWithTab(browser.newToolTab(kind, params: params, activate: false))
        } else {
            _ = browser.newToolTab(kind, params: params)
        }
    }

    func showCommandBar(_ mode: CommandBarMode, target: UUID? = nil, query: String? = nil) {
        guard let window else { return }
        let targetId = target ?? browser.activeTabId
        // A Melon tool's address isn't shown for editing: the field starts empty there.
        let initial = query ?? (mode == .editURL ? (targetId.flatMap { browser.info($0) }.flatMap { $0.kind == .tool || $0.url.hasPrefix("melon:") ? nil : $0.url } ?? "") : "")

        // Candidates: open tabs (switch) + recent history (open) — Arc's ⌘T search.
        var cands: [CommandCandidate] = []
        // Tab history across Spaces, most recent first: the ranking favours the tabs you were just on.
        let mruRank = Dictionary(browser.mru.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        for t in browser.tabs where !t.url.isEmpty {
            let id = t.id
            // A tab in a DIFFERENT Space: selecting it must also switch the active Space, and we show that
            // Space's name + icon so it's clear the jump is cross-Space.
            let crossSpace = t.spaceId != nil && t.spaceId != browser.currentSpaceId
            let space = crossSpace ? model.spaces.first(where: { $0.id == t.spaceId }) : nil
            // The tab's sharp icon when it has one (what its sidebar row shows), else the page's decoded one.
            cands.append(CommandCandidate(icon: "square.on.square", faviconURL: PageIconImages.shared.sharpURL(for: t) ?? t.faviconURL,
                title: t.shownTitle.isEmpty ? t.url : t.shownTitle,
                subtitle: crossSpace ? space.map { L10n.t("Switch to tab in {name}", ["name": $0.name]) } ?? L10n.t("Switch to tab in another space") : L10n.t("Switch to tab"),
                spaceName: space?.name, spaceIcon: space?.icon,
                kind: .tab, url: t.url, mruRank: mruRank[id], isActive: id == browser.activeTabId,
                lastActive: t.lastActiveAt.timeIntervalSince1970, otherSpace: crossSpace,
                run: { [weak self] in
                    guard let self else { return }
                    // Modified Return on an open tab, as in Arc: ⌥ puts that tab in a split beside this one, ⌘ opens its
                    // page in a new tab anyway, ⌘⌥ in Little Melon.
                    switch Self.commandBarRoute() {
                    case .split where id != self.browser.activeTabId: self.browser.splitWithTab(id); return
                    case .split: if let u = URL(string: t.url) { self.browser.openInSplitWithCurrent(u) }; return
                    case .newTab: if let u = URL(string: t.url) { self.browser.newTab(url: u) }; return
                    case .little: if let u = URL(string: t.url) { self.openLittleArc(u) }; return
                    case .plain: break
                    }
                    if let sid = t.spaceId, sid != self.browser.currentSpaceId {
                        self.browser.rememberFrontTab(id, inSpace: sid)   // the Space opens on it: no other tab shown first
                        self.model.activeSpaceId = sid        // switch Space (sidebar/accent/extensions)
                        self.browser.currentSpaceId = sid     // …synchronously, so select() sees the new scope
                    }
                    self.browser.select(id)
                }))
        }
        // http/https/www/trailing-slash variants of a page count as one. Pages open in tabs stay: the ranking drops the
        // ones a fresh tab in this Space shows (OmniRanking), and keeps those only a stale or other-Space tab has.
        var seen = Set<String>()
        // All of history (capped at 2000 by the store), not just the latest pages: the ranking needs a site's visits.
        for h in history.items(in: historyProfile) where !seen.contains(CommandCandidate.pageKey(h.url)) {
            seen.insert(CommandCandidate.pageKey(h.url))
            let u = h.url
            cands.append(CommandCandidate(icon: "clock", faviconURL: h.faviconURL,
                title: h.title.isEmpty ? h.url : h.title, subtitle: h.url,
                kind: .history, url: h.url, visits: h.visitCount ?? 1, lastVisit: h.date,
                run: { [weak self] in
                    guard let self, let url = URL(string: u) else { return }
                    self.openCommandBarResult(url, mode: mode, target: targetId)
                }))
        }

        // Arc-style command actions — surfaced when you type their name (e.g. "split", "space",
        // "private", "source", "print"). Only in ⌘T mode (not when editing the current URL).
        if mode == .newTab {
            func action(_ icon: String, _ title: String, _ keywords: [String] = [], _ run: @escaping () -> Void) {
                cands.append(CommandCandidate(icon: icon, title: title, subtitle: L10n.t("Command"), kind: .command, keywords: keywords, run: run))
            }
            // Quick-launch the workspace tools as native tabs — these are the omnibar's
            // "open a new terminal / agent / files" launchers. `openTool` honours ⌥⏎ (split) / ⌘⏎ (background),
            // so the modifier-Enter routing works for native web-app tabs too — not just web pages.
            // Tools and Spaces belong to a project, which a private window deliberately doesn't have.
            if !isPrivate {
                action("terminal", L10n.t("New Terminal"), ["shell", "console", "zsh", "bash", "cli", "command line"]) { [weak self] in self?.openTool("terminal") }
                action("sparkles", L10n.t("New Agent"), ["claude", "codex", "ai", "assistant", "chat", "llm"]) { [weak self] in self?.openTool("agents") }
                action("arrow.triangle.branch", L10n.t("Source Control (Git)"), ["git", "commit", "diff", "branch", "changes", "repository", "vcs"]) { [weak self] in self?.openTool("git") }
                action("folder.fill", L10n.t("File Explorer"), ["files", "finder", "folders", L10n.t("browse files"), "explorer", "directory"]) { [weak self] in self?.openTool("files") }
                action("note.text", L10n.t("Notes"), ["note", "notebook", "write", "markdown", "docs"]) { [weak self] in self?.openTool("notes") }
                action("checklist", L10n.t("Tasks"), ["todo", "to-do", "todos", "checklist"]) { [weak self] in self?.openTool("tasks") }
                action("folder", L10n.t("Find File…"), [L10n.t("open file"), "go to file", "quick open"]) { [weak self] in
                    guard let self, let window = self.window else { return }
                    FilePickerController.shared.present(model: self.model, browser: self.browser, over: window)
                }
            }
            action("camera.viewfinder", L10n.t("Capture Screenshot"), ["screenshot", "capture", "screen shot", "snap"]) { [weak self] in self?.captureScreenshotToEditor() }
            action("rectangle.split.2x1", L10n.t("New Split View"), ["split", L10n.t("side by side")]) { [weak self] in self?.browser.toggleSplit() }
            if !isPrivate {
                action("square.grid.2x2", L10n.t("New Space")) { [weak self] in self?.promptNewSpace() }
                action("folder.badge.plus", L10n.t("New Folder")) { [weak self] in self?.browser.newFolder() }
            }
            action("macwindow", L10n.t("New Window")) { [weak self] in self?.newWindowCommand(nil) }
            action("gauge.with.dots.needle.33percent", L10n.t("Task Manager"), ["activity", "memory", "cpu", "processes"]) { TaskManagerWindow.shared.show() }
            action("eyeglasses", L10n.t("New Private Window"), ["incognito"]) { [weak self] in self?.newPrivateWindowCommand(nil) }
            action("sidebar.left", L10n.t("Toggle Sidebar")) { [weak self] in self?.toggleSidebarCommand(nil) }
            action("doc.on.doc", L10n.t("Copy Current URL")) { [weak self] in self?.copyURLCommand(nil) }
            action("chevron.left.forwardslash.chevron.right", L10n.t("View Source")) { [weak self] in self?.viewSourceCommand(nil) }
            action("printer", L10n.t("Print Page")) { [weak self] in self?.printCommand(nil) }
            action("clock.arrow.circlepath", L10n.t("Show History"), ["history", "visited"]) { [weak self] in self?.browser.newTab(url: URL(string: "melon://history")) }
            action("gearshape", L10n.t("Open Settings"), ["preferences", "settings", "options"]) { [weak self] in self?.showSettingsCommand(nil) }
            action("magnifyingglass", L10n.t("Manage Search Engines")) { [weak self] in
                self?.browser.newTab(url: URL(string: "chrome://settings/searchEngines"))
            }
            action("arrow.clockwise", L10n.t("Reload Page")) { [weak self] in self?.browser.reload() }
        }

        // Live project-file search (multi-modal omnibar): type ≥2 chars → the Core's `search.files`
        // returns matching paths, each opening in an editor tool tab.
        let omni = OmniSearch()
        if mode == .newTab, let sid = browser.currentSpaceId ?? model.activeSpaceId {
            omni.provider = { [weak self] query in
                guard let self else { return [] }
                let data = await self.model.client.tryRaw("search.files",
                                                                params: ["spaceId": sid, "query": query, "limit": 8])
                guard let data, let paths = try? JSONSerialization.jsonObject(with: data) as? [String] else { return [] }
                return paths.map { path in
                    CommandCandidate(icon: "doc.text", title: (path as NSString).lastPathComponent, subtitle: path,
                                     kind: .file, run: { [weak self] in self?.openTool("editor", params: ["path": path]) })
                }
            }
        }

        // Tab-to-search: the Space's search engines, as Chrome keeps them (its own plus the site searches it found).
        if let engine = EngineBridge.shared.engine, engine.searchEngines != nil {
            let sid = browser.currentSpaceId ?? model.activeSpaceId
            let pid = sid.flatMap { SpaceProfiles.map[$0] } ?? sid ?? "default"
            omni.engines = KeywordEngine.list(chrome: engine.searchEngines?(forProfileId: pid) ?? [],
                                              discovered: isPrivate ? [] : OpenSearchDiscovery.shared.engines)
            // Sites Chrome has no engine for get theirs looked up from the history's own pages (never in private).
            omni.discoversEngines = !isPrivate
            let remember = !isPrivate
            omni.engineSearchURL = { e, q in
                if e.fallbackTemplate != nil { return e.fallbackURL(q) }
                return engine.searchURL?(forKeyword: e.keyword, terms: q, profileId: pid, use: remember).flatMap(URL.init(string:))
            }
        }

        // What the bar has learned about where this user goes (read as the bar opens, so results hold still while typing),
        // and the way a chosen result teaches it — never from a private window.
        let intentSpace = browser.currentSpaceId ?? model.activeSpaceId
        omni.intent = OmniIntentStore.shared.snapshot(space: intentSpace, profile: historyProfile,
                                                     spaceProfile: SpaceProfiles.profile(of:))
        if !isPrivate {
            omni.recordIntent = { input, url, source in
                OmniIntentStore.shared.record(input: input, url: url, source: source, space: intentSpace,
                                              profile: SpaceProfiles.historyProfile(intentSpace))
            }
        }

        // The search engine's suggestions, as you type. Never in a private window, and only while the setting is on.
        if !isPrivate, Prefs.shared.searchSuggestions {
            omni.suggest = { q in await SearchSuggestions.fetch(engine: Prefs.shared.searchEngine, query: q) }
        }

        commandBar.present(mode: mode, initialText: initial, candidates: cands, over: window, onRun: { [weak self] url in
            self?.openCommandBarResult(url, mode: mode, target: targetId)
        }, onPeek: { [weak self] url in self?.openLittleArc(url) },
           onAsk: { [weak self] q in self?.ask(q) }, search: omni)
    }

    /// How a command bar result opens, from the modifiers held with Return (or the click), as in Arc: ⌘⌥ Little Melon,
    /// ⌥ a split beside the current tab, ⌘ a new tab in front (even when a tab already shows the page). ⇧ also opens
    /// Little Melon (Arc's ⇧Return is an Arc Max feature Melon doesn't have).
    enum CommandBarRoute { case plain, newTab, split, little }
    static func commandBarRoute(_ mods: NSEvent.ModifierFlags = NSEvent.modifierFlags) -> CommandBarRoute {
        let m = mods.intersection(.deviceIndependentFlagsMask)
        if m.contains(.command) && m.contains(.option) { return .little }
        if m.contains(.option) { return .split }
        if m.contains(.command) { return .newTab }
        if m.contains(.shift) { return .little }
        return .plain
    }

    /// Open a page chosen in the command bar. Plain Return: after ⌘L the tab navigates (a Favorite or Pinned tab keeps
    /// its page and opens another address in a new tab); after ⌘T a tab already showing the page is brought forward,
    /// else a new tab opens.
    private func openCommandBarResult(_ url: URL, mode: CommandBarMode, target: UUID?) {
        switch Self.commandBarRoute() {
        case .little: openLittleArc(url); return
        case .split: browser.openInSplitWithCurrent(url); return
        case .newTab: browser.newTab(url: url); return
        case .plain: break
        }
        switch mode {
        case .newTab:
            // "Open" stays in this Space: a tab on that page here is brought forward, one in another Space is not
            // (that's what its own "Switch to Tab" row is for).
            if let existing = existingTab(showing: url) { browser.select(existing.id) } else { browser.newTab(url: url) }
        case .editURL:
            if let id = target { browser.openFromAddressBar(id, url) } else { browser.newTab(url: url) }
        }
    }

    /// A tab in this Space already showing `url` (http/https, www and a trailing slash count as the same page).
    private func existingTab(showing url: URL) -> TabInfo? {
        let key = CommandCandidate.pageKey(url.absoluteString)
        return browser.tabs.first { $0.spaceId == browser.currentSpaceId && !$0.url.isEmpty && CommandCandidate.pageKey($0.url) == key }
    }

    /// Bring tab `id` forward (the Task Manager's Show Tab): its Space, then the tab.
    func revealTab(_ id: UUID) {
        if let t = browser.info(id) { select(tab: t) }
    }

    /// Window ▸ Task Manager.
    @objc func taskManagerCommand(_ sender: Any?) { TaskManagerWindow.shared.show() }

    /// Bring a tab forward, switching Space first when it lives in another one.
    private func select(tab t: TabInfo) {
        if let sid = t.spaceId, sid != browser.currentSpaceId {
            browser.rememberFrontTab(t.id, inSpace: sid)
            model.activeSpaceId = sid
            browser.currentSpaceId = sid
        }
        browser.select(t.id)
    }

    /// Ask the AI chat a question from the omnibar. Plain Return opens the small Quick Ask window; the modifiers route
    /// it like any other result: ⌥ split, ⌘ new tab, ⇧ Little Melon.
    private func ask(_ q: String) {
        guard let window, let url = Prefs.shared.askURL(q) else { return }
        switch Self.commandBarRoute() {
        case .little: openLittleArc(url); return
        case .split: browser.openInSplitWithCurrent(url); return
        case .newTab: browser.newTab(url: url); return
        case .plain: break
        }
        quickAsk.present(question: q, url: url, provider: Prefs.shared.askProvider, over: window,
                         spaceId: browser.currentSpaceId, incognito: isPrivate) { [weak self] kind, host, id, pageURL in
            guard let self, let window = self.window else { return }
            switch kind {
            case .tab: self.browser.adoptHost(host, id: id)
            case .split: self.browser.splitWithTab(self.browser.adoptHost(host, id: id, activate: false))
            case .peek:
                self.littleArc.present(adopting: host, url: pageURL, over: window,
                                       onSplit: { [weak self] u, h in self?.keepPeek(h, u, split: true) }) { [weak self] u, h in
                    self?.keepPeek(h, u, split: false)
                }
            }
        }
    }

    /// Ask what to capture (visible / full page / region / element) and open the editor modal — used by
    /// the omnibar action and the ⇧⌘S shortcut.
    private func captureScreenshotToEditor() {
        guard let window else { return }
        ScreenshotCapture.shared.begin(browser: browser, over: window)
    }

    /// Open a URL in a Little Arc peek window (promote → a real tab).
    /// Close Little Melon if it shows one of these tools (the capture editors replace each other).
    /// Test hook: run `js` in the Little Melon page (the result is logged).
    func testEvalInPeek(_ js: String) {
        guard let h = littleArc.presentedHost else { NSLog("[Melon] peekeval: no peek"); return }
        h.evaluateJS(js) { r in NSLog("%@", "[Melon] peekeval: \(r ?? "nil")") }
    }

    func closeLittleArcIfTool(_ kinds: Set<String>) {
        guard let u = littleArc.presentedURL, let k = BrowserModel.toolKind(for: u.absoluteString), kinds.contains(k) else { return }
        littleArc.leave()
    }

    func openLittleArc(_ url: URL) {
        guard let window else { return }
        // A tool (melon://<tool>) peeks as a tool view, and Open as Tab / Split make it a tool tab, never a web page.
        let isTool = BrowserModel.toolKind(for: url.absoluteString).map { !$0.isEmpty } ?? false
        littleArc.keepWorking = { [weak self] u, h in
            guard let self, let kind = BrowserModel.toolKind(for: u.absoluteString), !kind.isEmpty else { return }
            self.browser.adoptToolHost(h, kind: kind, activate: false)
        }
        littleArc.present(url: url, over: window, spaceId: browser.currentSpaceId, kind: isTool ? .tool : .web, incognito: isPrivate,
                          onSplit: { [weak self] u, h in
                              guard let self else { return }
                              if isTool, let kind = BrowserModel.toolKind(for: u.absoluteString) {
                                  // The live tool page moves in (no reload); without one, a fresh tool tab.
                                  if let h { self.browser.splitWithTab(self.browser.adoptToolHost(h, kind: kind, activate: false)) }
                                  else { self.browser.splitWithTab(self.browser.newToolTab(kind, params: Self.queryParams(u), activate: false)) }
                              } else { self.keepPeek(h, u, split: true) }
                          }) { [weak self] u, h in
            guard let self else { return }
            // A tool becomes a tool tab with its live page (its terminal, conversation or unsaved edit kept); a web page
            // moves in live too.
            if isTool, let kind = BrowserModel.toolKind(for: u.absoluteString) {
                if let h { self.browser.adoptToolHost(h, kind: kind) } else { self.openToolURL(u) }
            } else { self.keepPeek(h, u, split: false) }
        }
    }

    private static func queryParams(_ url: URL) -> [String: String] {
        var p: [String: String] = [:]
        for it in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] where it.name != "tool" {
            if let v = it.value { p[it.name] = v }
        }
        return p
    }

    // MARK: - Menu actions (wired in AppDelegate)

    @objc func newTabCommand(_ sender: Any?)      { showCommandBar(.newTab) }
    @objc func focusAddressCommand(_ sender: Any?) { if !peekTakes(.tabOnly) { showCommandBar(.editURL) } }

    /// File ▸ New Private Window (⇧⌘P) — a separate off-the-record window, as in Arc. All private windows share one
    /// session, which is deleted when the last of them closes. Nothing here reaches history or the saved session.
    @objc func newPrivateWindowCommand(_ sender: Any?) {
        let wc = MainWindowController(role: .privateBrowsing)
        AppDelegate.extraWindows.append(wc)
        wc.showWindow(nil); wc.window?.makeKeyAndOrderFront(nil)
        wc.applyWindowLayout()
        DispatchQueue.main.async { wc.showCommandBar(.editURL) }
    }

    /// Dev (--melon-test-ctxmenu): right-click each point of the active page and record the menu that opens.
    private func dumpContextMenus(at points: [NSPoint], to out: String) {
        guard let window, let id = browser.activeTabId, let host = browser.host(for: id) else { return }
        var text = ""
        func dump(_ m: NSMenu, _ depth: Int) {
            for item in m.items {
                text += String(repeating: "    ", count: depth) + (item.isSeparatorItem ? "---" : item.title + (item.isEnabled ? "" : "  (disabled)") + (item.image == nil ? "  [no icon]" : "")) + "\n"
                if let sub = item.submenu { dump(sub, depth + 1) }
            }
        }
        let token = NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: nil) { note in
            guard let m = note.object as? NSMenu, m.supermenu == nil else { return }
            MainActor.assumeIsolated { dump(m, 0) }
            let t = Timer(timeInterval: 0.2, repeats: false) { _ in m.cancelTracking() }
            RunLoop.current.add(t, forMode: .eventTracking)
        }
        let view = host.view
        for p in points {
            text += "== \(Int(p.x)),\(Int(p.y))\n"
            let inView = NSPoint(x: p.x, y: view.isFlipped ? p.y : view.bounds.height - p.y)
            let at = view.convert(inView, to: nil)
            for type in [NSEvent.EventType.rightMouseDown, .rightMouseUp] {
                if let e = NSEvent.mouseEvent(with: type, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                              windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) {
                    window.sendEvent(e)
                }
            }
            // The renderer answers asynchronously; give the menu time to open and close before the next point.
            RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        }
        NotificationCenter.default.removeObserver(token)
        try? text.write(toFile: out, atomically: true, encoding: .utf8)
    }

    /// Open Link in Private Window (a page's context menu): a new private window showing that link.
    func openInPrivateWindow(_ url: URL) {
        let wc = MainWindowController(role: .privateBrowsing)
        AppDelegate.extraWindows.append(wc)
        wc.showWindow(nil); wc.window?.makeKeyAndOrderFront(nil)
        wc.applyWindowLayout()
        DispatchQueue.main.async { wc.browser.newTab(url: url) }
    }

    /// File ▸ Open File… — pick a local file and open it in a new tab (file:// — works on both the
    /// Chromium engine and the WKWebView fallback).
    /// ⌘O → the omnibar FILE PICKER for the active space's project (local or remote). Falls back to a
    /// native open panel only when the space has no project directory.
    @objc func openFileCommand(_ sender: Any?) {
        guard let window else { return }
        let sid = browser.currentSpaceId ?? model.activeSpaceId
        let hasFolder = model.spaces.first { $0.id == sid }?.folder != nil
        if hasFolder {
            FilePickerController.shared.present(model: model, browser: browser, over: window)
            return
        }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { [weak self] resp in
            if resp == .OK { for u in panel.urls { self?.browser.newTab(url: u) } }
        }
    }
    @objc func reloadCommand(_ sender: Any?)      { if !peekTakes(.reload) { browser.reload() } }
    @objc func goBackCommand(_ sender: Any?)      { if !peekTakes(.back) { browser.goBack() } }
    @objc func goForwardCommand(_ sender: Any?)   { if !peekTakes(.forward) { browser.goForward() } }
    @objc func toggleSplitCommand(_ sender: Any?) { browser.toggleSplit(); Telemetry.shared.track("split_view_toggle") }
    @objc func newSpaceCommand(_ sender: Any?)    { promptNewSpace() }

    @objc func closeTabCommand(_ sender: Any?) {
        // In an undocked developer tools window it closes that window, as in Chrome.
        if let w = NSApp.keyWindow, DevToolsWindowHost.owns(w) { w.performClose(sender); return }
        if peekTakes(.close) { return }
        if let id = browser.activeTabId { browser.requestCloseTab(id) }
        else { window?.performClose(sender) }
    }

    @objc func saveCommand(_ sender: Any?) { if !peekTakes(.save) { _ = saveActiveDocument() } }


    /// Reader Mode (Safari/Arc parity): extract the page's main article into a clean, typographic reader
    /// view. Toggling off reloads the real page. Injected into the active tab (works on the engine + WKWebView).
    /// Translate the page on this Mac, or show the original when it's translated.
    @objc func translatePageCommand(_ sender: Any?) { if !peekTakes(.tabOnly) { PageTranslator.shared.toggle(browser) } }

    @objc func readerModeCommand(_ sender: Any?) {
        if peekTakes(.readerMode) { return }
        guard let id = browser.activeTabId, browser.info(id)?.kind != .tool else { return }
        browser.host(for: id)?.evaluateJS(Self.readerJS) { _ in }
    }
    static let readerJS = """
    (function(){
      if (window.__melonReader) { location.reload(); return 'off'; }
      function score(el){ try { var t=(el.innerText||'').length; var p=el.querySelectorAll('p,li').length; return t + p*120; } catch(e){ return 0; } }
      var best=document.body, bestScore=0;
      document.querySelectorAll('article,main,[role=main],.post,.entry,.article,.article-body,#content,.content,.markdown-body,body').forEach(function(el){ var s=score(el); if(s>bestScore){bestScore=s;best=el;} });
      var title=(document.querySelector('h1')||{}).innerText||document.title||'';
      var content=best.innerHTML;
      window.__melonReader=true;
      document.documentElement.innerHTML='<head><meta charset="utf-8"><title>'+document.title+'</title></head><body><div id="mr"></div></body>';
      var mr=document.getElementById('mr');
      mr.innerHTML='<div class="mr-bar">Reader mode · ⌥⌘R to exit</div><h1>'+title.replace(/</g,'&lt;')+'</h1>'+content;
      var st=document.createElement('style');
      st.textContent='html,body{background:#1a1b1e!important;color:#e6e7ea!important;margin:0}#mr{max-width:720px;margin:0 auto 80px;padding:0 26px;font:17px/1.72 -apple-system,Georgia,"Times New Roman",serif}.mr-bar{font:600 11px/1 -apple-system,sans-serif;color:#83848a;text-transform:uppercase;letter-spacing:.05em;padding:18px 0 28px}#mr h1{font:600 30px/1.25 -apple-system,system-ui,sans-serif;margin:0 0 26px;letter-spacing:-.4px}#mr p{margin:0 0 1.15em}#mr img,#mr video{max-width:100%;height:auto;border-radius:9px;margin:.4em 0}#mr a{color:#6ca8ff}#mr h2,#mr h3{font-family:-apple-system,system-ui,sans-serif;margin:1.4em 0 .5em}#mr pre,#mr code{font-family:ui-monospace,SFMono-Regular,monospace;font-size:.86em}#mr pre{background:#111216;border-radius:9px;padding:14px;overflow:auto}#mr blockquote{border-left:3px solid #34353a;margin:1em 0;padding:.1em 1.1em;color:#9a9b9f}#mr table{border-collapse:collapse}#mr td,#mr th{border:1px solid #34353a;padding:6px 10px}';
      document.head.appendChild(st);
      window.scrollTo(0,0);
      return 'on';
    })();
    """
    /// Save the focused EDITOR tab by invoking the web pane's `window.__melonSave` hook. Returns false
    /// (event not handled) when the active tab isn't an editor, so ⌘S falls through to the page.
    @discardableResult
    private func saveActiveDocument() -> Bool {
        guard let id = browser.activeTabId, browser.info(id)?.toolKind == "editor" else { return false }
        browser.host(for: id)?.evaluateJSWithGesture("window.__melonSave&&window.__melonSave();true", { _ in })
        return true
    }

    @objc func forceReloadCommand(_ sender: Any?) { if !peekTakes(.forceReload) { browser.reloadBypassingCache() } }
    @objc func stopLoadingCommand(_ sender: Any?) { if !peekTakes(.stop) { browser.stop() } }
    @objc func reopenClosedTabCommand(_ sender: Any?) { browser.reopenClosedTab() }
    @objc func selectNextTabCommand(_ sender: Any?) { browser.selectNextTab() }
    @objc func nextSpaceCommand(_ sender: Any?) { stepSpace(1) }
    @objc func previousSpaceCommand(_ sender: Any?) { stepSpace(-1) }
    @objc func goToSpaceNumberCommand(_ sender: NSMenuItem) { selectSpace(number: sender.tag) }

    /// Two fingers swiped sideways on the sidebar change Space, as in Arc: swiping right goes to the previous Space, left to the
    /// next. One step per swipe; the sidebar's own slide animation shows it. A mostly vertical swipe is the tab list's scroll.
    private func installSpaceSwipe() {
        guard spaceSwipeMonitor == nil else { return }
        spaceSwipeMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] e in
            guard let self, e.hasPreciseScrollingDeltas, let window = self.window, e.window === window, !self.isPrivate else { return e }
            if e.phase == .mayBegin { return e }
            if e.phase == .began {
                let v = self.sidebarItem.viewController.view
                let inSidebar = v.window === window && !v.isHiddenOrHasHiddenAncestor && v.convert(v.bounds, to: nil).contains(e.locationInWindow)
                self.spaceSwipe = (inSidebar && abs(e.scrollingDeltaX) > abs(e.scrollingDeltaY), false, 0)
            }
            // The swipe's momentum belongs to it as well.
            guard self.spaceSwipe.active else { return e }
            if e.phase == .changed || e.phase == .began, !self.spaceSwipe.fired {
                self.spaceSwipe.travel += e.scrollingDeltaX
                if abs(self.spaceSwipe.travel) > 70 {
                    self.spaceSwipe.fired = true
                    // Right to left the switcher runs the other way, and so does the swipe.
                    self.stepSpace((self.spaceSwipe.travel > 0) != L10n.isRightToLeft ? -1 : 1)
                }
            }
            if e.phase == .ended || e.phase == .cancelled { if e.momentumPhase == [] { self.spaceSwipe.active = false } }
            if e.momentumPhase == .ended { self.spaceSwipe.active = false }
            return nil
        }
    }

    /// ⌥⌘→ / ⌥⌘←, as in Arc: the Space beside the current one in the switcher (stops at either end).
    @discardableResult
    private func stepSpace(_ dir: Int) -> Bool {
        let ids = model.spaces.map(\.id)
        guard !isPrivate, let cur = model.activeSpaceId, let i = ids.firstIndex(of: cur) else { return false }
        let j = i + dir
        guard ids.indices.contains(j) else { NSSound.beep(); return true }
        switchToSpace(ids[j]); return true
    }

    /// ⌃1…⌃8 go to that Space, ⌃9 to the last one (Arc's keys).
    @discardableResult
    private func selectSpace(number n: Int) -> Bool {
        let ids = model.spaces.map(\.id)
        guard !isPrivate, !ids.isEmpty else { return false }
        let i = n == 9 ? ids.count - 1 : n - 1
        guard ids.indices.contains(i) else { NSSound.beep(); return true }
        switchToSpace(ids[i]); return true
    }

    /// The same switch as clicking a Space in the sidebar.
    /// A local Space's terminal opens with its prompt already there: the Core starts a shell in its folder ahead of time
    /// (one per Space, gone after a while unused). Spaces on a server or over SSH run theirs elsewhere.
    private func prewarmShell(for id: String?) {
        guard let id, role == .primary, !isPrivate, let s = model.spaces.first(where: { $0.id == id }),
              let path = s.folder?.path, !path.isEmpty, s.folder?.ssh == nil, s.folder?.environmentId == nil else { return }
        struct Warm: Decodable { let warming: Bool }
        let client = model.client
        Task { _ = await client.tryCall("pty.prewarm", params: ["spaceId": id], as: Warm.self) }
    }

    /// Bring this window forward on a Space (Connections' "Used by" chips).
    func showSpace(_ id: String) {
        switchToSpace(id)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func switchToSpace(_ id: String) {
        guard id != model.activeSpaceId else { return }
        model.activeSpaceId = id
        browser.currentSpaceId = id
    }
    @objc func selectPrevTabCommand(_ sender: Any?) { browser.selectPrevTab() }
    @objc func zoomInCommand(_ sender: Any?) { if !peekTakes(.zoomIn) { browser.zoomIn() } }
    @objc func zoomOutCommand(_ sender: Any?) { if !peekTakes(.zoomOut) { browser.zoomOut() } }
    @objc func zoomResetCommand(_ sender: Any?) { if !peekTakes(.zoomReset) { browser.zoomReset() } }
    @objc func homeCommand(_ sender: Any?) { if !peekTakes(.home) { browser.go("melon://start") } }

    /// File ▸ Print (⌘P) — render the active tab to a PDF via the engine (headless print) and show a
    /// REAL macOS print dialog (PDFKit print operation): choose a printer, copies, page range, or
    /// "Save as PDF" / "Open in Preview" from the standard panel. No-op without the engine or a page.
    @objc func printCommand(_ sender: Any?) {
        if peekTakes(.print) { return }
        guard let id = browser.activeTabId, let host = browser.host(for: id),
              browser.activeURLString?.isEmpty == false else { return }
        printPage(of: host, title: browser.info(id)?.title ?? L10n.t("Page"))
    }

    func printPage(of host: WebTabHosting, title: String) {
        guard let engine = EngineBridge.shared.engine, engine.printToPDF != nil else { return }
        engine.printToPDF!(host.view) { [weak self] data in
            guard let self, let data, !data.isEmpty, let doc = PDFDocument(data: data) else {
                NSLog("[Melon] print: empty/invalid PDF"); return
            }
            let info = NSPrintInfo.shared
            info.horizontalPagination = .fit
            info.verticalPagination = .automatic
            guard let op = doc.printOperation(for: info, scalingMode: .pageScaleToFit, autoRotate: true) else { return }
            op.jobTitle = title
            op.showsPrintPanel = true
            op.showsProgressPanel = true
            if let window = host.view.window ?? self.window {
                op.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
            } else {
                op.run()
            }
        }
    }

    /// Capture the active page (⇧⌘S) and open it in the WEB screenshot editor (size presets, gradient
    /// frame, crop, annotation tools, copy / save). Uses the engine's compositor read-back PNG
    /// (cacheDisplay can't grab the GPU layer).
    @objc func screenshotCommand(_ sender: Any?) {
        if peekTakes(.tabOnly) { return }
        captureScreenshotToEditor()
    }

    /// Develop ▸ Toggle Developer Tools (⌥⌘I) — dock/undock DevTools (bottom split) for the active tab.
    @objc func toggleDevToolsCommand(_ sender: Any?) {
        if peekTakes(.devTools) { return }
        guard let id = browser.activeTabId else { return }
        browser.hostView?.toggleDevTools(for: id)
    }

    /// Develop ▸ View Source — open `view-source:<url>` of the active tab in a new tab (Chromium
    /// renders view-source natively). No-op for internal/melon pages and already-source views.
    @objc func viewSourceCommand(_ sender: Any?) {
        if peekTakes(.viewSource) { return }
        guard let u = browser.activeURLString, !u.isEmpty,
              !u.hasPrefix("view-source:"), !u.hasPrefix("melon:"),
              let url = URL(string: "view-source:\(u)") else { return }
        browser.newTab(url: url)
    }

    @objc func copyURLCommand(_ sender: Any?) {
        if peekTakes(.copyURL) { return }
        guard let u = browser.activeURLString, let id = browser.activeTabId, browser.hasShareableLink(id) else { return }
        CopyLinkFeedback.shared.copy(u, tab: browser.activeTabId)   // the address bar confirms it, as its button does
    }

    @objc func installAppCommand(_ sender: Any?) { WebAppsController.shared.installActiveTab() }
    @objc func togglePinCommand(_ sender: Any?) { if !peekTakes(.tabOnly) { browser.togglePinActive() } }

    @objc func findCommand(_ sender: Any?) {
        if peekTakes(.find) { return }
        // The terminal has its own find bar over the scrollback; the shortcut is caught here before the page sees it.
        if let id = browser.activeTabId, let t = browser.info(id), t.kind == .tool, ToolHeader.kind(of: t) == "terminal" {
            browser.host(for: id)?.evaluateJS("window.__melonTerm&&window.__melonTerm.find&&window.__melonTerm.find();true") { _ in }
            return
        }
        guard let window else { return }
        // Anchor the find bar to the ACTIVE pane (top-right) so it tracks splits and never overlaps the
        // right rail. The terminal/tool tabs have their own in-pane find (Cmd+F handled in the web app).
        let anchor = browser.activeTabId.flatMap { browser.hostView?.paneScreenRect($0) }
        findBar.present(over: window, anchor: anchor,
                        onFind: { [weak self] text, fwd in self?.browser.find(text, forward: fwd) },
                        onClose: { [weak self] in self?.browser.clearFind() })
    }
    @objc func findNextCommand(_ sender: Any?) {
        if !peekTakes(.findNext) { findBar.repeatLast(forward: true) { [weak self] t, f in self?.browser.find(t, forward: f) } }
    }
    @objc func findPrevCommand(_ sender: Any?) {
        if !peekTakes(.findPrevious) { findBar.repeatLast(forward: false) { [weak self] t, f in self?.browser.find(t, forward: f) } }
    }

    /// ⌃⌘N: a new window with nothing around the page (sidebar hidden), on a new tab, ready to type an address.
    @objc func newBlankWindowCommand(_ sender: Any?) {
        let wc = MainWindowController(role: .secondary)
        AppDelegate.extraWindows.append(wc)
        wc.showWindow(nil); wc.window?.makeKeyAndOrderFront(nil)
        wc.applyWindowLayout()
        wc.setSidebarState(.hidden, persist: false)
        DispatchQueue.main.async { wc.showCommandBar(.editURL) }
    }

    /// ⌘⌥V: the address (or text) on the clipboard opens in a new tab; text that isn't an address is searched.
    @objc func openClipboardCommand(_ sender: Any?) {
        guard let text = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { NSSound.beep(); return }
        browser.go(text, newTab: true)
    }

    @objc func newWindowCommand(_ sender: Any?) {
        let wc = MainWindowController(role: .secondary)
        AppDelegate.extraWindows.append(wc)
        wc.showWindow(nil); wc.window?.makeKeyAndOrderFront(nil)
        wc.applyWindowLayout()
    }

    /// Open a URL (used by History menu items via represented object).
    /// The web profile whose history this window shows: the current Space's.
    var historyProfile: String? { SpaceProfiles.historyProfile(browser.currentSpaceId ?? model.activeSpaceId) }

    @objc func openHistoryItem(_ sender: NSMenuItem) {
        if let s = sender.representedObject as? String { browser.go(s, newTab: true) }
    }

    @objc func clearHistoryCommand(_ sender: Any?) {
        let profile = historyProfile
        let a = NSAlert(); a.messageText = L10n.t("Clear this profile's browsing history?")
        a.informativeText = L10n.t("The pages visited in this Space's profile, and any from before history was kept per profile, are removed from History. This can't be undone.")
        a.addButton(withTitle: L10n.t("Clear History")); a.addButton(withTitle: L10n.t("Cancel"))
        a.buttons.first?.hasDestructiveAction = true
        if let window { a.beginSheetModal(for: window) { [weak self] r in if r == .alertFirstButtonReturn { self?.history.clear(profile: profile) } } }
    }
    @objc func showChromeSettingsCommand(_ sender: Any?) { browser.go("chrome://settings") }
    @objc func showChromeFlagsCommand(_ sender: Any?) { browser.newTab(url: URL(string: "chrome://flags")) }
    @objc func showChromeExtensionsCommand(_ sender: Any?) { browser.go("chrome://extensions") }
    @objc func showAllHistoryCommand(_ sender: Any?) { browser.newTab(url: URL(string: "melon://history")) }
    @objc func showArchiveCommand(_ sender: Any?) {
        if sidebarHidden { showSidebarPinned() }   // the archive opens from the sidebar
        NotificationCenter.default.post(name: .melonShowArchive, object: browser)
    }
    @objc func showPasswordsCommand(_ sender: Any?) { browser.newTab(url: URL(string: "chrome://password-manager")) }

    @objc func showSettingsCommand(_ sender: Any?) { showSettings() }

    /// Open Settings, on `pane` when given (otherwise where it was last left).
    func showSettings(pane: SettingsDialog.Pane? = nil) {
        guard let window else { return }
        window.makeKeyAndOrderFront(nil)
        SettingsDialog.present(over: window, pane: pane)
    }

    /// Help ▸ Keyboard Shortcuts (⌘?) — the Shortcuts pane lists the keys as they are now, including the ones changed there.
    @objc func helpCommand(_ sender: Any?) { showSettings(pane: .shortcuts) }

    // MARK: - New Space

    private func promptNewSpace() {
        guard let window else { return }
        SpaceEditor.present(space: nil, model: model, over: window) { [weak self] made in
            guard let self, self.model.spaces.contains(where: { $0.id == made.id }) else { return }
            self.model.activeSpaceId = made.id
            self.browser.currentSpaceId = made.id
        }
    }
}

/// A transparent split with invisible dividers: `ChromeBackgroundView` behind it shows through every region and gap, so
/// the sidebar, margins and dividers read as one continuous surface.
final class SeamlessSplitView: NSSplitView {
    override var dividerColor: NSColor { .clear }
    override var dividerThickness: CGFloat { 0.5 }   // thin but draggable
    override func drawDivider(in rect: NSRect) {}    // AppKit otherwise paints a grip dot mid-way down
    override init(frame: NSRect) { super.init(frame: frame); commonInit() }
    required init?(coder: NSCoder) { super.init(coder: coder); commonInit() }
    private func commonInit() { isVertical = true; wantsLayer = true }   // side-by-side panes
}

/// Thin left-edge hover detector — while the sidebar is hidden, entering it reveals the floating
/// sidebar. `hitTest` returns nil so it never blocks clicks to the content (tracking still fires).
final class EdgeHoverView: NSView {
    var onEnter: (() -> Void)?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { onEnter?() }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// The docked sidebar's pane. While it slides, the sidebar inside keeps one width and the pane uncovers or covers it, so
/// nothing is squeezed or re-laid out on the way.
final class SidebarSlideView: NSView {
    private let content: NSView
    private var held: (width: CGFloat, trailing: Bool)?

    init<V: View>(_ content: NSHostingView<V>) {
        // The split item alone decides how wide the pane may be.
        content.sizingOptions = []
        self.content = content
        super.init(frame: .zero)
        clipsToBounds = true
        addSubview(content)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// `width`: what the sidebar lays out at whatever the pane's width, against the trailing edge to slide out with it;
    /// nil fits the pane again.
    func hold(_ width: CGFloat?, trailing: Bool = false) {
        held = width.map { ($0, trailing) }
        place()
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) { place() }
    override func layout() { super.layout(); place() }
    private func place() {
        let width = held?.width ?? bounds.width
        content.frame = NSRect(x: (held?.trailing == true) != L10n.isRightToLeft ? bounds.width - width : 0, y: 0, width: width, height: bounds.height)
    }
}

/// The floating sidebar overlay — leaving it slides it back out.
final class FloatHoverView: NSView {
    var onExit: (() -> Void)?
    /// Its edge is being dragged: the pointer may run past it without sliding it out.
    var resizing = false
    /// It appeared under the pointer: leaving it counts though it was never entered.
    var assumesInside = false
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        var options: NSTrackingArea.Options = [.mouseEnteredAndExited, .activeAlways, .inVisibleRect]
        if assumesInside { options.insert(.assumeInside) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: options, owner: self))
    }
    override func mouseExited(with event: NSEvent) { if !resizing { onExit?() } }
}

/// Per-window chrome facts the SwiftUI chrome lays out by.
@MainActor
final class WindowChromeState: ObservableObject {
    @Published var fullScreen = false
    /// The docked sidebar shows only the Spaces column.
    @Published var railOnly = false
}

/// The sidebar toggle shown in the title-bar line while the sidebar is hidden. It matches the sidebar's own toggle.
struct ShowSidebarButton: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    var accentHex: String?
    var label = L10n.t("Show Sidebar")
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: "sidebar.left").font(.system(size: ChromeMetrics.icon, weight: .medium))
                .foregroundStyle(Theme.frameText(accentHex).opacity(0.75))
                .frame(width: ChromeMetrics.sidebarButton, height: ChromeMetrics.sidebarButton).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .help(label + Shortcuts.shared.hint("toggleSidebar")).accessibilityLabel(label)
        .ignoresSafeArea()   // it sits in the title bar on purpose; the safe-area inset would push it below the traffic lights
    }
}

// MARK: - --melon-test-close

extension MainWindowController {
    private func closeLog(_ s: String) { NSLog("[Melon] close-test: %@", s) }

    /// The modal alert on screen, if any, with its buttons.
    private func modalButtons() -> (window: NSWindow, buttons: [NSButton])? {
        let w = NSApp.modalWindow ?? window?.attachedSheet
        guard let w, let content = w.contentView else { return nil }
        var found: [NSButton] = []
        func walk(_ v: NSView) { for s in v.subviews { if let b = s as? NSButton { found.append(b) }; walk(s) } }
        walk(content)
        return (w, found)
    }

    private func shootModal(_ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["MELON_TEST_SHOTS"], let w = modalButtons()?.window else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = ["-x", "-o", "-l", "\(w.windowNumber)", "\(dir)/\(name).png"]
        try? p.run(); p.waitUntilExit()
    }

    /// Click the dialog button titled `title`; logs what the dialog said.
    @discardableResult
    private func answerModal(_ title: String, shot: String? = nil) -> Bool {
        guard let m = modalButtons() else { closeLog("no dialog to answer with \(title)"); return false }
        let texts = m.window.contentView.map { v -> [String] in
            var t: [String] = []
            func walk(_ v: NSView) { for s in v.subviews { if let f = s as? NSTextField, !f.stringValue.isEmpty { t.append(f.stringValue) }; walk(s) } }
            walk(v); return t
        } ?? []
        closeLog("dialog [\(texts.joined(separator: " | "))] buttons [\(m.buttons.map(\.title).filter { !$0.isEmpty }.joined(separator: ", "))]")
        if let shot { shootModal(shot) }
        guard let b = m.buttons.first(where: { $0.title == title }) else { closeLog("no button \(title)"); return false }
        b.performClick(nil)
        return true
    }

    private func pageTab(_ html: String) -> UUID {
        let url = URL(string: "data:text/html;charset=utf-8," + html.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!
        return browser.newTab(url: url)
    }

    private func renderView(in v: NSView) -> NSView? {
        if NSStringFromClass(type(of: v)).contains("RenderWidgetHostViewCocoa") { return v }
        for s in v.subviews { if let r = renderView(in: s) { return r } }
        return nil
    }

    private func keyEvent(_ chars: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                         windowNumber: window?.windowNumber ?? 0, context: nil, characters: chars,
                         charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
    }

    /// Runs `steps` one after another, `gap` seconds apart (each step may schedule its own waits by returning extra delay).
    private func sequence(_ steps: [(Double, () -> Void)]) {
        var t = 0.0
        for (delay, step) in steps { t += delay; DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: step) }
    }

    /// The sidebar as one line, e.g. "Alpha[A1 A2] Beta+[B1] P1 | T1 T2" (+: collapsed), for the drag test.
    fileprivate func sidebarLayout() -> String {
        let pool = browser.visibleTabs.filter { !$0.pinned }
        let rank = PinnedOrder.rank(browser.pinnedOrder)
        func name(_ id: UUID) -> String { browser.info(id)?.displayTitle ?? "?" }
        func walk(_ parent: UUID?) -> String {
            browser.pinnedChildren(of: parent, rank: rank).map { item -> String in
                switch item {
                case .tab(let id): return name(id)
                case .folder(let id):
                    let f = browser.folders.first { $0.id == id }
                    return "\(f?.name ?? "?")\(f?.collapsed == true ? "+" : "")[\(walk(id))]"
                }
            }.joined(separator: " ")
        }
        let today = pool.filter { $0.folderId == nil && !$0.listPinned }.map(\.displayTitle).joined(separator: " ")
        return "\(walk(nil)) | \(today)"
    }

    fileprivate func runSpacesTest() {
        let env = ProcessInfo.processInfo.environment
        let port = env["MELON_TEST_PORT"] ?? "18791"
        let log = { (s: String) in NSLog("[Melon] spaces-test: %@", s) }
        let switchTo = { (id: String) in self.model.activeSpaceId = id; self.browser.currentSpaceId = id }
        if env["MELON_TEST_PHASE"] == "seed" {
            // Three pages in each of the first three Spaces (the profile already has several).
            sequence([(6, { log("spaces: \(self.model.spaces.count)") })] + (0..<3).map { i in (3.0, {
                guard self.model.spaces.count > i else { return }
                switchTo(self.model.spaces[i].id)
                for k in 0..<3 { _ = self.browser.newTab(url: URL(string: "http://s\(i)-\(k).localhost:\(port)/?s=\(i)&k=\(k)")) }
            }) } + [
                (3, { if self.model.spaces.count > 1 { switchTo(self.model.spaces[1].id) }; log("seeded \(self.browser.tabs.count) tabs"); log("done") }),
            ])
            return
        }
        if env["MELON_TEST_PHASE"] == "pinwake" {
            // Three pinned tabs put to sleep, then one opened from the sidebar, for filming how its row wakes.
            var pins: [UUID] = []
            sequence([(6, {
                let folder = self.browser.newFolder(named: "Folder", edit: false)
                pins = (0..<3).map { k in
                    let id = self.browser.newTab(url: URL(string: "http://pin\(k).localhost:\(port)/"))
                    if k == 0 { self.browser.setListPinned(id, true) } else { self.browser.setFolder(id, folder) }
                    return id
                }
                _ = self.browser.newTab(url: URL(string: "http://today.localhost:\(port)/"))
            }), (6, { for id in pins { self.browser.hibernate(id) }
                       NSApp.activate(ignoringOtherApps: true); self.window?.orderFrontRegardless()
                       log("asleep \(pins.filter(self.browser.isAsleep).count)") }),
               (4, { log("waking"); self.browser.select(pins[1]) }),
               (3, { log("awake \(!self.browser.isAsleep(pins[1]))"); log("done") })])
            return
        }
        if env["MELON_TEST_PHASE"] == "layout" {
            sequence([(6, { log("layout \(self.sidebarLayout())"); log("done") })])
            return
        }
        if env["MELON_TEST_PHASE"] == "drags" {
            // A known sidebar for driving real drags from outside: Alpha (open) holds A1 and A2, Beta (closed) holds
            // B1, P1 is pinned loose, Today has T1 to T3. Every change to the layout is logged as one line.
            sequence([(6, {
                let tab = { (name: String) -> UUID in
                    let id = self.browser.newTab(url: URL(string: "http://\(name.lowercased()).localhost:\(port)/"), activate: false)
                    self.browser.renameTab(id, to: name); return id
                }
                let alpha = self.browser.newFolder(named: "Alpha", edit: false), beta = self.browser.newFolder(named: "Beta", edit: false)
                for n in ["A1", "A2"] { self.browser.setFolder(tab(n), alpha) }
                self.browser.setFolder(tab("B1"), beta)
                self.browser.toggleFolder(beta)
                self.browser.setListPinned(tab("P1"), true)
                for n in ["T1", "T2", "T3"] { _ = tab(n) }
                for t in self.browser.visibleTabs where t.customTitle == nil { self.browser.requestCloseTab(t.id, force: true) }
                NSApp.activate(ignoringOtherApps: true); self.window?.orderFrontRegardless()
                var last = ""
                Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
                    MainActor.assumeIsolated {
                        let line = self.sidebarLayout()
                        if line != last { last = line; log("layout \(line)") }
                    }
                }
                log("ready")
            })])
            return
        }
        if env["MELON_TEST_PHASE"] == "folders" {
            // A folder holding a tab and a folder that holds two more, beside a tab outside it: deleting the folder
            // closes the three tabs inside and both folders, and keeps the one outside.
            sequence([(6, {
                let outside = self.browser.newTab(url: URL(string: "http://out.localhost:\(port)/"))
                self.browser.setListPinned(outside, true)
                let top = self.browser.newFolder(named: "Top", edit: false), sub = self.browser.newFolder(named: "Sub", in: top, edit: false)
                for (k, f) in [top, sub, sub].enumerated() { self.browser.setFolder(self.browser.newTab(url: URL(string: "http://f\(k).localhost:\(port)/")), f) }
                let before = self.browser.tabs.count
                self.browser.deleteFolder(top)
                log("tabs \(before) -> \(self.browser.tabs.count), folders left \(self.browser.folders.filter { [top, sub].contains($0.id) }.count), outside kept \(self.browser.info(outside) != nil)")
                log("done")
            })])
            return
        }
        if env["MELON_TEST_PHASE"] == "ext" {
            // A fresh Space whose host Browser has emptied gets an extension (MELON_TEST_EXT) that opens and closes two
            // welcome tabs in it, as a synced extension does after its install; then Spaces are switched and a page opens.
            var fresh: String?, other: String?
            sequence([
                (6, { let before = Set(self.model.spaces.map(\.id)); other = self.browser.currentSpaceId
                      self.model.createSpace(name: "Fresh", folder: nil)
                      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { fresh = self.model.spaces.map(\.id).first { !before.contains($0) } } }),
                (3, { guard let s = fresh else { return log("no fresh Space") }
                      switchTo(s); let t = self.browser.newTab(url: URL(string: "http://first.localhost:\(port)/")); log("opened a page in the fresh Space")
                      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.browser.closeTab(t); log("closed it") } }),
                (4, { let id = EngineBridge.shared.engine?.loadExtension?(fromPath: env["MELON_TEST_EXT"] ?? "") ?? nil; log("extension loaded: \(id ?? "nil")") }),
                (8, { if let o = other { switchTo(o) }; if let t = self.browser.visibleTabs.first { self.browser.select(t.id) }; log("switched away") }),
                (2, { if let s = fresh { switchTo(s) }; _ = self.browser.newTab(url: URL(string: "http://second.localhost:\(port)/")); log("opened a page in the fresh Space again") }),
                (3, { if let o = other { switchTo(o) }; log("survived"); log("done") }),
            ])
            return
        }
        // Storm: from the first moment, before the Core has even sent the Spaces.
        var n = 0
        var newSpace: String?
        func tick() {
            n += 1
            let ids = self.model.spaces.map(\.id)
            if !ids.isEmpty { switchTo(ids[n % ids.count]) }
            if let t = self.browser.visibleTabs.randomElement() { self.browser.select(t.id) }
            if n == 40 { let before = Set(self.model.spaces.map(\.id)); self.model.createSpace(name: "New", folder: nil); log("created a Space")
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { newSpace = self.model.spaces.map(\.id).first { !before.contains($0) } } }
            if n == 50, let s = newSpace { switchTo(s); _ = self.browser.newTab(url: URL(string: "http://new.localhost:\(port)/")); log("opened a page in the new Space") }
            if n < 120 { DispatchQueue.main.asyncAfter(deadline: .now() + (n < 40 ? 0.15 : 0.5), execute: tick) }
            else { log("survived \(n) switches, \(self.browser.tabs.count) tabs, \(self.model.spaces.count) spaces"); log("done") }
        }
        DispatchQueue.main.async(execute: tick)
    }

    fileprivate func runCloseTest() {
        let leave = "<title>Unsaved draft</title><p>draft</p><script>addEventListener('beforeunload',e=>{e.preventDefault();e.returnValue=''})</script>"
        let stuck = "<title>Stuck page</title><script>addEventListener('beforeunload',()=>{for(;;){}})</script>"
        let keys = "<title>Keys</title><script>window.__grab=false;window.__got=0;window.__seen=0;addEventListener('keydown',e=>{if(!e.metaKey)return;if(window.__grab&&e.key==='/'){e.preventDefault();window.__got++}else window.__seen++})</script>"
        var a = UUID(), b = UUID(), c = UUID(), d = UUID(), e = UUID(), f = UUID()
        var t0 = Date()
        let exists = { (id: UUID) in self.browser.info(id) != nil }
        let quitOnly = ProcessInfo.processInfo.environment["MELON_TEST_ONLY"] == "quit"
        let checks: [(Double, () -> Void)] = [
            // 1. Leave site? → Stay keeps the tab; → Leave closes it.
            (0, { a = self.pageTab(leave) }),
            (3, { self.browser.host(for: a)?.evaluateJSWithGesture("1") { _ in } }),
            (1, { self.browser.requestCloseTab(a) }),
            (1.5, { self.answerModal("Stay", shot: "leave-site") }),
            (1, { self.closeLog("after Stay, tab still open: \(exists(a))") }),
            (0.5, { self.browser.host(for: a)?.evaluateJSWithGesture("1") { _ in }; self.browser.requestCloseTab(a) }),
            (1.5, { self.answerModal("Leave") }),
            (1, { self.closeLog("after Leave, tab still open: \(exists(a))") }),
            // 2. A page stuck in its handler can't keep its tab open.
            (0.5, { b = self.pageTab(stuck) }),
            (3, { self.browser.host(for: b)?.evaluateJSWithGesture("1") { _ in }
                  t0 = Date()
                  switch ProcessInfo.processInfo.environment["MELON_TEST_STUCK"] {
                  case "busy": self.browser.host(for: b)?.evaluateJS("setTimeout(()=>{for(;;){}},10);1") { _ in }
                               DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.browser.closeTab(b) }
                  case "plain": self.browser.closeTab(b)
                  default: self.browser.requestCloseTab(b)
                  } }),
            (3, { self.closeLog(String(format: "stuck page closed: %@ (asked %.1f s ago)", exists(b) ? "no" : "yes", Date().timeIntervalSince(t0))) }),
            // 3. A page that keeps opening alerts: from the second one it can be told to stop.
            (0.5, { c = self.pageTab("<title>Nagging page</title>")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                        self.browser.host(for: c)?.evaluateJS("setTimeout(()=>{for(let i=0;i<30;i++)alert('Again '+i)},50);1") { _ in } } }),
            (3.5, { self.answerModal("OK") }),
            (1, { if let m = self.modalButtons(), let box = m.buttons.first(where: { $0.title.hasPrefix("Don") }) {
                      box.state = .on; self.closeLog("second alert offers: \(box.title)"); self.shootModal("alert-loop")
                  } else { self.closeLog("second alert has no stop box") }
                  self.answerModal("OK") }),
            (1.5, { self.closeLog("dialog still up after stopping the page: \(NSApp.modalWindow != nil)") }),
            // 4. A hung page: Page Unresponsive, then Exit Page.
            (0.5, { d = self.pageTab("<title>Busy page</title><p>busy</p>") }),
            (3, { self.browser.host(for: d)?.evaluateJS("setTimeout(()=>{for(;;){}},300);1") { _ in } }),
            (1, { if let v = self.browser.host(for: d)?.view, let r = self.renderView(in: v) {
                      r.keyDown(with: self.keyEvent("a", 0, [])); r.keyDown(with: self.keyEvent("b", 11, []))
                      self.closeLog("sent keys to the busy page")
                  } }),
            (25, { self.closeLog("hung page sheet shown: \(self.window?.attachedSheet != nil)")
                   if self.window?.attachedSheet != nil { self.answerModal("Exit Page", shot: "hung-page") } }),
            (2, { self.closeLog("busy page tab kept after Exit Page: \(exists(d))") }),
            // 5. Shortcuts against a page that uses ⌘/ or not.
            (0.5, { e = self.pageTab(keys) }),
            (3, { guard let v = self.browser.host(for: e)?.view, let r = self.renderView(in: v) else { self.closeLog("no render view"); return }
                  self.window?.makeFirstResponder(r)
                  let sc = Shortcuts.shared
                  let ev = self.keyEvent("/", 44, [.command])
                  sc.setPriority(.melon, for: "toggleSidebar")
                  let hidden0 = self.sidebarHidden
                  self.closeLog("Prefer Melon: monitor takes ⌘/: \(self.handleShortcut(ev)), sidebar toggled: \(self.sidebarHidden != hidden0)")
                  sc.setPriority(.website, for: "toggleSidebar")
                  self.closeLog("Prefer Websites: monitor lets ⌘/ through: \(!self.handleShortcut(ev))")
                  let hidden1 = self.sidebarHidden
                  r.keyDown(with: ev)   // the page ignores it → comes back → Melon runs it
                  DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                      self.closeLog("page ignored ⌘/ → Melon ran it: \(self.sidebarHidden != hidden1)")
                      self.browser.host(for: e)?.evaluateJS("window.__grab=true;1") { _ in
                          let hidden2 = self.sidebarHidden
                          r.keyDown(with: ev)   // the page takes it → Melon doesn't
                          DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                              self.browser.host(for: e)?.evaluateJS("({got:window.__got})") { got in
                                  self.closeLog("page took ⌘/ (\(got ?? "?")) → Melon left it: \(self.sidebarHidden == hidden2)")
                                  sc.setPriority(.both, for: "toggleSidebar")
                                  let first = self.handleShortcut(ev), second = self.handleShortcut(ev)
                                  self.closeLog("Use Both: first press to page: \(!first), quick second press to Melon: \(second)")
                                  sc.reset("toggleSidebar")
                              }
                          }
                      }
                  } }),
        ]
        let quit: [(Double, () -> Void)] = [
            // 6. Quitting: Stay cancels, Leave quits.
            (quitOnly ? 0 : 4, { f = self.pageTab(leave) }),
            (3, { self.browser.host(for: f)?.evaluateJSWithGesture("1") { _ in }
                  self.closeLog("quitting (expect Leave site?)"); NSApp.terminate(nil) }),
            (1.5, { self.answerModal("Stay", shot: "quit-leave-site") }),
            (1.5, { self.closeLog("still running after Stay on quit") }),
            (0.5, { self.browser.host(for: f)?.evaluateJSWithGesture("1") { _ in }; NSApp.terminate(nil) }),
            (1.5, { self.closeLog("answering Leave: Melon should quit now"); self.answerModal("Leave") }),
        ]
        switch ProcessInfo.processInfo.environment["MELON_TEST_ONLY"] {
        case "quit": sequence(quit)
        case "hang": sequence(Array(checks[15...19]))   // section 4
        default: sequence(checks + quit)
        }
    }
}

// MARK: - --melon-test-batch2

extension MainWindowController {
    private func b2(_ s: String) { NSLog("[Melon] batch2-test: %@", s) }

    fileprivate func runBatch2Test() {
        let port = ProcessInfo.processInfo.environment["MELON_TEST_PORT"] ?? "18791"
        let base = "http://127.0.0.1:\(port)"
        func js(_ id: UUID, _ s: String, gesture: Bool = false, _ done: @escaping (String) -> Void = { _ in }) {
            guard let h = browser.host(for: id) else { done("no host"); return }
            if gesture { h.evaluateJSWithGesture(s) { done($0 ?? "nil") } } else { h.evaluateJS(s) { done($0 ?? "nil") } }
        }
        var t = UUID(), pip = UUID(), inline = UUID(), other = UUID(), fr = UUID(), evil = UUID(), safe = UUID(), bad = UUID()
        let only = ProcessInfo.processInfo.environment["MELON_TEST_ONLY"].flatMap { $0.isEmpty ? nil : $0 }
        var steps: [(String, Double, () -> Void)] = [
            // 1. A link from another app arrives as a GetURL Apple event, through the system, to this process.
            ("links", 0, {
                let ev = NSAppleEventDescriptor(eventClass: AEEventClass(kInternetEventClass), eventID: AEEventID(kAEGetURL),
                                                targetDescriptor: NSAppleEventDescriptor.currentProcess(),
                                                returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
                ev.setParam(NSAppleEventDescriptor(string: "\(base)/pixel.png?from=mail"), forKeyword: keyDirectObject)
                _ = try? ev.sendEvent(options: [.noReply], timeout: 5)
            }),
            ("links", 2, { self.b2("link from another app opened in Little Melon: \(self.littleArc.presentedURL?.absoluteString ?? "no")"); self.littleArc.dismiss() }),
            // 2. Downloads save without asking.
            ("download", 1, { t = self.browser.newTab(url: URL(string: "\(base)/notify.html")) }),
            ("download", 3, { js(t, "location.href='/dl.txt';({})", gesture: true) }),
            ("download", 3, {
                let d = DownloadsManager.shared.items.first { $0.filename.hasPrefix("melon-dl-test") }
                self.b2("download asked where to save: \(NSApp.modalWindow != nil || NSApp.windows.contains { $0 is NSSavePanel && $0.isVisible })")
                self.b2("download saved to: \(d?.localURL?.path ?? "none") state=\(String(describing: d?.state))")
            }),
            // 3. Notifications: a banner from the page reaches Notification Center; window.focus() brings its tab forward.
            ("notify", 0.5, {
                if let v = self.browser.host(for: t)?.view {
                    EngineBridge.shared.engine?.setPermission?(forView: v, url: "\(base)/notify.html", type: "notifications", state: "allow")
                }
            }),
            ("notify", 1, { js(t, "window.show(false)") { self.b2("notification permission in page: \($0)") } }),
            ("notify", 2, {
                UNUserNotificationCenterShim.delivered { titles in self.b2("delivered notifications: \(titles)") }
                UNUserNotificationCenter.current().getNotificationSettings { s in
                    let st = s.authorizationStatus.rawValue
                    DispatchQueue.main.async { self.b2("macOS notification permission for Melon (0 not asked, 1 denied, 2 allowed, 3 provisional): \(st)") }
                }
            }),
            ("notify", 0.5, { js(t, "window.show(true)") { _ in } }),
            ("notify", 2.5, {
                let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep"); p.arguments = ["-f", "Melon Helper \\(Alerts\\)"]
                let pipe = Pipe(); p.standardOutput = pipe; try? p.run(); p.waitUntilExit()
                self.b2("alerts helper running: \(!(String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "").isEmpty)")
            }),
            ("notify", 0.5, { other = self.browser.newTab(url: URL(string: "\(base)/pixel.png?other")) }),
            ("notify", 2, { js(t, "window.focus();({})", gesture: true) }),
            ("notify", 1.5, { self.b2("window.focus() brought its tab forward: \(self.browser.activeTabId == t)") }),
            // 4. Content blocking: a listed third-party domain is blocked; exempting the site lets it load.
            ("ads", 0.5, { t = self.browser.newTab(url: URL(string: "\(base)/ads.html")) }),
            ("ads", 4, { js(t, "window.res()") { self.b2("ads blocked (tracker 0, own 1): \($0)") }
                         ContentBlocker.shared.setBlocking(false, for: "127.0.0.1") }),
            ("ads", 3, { self.browser.reload() }),
            ("ads", 3, { js(t, "window.res()") { self.b2("site exempted (tracker 1): \($0)") }
                         ContentBlocker.shared.setBlocking(true, for: "127.0.0.1") }),
            // 5. An extension whose button opens its side panel.
            ("panel", 1, {
                let path = ProcessInfo.processInfo.environment["MELON_TEST_EXT"] ?? ""
                let id = EngineBridge.shared.engine?.loadExtension?(fromPath: path) ?? nil
                self.b2("side panel extension loaded: \(id ?? "nil")")
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                    guard let id, let v = self.browser.activeTabId.flatMap({ self.browser.host(for: $0)?.view }) else { return }
                    let popup = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: id, inActiveView: v) ?? nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        self.b2("toolbar click opened the side panel: \(SidePanelWindow.shared.currentExtId == id) (popup: \(popup != nil))")
                        SidePanelWindow.close()
                    }
                }
            }),
            // 6. Automatic Picture in Picture: a playing video pops out on a tab switch, not a playsinline one.
            ("pip", 5, { pip = self.browser.newTab(url: URL(string: "\(base)/video-pip.html")) }),
            ("pip", 3, { js(pip, "window.startPlay().then(x=>({playing:x}))", gesture: true) { self.b2("video started: \($0)") } }),
            ("pip", 1, { other = self.browser.newTab(url: URL(string: "\(base)/pixel.png?pip")) }),
            ("pip", 2, { js(pip, "({pip: !!document.pictureInPictureElement})") { self.b2("switching away put the video in PiP: \($0)") } }),
            ("pip", 0.5, { self.browser.select(pip) }),
            ("pip", 1.5, { js(pip, "({pip: !!document.pictureInPictureElement})") { self.b2("coming back took it out: \($0)") } }),
            ("pip", 0.5, { inline = self.browser.newTab(url: URL(string: "\(base)/video-inline.html")) }),
            ("pip", 3, { js(inline, "window.startPlay().then(x=>x)", gesture: true) }),
            ("pip", 1, { self.browser.select(other) }),
            ("pip", 2, { js(inline, "({pip: !!document.pictureInPictureElement})") { self.b2("playsinline video stayed in the page (pip false): \($0)") } }),
            // 7. Translation (run with MELON_UI_googleTranslate=1): a French page is offered and translated by Google.
            ("translate", 0.5, { fr = self.browser.newTab(url: URL(string: "\(base)/fr.html")) }),
            ("translate", 4, {
                let card = self.browser.hostView?.subviews.first { ($0 as? PromptCard)?.promptId == "translate" }
                self.b2("translate offer shown: \(card != nil)")
                PageTranslator.shared.toggle(self.browser)
            }),
            ("translate", 6, { js(fr, "({h: document.querySelector('h1').textContent, p: document.getElementById('p1').textContent, p2: document.getElementById('p2').innerHTML, link: !!document.getElementById('lnk'), code: document.getElementById('code').textContent})") { self.b2("after translating: \($0)") } }),
            ("translate", 0.5, { PageTranslator.shared.toggle(self.browser) }),
            ("translate", 1, { js(fr, "({p: document.getElementById('p1').textContent.slice(0,40)})") { self.b2("show original: \($0)") } }),
            // 8. Password sync's engine side: a login written to a profile's store reads back, seals and opens.
            ("pwsync", 1, {
                let n = EngineBridge.shared.engine?.importPasswords?([["origin": "https://sync-test.example/", "username": "melon", "password": "s3cret-test"]],
                                                                     intoProfileId: "default") ?? 0
                self.b2("imported \(n) test login")
            }),
            ("pwsync", 2, {
                EngineBridge.shared.engine?.exportPasswords?(forProfileId: "default") { list in
                    DispatchQueue.main.async {
                        let mine = list.first { $0["origin"] as? String == "https://sync-test.example/" }
                        self.b2("exported \(list.count) login(s); test login read back: \(mine?["password"] as? String == "s3cret-test")")
                        let k = Keyring.new(accountId: "test", recoveryKey: Vault.newRecoveryKey())
                        let plain = JSONValue.parse(CloudSync.canonical(mine ?? [:])) ?? .null
                        let box = (try? Vault.sealRecord(k, collection: "passwords", id: "x", data: plain))?.jsonValue.canonical ?? ""
                        let back = JSONValue.parse(box).flatMap { Vault.openRecord(k, collection: "passwords", id: "x", record: $0) }
                        self.b2("sealed record hides the password: \(!box.contains("s3cret")) and opens: \(back?["password"]?.stringValue == "s3cret-test")")
                        EngineBridge.shared.engine?.removePasswords?([["origin": "https://sync-test.example/", "username": "melon"]], fromProfileId: "default")
                    }
                }
            }),
            ("pwsync", 2, {
                EngineBridge.shared.engine?.exportPasswords?(forProfileId: "default") { list in
                    DispatchQueue.main.async { self.b2("after removing it: \(list.contains { $0["origin"] as? String == "https://sync-test.example/" } ? "still there" : "gone")") }
                }
            }),
            // 9. Google services (run against lab2's fake Safe Browsing API with MELON_UI_googleSafeBrowsing=1, and a local
            //    list holding bad.localhost): Google's verdicts, Melon's list, and Cast as this launch has it.
            ("google", 6, { evil = self.browser.newTab(url: URL(string: "http://evil.localhost:\(port)/fr.html")) }),
            ("google", 3, { js(evil, "({title: document.title})") { self.b2("Google-listed phishing site: \($0)") } }),
            ("google", 0.5, { safe = self.browser.newTab(url: URL(string: "http://safe.localhost:\(port)/fr.html")) }),
            ("google", 3, { js(safe, "({title: document.title})") { self.b2("prefix match Google cleared: \($0)") } }),
            ("google", 0.5, { bad = self.browser.newTab(url: URL(string: "http://bad.localhost:\(port)/fr.html")) }),
            ("google", 3, { js(bad, "({title: document.title})") { self.b2("site on Melon's list: \($0)") } }),
            ("google", 0.5, {
                EngineBridge.shared.engine?.setSafeBrowsing?(localList: false, google: true, apiKey: GoogleServices.safeBrowsingKey)
                self.browser.closeTab(bad, force: true)
                bad = self.browser.newTab(url: URL(string: "http://bad.localhost:\(port)/fr.html?again"))
            }),
            ("google", 3, { js(bad, "({title: document.title})") { self.b2("same site with Melon's list off: \($0)") } }),
            ("google", 0.5, { self.b2("Cast available: \(self.browser.host(for: safe)?.canCast() ?? false)") }),
            ("done", 1, { self.b2("done") }),
        ]
        if let only { steps = steps.filter { $0.0 == only || $0.0 == "done" } }
        var at = 0.0
        for s in steps { at += s.1; DispatchQueue.main.asyncAfter(deadline: .now() + at, execute: s.2) }
        _ = (other, inline, evil, safe, bad)
    }
}

import UserNotifications
import CryptoKit

/// Test helpers that read system state for --melon-test-batch2.
enum UNUserNotificationCenterShim {
    static func delivered(_ done: @escaping @MainActor ([String]) -> Void) {
        UNUserNotificationCenter.current().getDeliveredNotifications { list in
            let titles = list.map(\.request.content.title)
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: list.filter { $0.request.content.title.hasPrefix("Melon test") }.map(\.request.identifier))
            DispatchQueue.main.async { done(titles) }
        }
    }
}


