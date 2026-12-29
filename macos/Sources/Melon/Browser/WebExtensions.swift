import AppKit
import WebKit

/// Real Web Extension support via Apple's `WKWebExtension` (macOS 15.4+).
/// Loads and RUNS actual extensions — background pages, content scripts, popups, and the
/// `browser.*`/`chrome.*` APIs — in the same WKWebView surface Melon already uses. No Chromium
/// needed; this is the WebExtensions standard (broadly Chrome-MV3-compatible).
///
/// Melon's tabs/window are conformed to `WKWebExtensionTab`/`WKWebExtensionWindow` (below) so the
/// `tabs`, `windows`, and `action` APIs work against real Melon tabs.
@available(macOS 15.4, *)
@MainActor
final class WebExtensionsManager: NSObject, ObservableObject, WKWebExtensionControllerDelegate {
    static let shared = WebExtensionsManager()

    let controller: WKWebExtensionController
    weak var browser: BrowserModel?
    private(set) lazy var windowAdapter = ExtWindowAdapter(manager: self)

    /// UI list of loaded extensions.
    @Published private(set) var items: [ExtItem] = []
    /// Extension ids currently being installed (show a spinner until they appear in `items`).
    @Published private(set) var installing: Set<String> = []
    /// Extension ids the user pinned to the address-bar toolbar (persisted).
    @Published private(set) var pinnedIds: Set<String> = []

    private var contexts: [String: WKWebExtensionContext] = [:]   // keyed by folder path
    private var tabAdapters: [UUID: ExtTabAdapter] = [:]
    private let store = AppPaths.support.appendingPathComponent("extensions.json")
    private let pinnedKey = "melon.pinnedExtensions"

    override init() {
        controller = WKWebExtensionController(configuration: .default())
        super.init()
        controller.delegate = self
        pinnedIds = Set(UserDefaults.standard.stringArray(forKey: pinnedKey) ?? [])
        if onEngine {
            // The engine owns extension persistence (reloaded on bring-up); just mirror its list.
            EngineBridge.shared.engine?.observeExtensions { [weak self] in Task { @MainActor in self?.refresh() } }
            refresh()
            // When an engine-side install fails, clear that id's spinner and tell the user the reason
            // (otherwise a failed "Add to Melon" silently spins until a timeout — the Adobe-extension case).
            NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionInstallFailed"),
                                                   object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    let id = note.userInfo?["id"] as? String
                    if let id { self.installing.remove(id) }
                    let msg = (note.userInfo?["message"] as? String) ?? L10n.t("The extension couldn't be installed.")
                    self.lastInstallError = msg
                    let a = NSAlert()
                    a.messageText = L10n.t("Couldn't install extension")
                    a.informativeText = msg
                    a.alertStyle = .warning
                    a.addButton(withTitle: L10n.t("OK"))
                    a.runModal()
                }
            }
            // Installed (the person said yes before it was): end the spinner, let open pages pick it up.
            NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionInstalled"),
                                                   object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, let id = note.userInfo?["id"] as? String else { return }
                    if self.installing.remove(id) != nil { self.browser?.reloadAllTabs() }
                }
            }
            NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionInstallCanceled"),
                                                   object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, let id = note.userInfo?["id"] as? String else { return }
                    self.installing.remove(id)
                }
            }
        } else {
            loadPersisted()
        }
    }

    /// The most recent install failure message (for surfacing in the UI), if any.
    @Published private(set) var lastInstallError: String?

    /// Extensions pinned to the toolbar (in `items`, in the pinned set).
    var pinnedItems: [ExtItem] { items.filter { pinnedIds.contains($0.id) } }
    func isPinned(_ id: String) -> Bool { pinnedIds.contains(id) }
    func togglePinned(_ id: String) {
        if pinnedIds.contains(id) { pinnedIds.remove(id) } else { pinnedIds.insert(id) }
        UserDefaults.standard.set(Array(pinnedIds), forKey: pinnedKey)
    }

    /// Wire the manager to the active browser/window and announce existing tabs to extensions.
    func attach(browser: BrowserModel) {
        self.browser = browser
        controller.didOpenWindow(windowAdapter)
        controller.didFocusWindow(windowAdapter)
        for t in browser.tabs { controller.didOpenTab(adapter(for: t.id)) }
        if let a = browser.activeTabId { controller.didActivateTab(adapter(for: a), previousActiveTab: nil) }
        // If extensions are already loaded, reload tabs so their content scripts inject now.
        if !contexts.isEmpty { browser.reloadAllTabs() }
    }

    // MARK: - Adapters

    func adapter(for id: UUID) -> ExtTabAdapter {
        if let a = tabAdapters[id] { return a }
        let a = ExtTabAdapter(tabId: id, manager: self); tabAdapters[id] = a; return a
    }

    // MARK: - Tab lifecycle (called by BrowserModel)

    func tabOpened(_ id: UUID)   { controller.didOpenTab(adapter(for: id)) }
    func tabClosed(_ id: UUID)   { controller.didCloseTab(adapter(for: id), windowIsClosing: false); tabAdapters[id] = nil }
    func tabActivated(_ id: UUID, previous: UUID?) {
        controller.didActivateTab(adapter(for: id), previousActiveTab: previous.map { adapter(for: $0) })
    }
    func tabChanged(_ id: UUID) {
        controller.didChangeTabProperties([.URL, .title, .loading], for: adapter(for: id))
    }

    // MARK: - Install / load

    /// True when extensions should run on the Chromium engine (its //extensions) rather than WKWebExtension.
    private var onEngine: Bool { EngineBridge.shared.isAvailable }

    func installFromFolder(_ url: URL) {
        if onEngine {
            _ = EngineBridge.shared.engine?.loadExtension?(fromPath: url.path)
            refresh(); browser?.reloadAllTabs(); return
        }
        Task { await load(path: url.path, persist: true) }
    }

    /// Install from the Chrome Web Store by URL or 32-char extension ID. WKWebExtension can't use the
    /// store's own (Chrome-only) install button, so we fetch the .crx from Google's CRX endpoint,
    /// strip the CRX header to a .zip, and load it (WKWebExtension accepts a ZIP resourceBaseURL).
    func installFromWebStore(_ idOrURL: String) {
        guard let id = Self.extensionID(from: idOrURL) else {
            NSLog("%@", "[Melon] web store install: couldn't find an extension id in '\(idOrURL)'"); return
        }
        if onEngine {
            // The engine downloads the CRX, asks the person (ExtensionPrompts), installs it into its Profile, then
            // fires observeExtensions → refresh() (which clears `installing`). Show a spinner meanwhile.
            installing.insert(id)
            EngineBridge.shared.engine?.installExtension(fromWebStoreId: id)
            // Safety: clear the spinner after a while even if the install silently failed (e.g. a CRX the
            // store won't serve to us — some enterprise/Adobe items), so it doesn't spin forever.
            DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
                if self?.items.contains(where: { $0.id == id }) == false { self?.installing.remove(id) }
            }
            return
        }
        // prodversion must be reasonably current — the update server returns HTTP 204 (empty) for a
        // stale version (e.g. 120.x), which would download a 0-byte "CRX". Keep this within ~1 major
        // of the engine tree (Chromium 148).
        let endpoint = "https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3&prodversion=148.0.0.0&x=id%3D\(id)%26installsource%3Dondemand%26uc"
        guard let url = URL(string: endpoint) else { return }
        Task {
            do {
                let (data, _) = try await URLSession.shared.data(from: url)
                let zip = Self.crxToZip(data)
                let dir = AppPaths.support.appendingPathComponent("extensions", isDirectory: true)
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let zipURL = dir.appendingPathComponent("\(id).zip")
                try zip.write(to: zipURL)
                await load(path: zipURL.path, persist: true)
            } catch {
                NSLog("%@", "[Melon] web store install failed: \(error.localizedDescription)")
            }
        }
    }

    /// Extract a 32-char (a–p) Web Store extension id from a URL or raw id.
    static func extensionID(from s: String) -> String? {
        if let r = s.range(of: "[a-p]{32}", options: .regularExpression) { return String(s[r]) }
        return nil
    }

    /// CRX (v2/v3) → ZIP by stripping the signature header. Returns input unchanged if not a CRX.
    static func crxToZip(_ data: Data) -> Data {
        let b = [UInt8](data)
        guard b.count > 16, b[0] == 0x43, b[1] == 0x72, b[2] == 0x32, b[3] == 0x34 else { return data } // "Cr24"
        func u32(_ i: Int) -> Int { Int(b[i]) | Int(b[i+1])<<8 | Int(b[i+2])<<16 | Int(b[i+3])<<24 }
        let version = u32(4)
        let start: Int
        if version == 3 {
            start = 12 + u32(8)                      // magic+version+headerSize, then header
        } else {                                     // CRX2: magic+version+pubKeyLen+sigLen, then key+sig
            start = 16 + u32(8) + u32(12)
        }
        guard start < b.count else { return data }
        return data.subdata(in: start..<data.count)
    }

    private func loadPersisted() {
        let paths = (try? JSONDecoder().decode([String].self, from: Data(contentsOf: store))) ?? []
        for p in paths { Task { await load(path: p, persist: false) } }
    }

    private func load(path: String, persist: Bool) async {
        let url = URL(fileURLWithPath: path)
        do {
            let ext = try await WKWebExtension(resourceBaseURL: url)
            let context = WKWebExtensionContext(for: ext)
            // NOTE: do NOT set context.baseURL — assigning a custom scheme deadlocks the main thread.
            // Grant everything the extension requests so it runs without prompts (dev browser).
            for p in ext.requestedPermissions { context.setPermissionStatus(.grantedExplicitly, for: p) }
            for m in ext.requestedPermissionMatchPatterns { context.setPermissionStatus(.grantedExplicitly, for: m) }
            try controller.load(context)
            contexts[path] = context
            if persist { persistPaths() }
            refresh()
            browser?.reloadAllTabs()
            NSLog("%@", "[Melon] extension loaded: \(ext.displayName ?? path)")
        } catch {
            NSLog("%@", "[Melon] extension load failed (\(path)): \(error.localizedDescription)")
        }
    }

    func setEnabled(_ item: ExtItem, _ enabled: Bool) {
        if onEngine { EngineBridge.shared.engine?.setExtension(item.id, enabled: enabled); refresh(); browser?.reloadAllTabs(); return }
        guard let ctx = contexts[item.id] else { return }
        if enabled { Log.attempt("extension load") { try controller.load(ctx) } } else { Log.attempt("extension unload") { try controller.unload(ctx) } }
        refresh()
    }

    func remove(_ item: ExtItem) {
        if onEngine { EngineBridge.shared.engine?.removeExtension(item.id); refresh(); return }
        if let ctx = contexts[item.id] { Log.attempt("extension unload") { try controller.unload(ctx) } }
        contexts[item.id] = nil
        persistPaths(); refresh()
    }

    func openOptions(_ item: ExtItem) {
        if onEngine {
            // Always open the extension's options page as a REAL Melon tab on its chrome-extension://
            // origin — NEVER a standalone Chrome-style window. The host-Browser tab gets the extension's
            // bindings (via TabHelpers) so the page works, whether it declared open_in_tab or options_ui.
            if let s = item.optionsURL, let url = URL(string: s) { browser?.newTab(url: url) }
            return
        }
        guard let ctx = contexts[item.id], let url = ctx.webExtension.hasOptionsPage ? ctx.optionsPageURL : nil else { return }
        browser?.newTab(url: url)
    }

    private func persistPaths() {
        Log.attempt("save extension list") { try JSONEncoder().encode(Array(contexts.keys)).write(to: store, options: .atomic) }
    }

    private func refresh() {
        if onEngine, let engine = EngineBridge.shared.engine {
            items = engine.listExtensions().compactMap { d in
                guard let id = d["id"] as? String, let name = d["name"] as? String else { return nil }
                var icon: NSImage? = nil
                if let data = engine.extensionActionIconPNG?(id, size: 32) ?? nil { icon = NSImage(data: data) }
                let opts = d["optionsURL"] as? String
                return ExtItem(id: id, name: name,
                               version: d["version"] as? String ?? "",
                               enabled: d["enabled"] as? Bool ?? true,
                               icon: icon,
                               hasOptions: opts?.isEmpty == false,
                               optionsURL: opts,
                               optionsInTab: d["optionsInTab"] as? Bool ?? false,
                               hasSidePanel: engine.extensionHasSidePanel?(id) ?? false,
                               needsPermissions: d["needsPermissions"] as? Bool ?? false)
            }.sorted { $0.name < $1.name }
            installing.subtract(items.map { $0.id })   // anything that appeared is no longer "installing"
            return
        }
        items = contexts.map { (path, ctx) in
            ExtItem(id: path,
                    name: ctx.webExtension.displayName ?? L10n.t("Extension"),
                    version: ctx.webExtension.displayVersion ?? "",
                    enabled: ctx.isLoaded,
                    icon: ctx.webExtension.icon(for: CGSize(width: 32, height: 32)),
                    hasOptions: ctx.webExtension.hasOptionsPage)
        }.sorted { $0.name < $1.name }
    }

    /// Action (toolbar button) for the active tab, per loaded extension.
    func actions() -> [(ExtItem, WKWebExtension.Action)] {
        guard let aid = browser?.activeTabId else { return [] }
        let tab = adapter(for: aid)
        return contexts.compactMap { (path, ctx) in
            guard ctx.isLoaded, let action = ctx.action(for: tab) else { return nil }
            let item = items.first { $0.id == path } ?? ExtItem(id: path, name: ctx.webExtension.displayName ?? "", version: "", enabled: true, icon: nil)
            return (item, action)
        }
    }

    // MARK: - WKWebExtensionControllerDelegate

    func webExtensionController(_ c: WKWebExtensionController, openWindowsFor ctx: WKWebExtensionContext) -> [any WKWebExtensionWindow] {
        [windowAdapter]
    }
    func webExtensionController(_ c: WKWebExtensionController, focusedWindowFor ctx: WKWebExtensionContext) -> (any WKWebExtensionWindow)? {
        windowAdapter
    }
    func webExtensionController(_ c: WKWebExtensionController, openNewTabUsing config: WKWebExtension.TabConfiguration,
                                for ctx: WKWebExtensionContext, completionHandler: @escaping ((any WKWebExtensionTab)?, (any Error)?) -> Void) {
        guard let browser else { completionHandler(nil, nil); return }
        let id = browser.newTab(url: config.url)
        completionHandler(adapter(for: id), nil)
    }
    func webExtensionController(_ c: WKWebExtensionController, openOptionsPageFor ctx: WKWebExtensionContext,
                                completionHandler: @escaping ((any Error)?) -> Void) {
        if ctx.webExtension.hasOptionsPage, let url = ctx.optionsPageURL { browser?.newTab(url: url) }
        completionHandler(nil)
    }
    func webExtensionController(_ c: WKWebExtensionController, promptForPermissions perms: Set<WKWebExtension.Permission>,
                                in tab: (any WKWebExtensionTab)?, for ctx: WKWebExtensionContext,
                                completionHandler: @escaping (Set<WKWebExtension.Permission>, Date?) -> Void) {
        completionHandler(perms, nil)   // auto-grant
    }
    func webExtensionController(_ c: WKWebExtensionController, promptForPermissionToAccess urls: Set<URL>,
                                in tab: (any WKWebExtensionTab)?, for ctx: WKWebExtensionContext,
                                completionHandler: @escaping (Set<URL>, Date?) -> Void) {
        completionHandler(urls, nil)
    }
    func webExtensionController(_ c: WKWebExtensionController, promptForPermissionMatchPatterns patterns: Set<WKWebExtension.MatchPattern>,
                                in tab: (any WKWebExtensionTab)?, for ctx: WKWebExtensionContext,
                                completionHandler: @escaping (Set<WKWebExtension.MatchPattern>, Date?) -> Void) {
        completionHandler(patterns, nil)
    }
    func webExtensionController(_ c: WKWebExtensionController, presentActionPopup action: WKWebExtension.Action,
                                for ctx: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        NotificationCenter.default.post(name: .melonPresentExtensionPopup, object: action)
        completionHandler(nil)
    }
}

/// The engine asks here before an extension is installed (Web Store page, ID/URL, sync, import), or removed because a
/// Web Store page's button was clicked. Not tied to WebExtensionsManager: it has to answer on every macOS version.
@MainActor
final class ExtensionPrompts {
    static let shared = ExtensionPrompts()

    private struct Request {
        let info: [String: Any]
        let reply: (Bool) -> Void
    }
    private var queue: [Request] = []
    private var asking = false
    private var started = false
    /// Extensions brought over by an import (approved in the other browser): one count per profile they go into.
    private var preApproved: [String: Int] = [:]

    func preApprove(_ ids: [String]) { for id in ids { preApproved[id, default: 0] += 1 } }

    private func takeApproval(_ id: String) -> Bool {
        guard let n = preApproved[id] else { return false }
        preApproved[id] = n > 1 ? n - 1 : nil
        return true
    }

    func start() {
        guard !started, let engine = EngineBridge.shared.engine else { return }
        started = true
        engine.setExtensionPromptObserver? { [weak self] info, reply in
            MainActor.assumeIsolated { self?.ask(Request(info: info, reply: reply)) }
        }
        // A download that failed never reaches the question: drop its approval.
        NotificationCenter.default.addObserver(forName: Notification.Name("MelonExtensionInstallFailed"),
                                               object: nil, queue: .main) { [weak self] note in
            MainActor.assumeIsolated {
                if let id = note.userInfo?["id"] as? String { _ = self?.takeApproval(id) }
            }
        }
    }

    private func ask(_ request: Request) {
        // Only the app's own requests can use an import's approval, never a web page's.
        if request.info["source"] as? String == "shell", request.info["kind"] as? String == "install",
           let id = request.info["id"] as? String, takeApproval(id) {
            request.reply(true)
            return
        }
        queue.append(request)
        next()
    }

    /// One question at a time, and not inside the engine's call.
    private func next() {
        DispatchQueue.main.async { [self] in
            guard !asking, !queue.isEmpty else { return }
            asking = true
            let request = queue.removeFirst()
            request.reply(confirm(request.info))
            asking = false
            next()
        }
    }

    private func confirm(_ info: [String: Any]) -> Bool {
        let name = (info["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? L10n.t("this extension")
        let removing = info["kind"] as? String == "remove"
        let widening = info["kind"] as? String == "permissions"
        let a = NSAlert()
        if removing {
            a.messageText = L10n.t("Remove “{name}”?", ["name": name])
            a.informativeText = L10n.t("The extension and its data are removed from this profile.")
        } else {
            let warnings = info["warnings"] as? [String] ?? []
            a.messageText = widening ? L10n.t("“{name}” was updated and needs new permissions", ["name": name]) : L10n.t("Add “{name}” to Melon?", ["name": name])
            a.informativeText = warnings.isEmpty
                ? L10n.t("It doesn't ask for any special permissions.")
                : L10n.t("It can:\n\n• ") + warnings.joined(separator: "\n• ")
            if let png = info["icon"] as? Data, let icon = NSImage(data: png) { a.icon = icon }
        }
        a.addButton(withTitle: removing ? L10n.t("Remove") : widening ? L10n.t("Allow and turn on") : L10n.t("Add extension")).keyEquivalent = ""   // Return must not accept
        a.addButton(withTitle: L10n.t("Cancel"))
        return a.runModal() == .alertFirstButtonReturn
    }
}

/// UI model for one loaded extension.
struct ExtItem: Identifiable, Equatable {
    let id: String          // folder path
    var name: String
    var version: String
    var enabled: Bool
    var icon: NSImage?
    var hasOptions: Bool = false
    var optionsURL: String?
    /// The extension declares its options page should open as a full TAB (Chrome's `open_in_tab`).
    var optionsInTab: Bool = false
    /// The extension registers a side panel (chrome.sidePanel / manifest side_panel).
    var hasSidePanel: Bool = false
    /// Turned off because an update asks for more permissions; turning it on shows them first.
    var needsPermissions: Bool = false
    static func == (l: ExtItem, r: ExtItem) -> Bool { l.id == r.id && l.enabled == r.enabled }
}

extension Notification.Name {
    static let melonPresentExtensionPopup = Notification.Name("melon.presentExtensionPopup")
}

// MARK: - Tab adapter

@available(macOS 15.4, *)
@MainActor
final class ExtTabAdapter: NSObject, WKWebExtensionTab {
    let tabId: UUID
    weak var manager: WebExtensionsManager?
    init(tabId: UUID, manager: WebExtensionsManager) { self.tabId = tabId; self.manager = manager }

    private var info: TabInfo? { manager?.browser?.info(tabId) }

    func window(for context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { manager?.windowAdapter }
    func indexInWindow(for context: WKWebExtensionContext) -> Int {
        manager?.browser?.tabs.firstIndex { $0.id == tabId } ?? 0
    }
    func webView(for context: WKWebExtensionContext) -> WKWebView? { manager?.browser?.underlyingWebView(tabId) }
    func title(for context: WKWebExtensionContext) -> String? { info?.title }
    func url(for context: WKWebExtensionContext) -> URL? { info?.url.isEmpty == false ? URL(string: info!.url) : nil }
    func isSelected(for context: WKWebExtensionContext) -> Bool { manager?.browser?.activeTabId == tabId }
    func isLoadingComplete(for context: WKWebExtensionContext) -> Bool { !(info?.isLoading ?? false) }

    func loadURL(_ url: URL, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        manager?.browser?.host(for: tabId)?.load(url); completionHandler(nil)
    }
    func reload(fromOrigin: Bool, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        manager?.browser?.host(for: tabId)?.reload(); completionHandler(nil)
    }
    func goBack(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        manager?.browser?.host(for: tabId)?.goBack(); completionHandler(nil)
    }
    func goForward(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        manager?.browser?.host(for: tabId)?.goForward(); completionHandler(nil)
    }
    func setSelected(_ selected: Bool, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        if selected { manager?.browser?.select(tabId) }; completionHandler(nil)
    }
    func close(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        manager?.browser?.closeTab(tabId); completionHandler(nil)
    }
}

// MARK: - Window adapter

@available(macOS 15.4, *)
@MainActor
final class ExtWindowAdapter: NSObject, WKWebExtensionWindow {
    weak var manager: WebExtensionsManager?
    init(manager: WebExtensionsManager) { self.manager = manager }

    func tabs(for context: WKWebExtensionContext) -> [any WKWebExtensionTab] {
        (manager?.browser?.tabs ?? []).map { manager!.adapter(for: $0.id) }
    }
    func activeTab(for context: WKWebExtensionContext) -> (any WKWebExtensionTab)? {
        guard let id = manager?.browser?.activeTabId else { return nil }
        return manager?.adapter(for: id)
    }
    func windowType(for context: WKWebExtensionContext) -> WKWebExtension.WindowType { .normal }
    func windowState(for context: WKWebExtensionContext) -> WKWebExtension.WindowState { .normal }
    func isPrivate(for context: WKWebExtensionContext) -> Bool { false }
    func frame(for context: WKWebExtensionContext) -> CGRect { NSApp.mainWindow?.frame ?? .zero }
    func screenFrame(for context: WKWebExtensionContext) -> CGRect { NSApp.mainWindow?.screen?.frame ?? .zero }
}

/// Hosts an extension OPTIONS page (an engine-provided extension WebContents view) in its own window.
@MainActor
final class ExtensionOptionsWindow: NSObject, NSWindowDelegate {
    static let shared = ExtensionOptionsWindow()
    private var windows: [NSWindow] = []
    private var closeHandlers: [ObjectIdentifier: () -> Void] = [:]

    static func show(_ view: NSView, title: String, onClose: @escaping () -> Void) {
        shared.present(view, title: title, onClose: onClose)
    }

    private func present(_ view: NSView, title: String, onClose: @escaping () -> Void) {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 620),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable],
                           backing: .buffered, defer: false)
        win.title = title
        win.isReleasedWhenClosed = false
        win.delegate = self
        view.frame = win.contentView?.bounds ?? view.frame
        view.autoresizingMask = [.width, .height]
        win.contentView?.addSubview(view)
        win.center()
        win.makeKeyAndOrderFront(nil)
        windows.append(win)
        closeHandlers[ObjectIdentifier(win)] = onClose
    }

    func windowWillClose(_ notification: Notification) {
        guard let win = notification.object as? NSWindow else { return }
        windows.removeAll { $0 === win }
        closeHandlers.removeValue(forKey: ObjectIdentifier(win))?()
    }
}
