import AppKit
import ObjectiveC.runtime

/// The seam to the Chromium engine. The engine is built separately (see
/// `engine/`) into a `Melon.framework` that exposes a C/ObjC++ API for creating Chromium
/// `WebContents` views with the full `//chrome` + `//extensions` MV3 stack. Until that framework
/// is present and linked, `isAvailable` is false and the app uses `WKWebTab` (real browsing, no
/// extensions) so the entire native UI is usable and verifiable today.
///
/// This deliberately does NOT fake an embedding. When the framework lands, `MelonEngine` (its
/// ObjC++ class) is loaded via `NSClassFromString` and `bridge` is wired to it — no other Swift
/// changes. The contract below is the integration target the engine work (next milestone) builds.
@MainActor
final class EngineBridge {
    static let shared = EngineBridge()

    /// Set MELON_FORCE_ENGINE=1 to require the engine path (fails loudly if the framework is absent
    /// rather than silently falling back) — used when validating an engine build.
    private let forced = ProcessInfo.processInfo.environment["MELON_FORCE_ENGINE"] == "1"

    /// The loaded engine, or nil when the framework isn't linked yet.
    let engine: MelonEngineProtocol?

    private init() {
        // The framework's principal class, looked up dynamically so the shell links without it.
        // The ObjC `MelonEngine` implements every MelonEngineProtocol selector but cannot formally
        // declare the (Swift-defined) protocol — so we register the conformance on the class at
        // runtime (objc class_addProtocol) before the `as?` existential cast, which otherwise fails
        // even though the instance responds to every method.
        guard let cls = NSClassFromString("MelonEngine") as? NSObject.Type else {
            engine = nil
            if forced {
                NSLog("[Melon] MELON_FORCE_ENGINE=1 but Melon.framework (MelonEngine) is not loaded — build/embed the engine first.")
            }
            return
        }
        let proto = objc_getProtocol("MelonEngineProtocol") ?? NSProtocolFromString("MelonEngineProtocol")
        if let proto { class_addProtocol(cls, proto) }

        if let instance = cls.init() as? MelonEngineProtocol {
            instance.initializeBrowserProcess()
            instance.setCoreToken?(CoreSocket.token)
            engine = instance
        } else {
            // Conformance registration didn't take (shouldn't happen) — bridge via unsafe cast since
            // the instance demonstrably responds to the protocol selectors.
            let raw = cls.init()
            if raw.responds(to: #selector(MelonEngineProtocol.initializeBrowserProcess)) {
                let bridged = unsafeBitCast(raw, to: MelonEngineProtocol.self)
                bridged.initializeBrowserProcess()
                bridged.setCoreToken?(CoreSocket.token)
                engine = bridged
                NSLog("[Melon] engine bound via unsafe protocol bridge (conformance not declared).")
            } else {
                engine = nil
                NSLog("[Melon] MelonEngine loaded but does not respond to MelonEngineProtocol — version mismatch?")
            }
        }
    }

    var isAvailable: Bool { engine != nil }

    /// Force the (lazy) shared bridge to initialize NOW. The Chromium browser process MUST be
    /// brought up BEFORE `NSApplication.run()`: `[BrowserCrApplication finishLaunching]` (invoked by
    /// `[NSApp run]` before `applicationDidFinishLaunching`) reads `base::FeatureList`, which only
    /// exists once the browser process is up. So `main.swift` calls this right after creating the
    /// BrowserCrApplication NSApp and before `app.run()`. Returns whether the engine is available.
    @discardableResult
    static func boot() -> Bool { shared.isAvailable }
}

/// The ObjC++ contract the engine framework implements (mirrors what a Chromium `Browser` +
/// `WebContents` host needs). Kept here as the integration target; the framework provides the
/// `@objc` class `MelonEngine` conforming to it.
@MainActor
@objc protocol MelonEngineProtocol {
    /// Spin up the Chromium browser process (content main runner) on the app's run loop.
    func initializeBrowserProcess()
    /// Create a Chromium WebContents bound to `profileId` (§1.2) and return its host NSView.
    func makeWebContentsView(profileId: String) -> NSView
    /// A trusted INTERNAL tool view (terminal/screenshot/…): no extension injection, no Web Store, no
    /// session tab id; permissions auto-allow. ObjC selector `makeInternalWebContentsViewWithProfileId:`.
    @objc optional func makeInternalWebContentsView(profileId: String) -> NSView
    /// Tear down a tab's WebContents when the tab closes (removes it from the host Browser's tab strip /
    /// frees a bare internal view). Call once, from the tab host's deinit. Optional (older frameworks).
    @objc(destroyWebContentsView:) optional func destroyWebContentsView(_ view: NSView)
    /// Make this tab the host Browser's ACTIVE tab (the one focused tab among visible split panes), so
    /// chrome.tabs.onActivated fires and `tab.active` is correct. Call when the focused tab changes.
    @objc(setActiveContentView:) optional func setActiveContentView(_ view: NSView)
    /// Navigation + lifecycle, addressed by the view returned above.
    func load(_ url: URL, in view: NSView)
    func loadHTML(_ html: String, baseURL: URL?, in view: NSView)
    /// Tab show/hide: on show, fire the page's visibilitychange + give it keyboard focus (so a
    /// terminal/agent input is typeable immediately after switching, without a click); on hide, mark
    /// the page hidden. Optional (older frameworks may not export it).
    @objc optional func setVisible(_ visible: Bool, forView view: NSView)
    /// Memory Saver (Chrome's tab discarding; on by default,): tabs hidden for hours are unloaded in
    /// place and reload when shown. Optional (older frameworks don't have it).
    @objc optional func memorySaverEnabled() -> Bool
    @objc optional func setMemorySaverEnabled(_ enabled: Bool)
    /// Why a page must stay loaded (empty when it may be unloaded), and unloading it when nothing keeps it. It reloads
    /// in place when next shown. `trigger`: 0 unused for a while, 1 memory is short, 2 the person asked.
    @objc optional func awakeReasons(forView view: NSView, trigger: Int) -> [String]
    @objc optional func unloadView(_ view: NSView, trigger: Int) -> Bool
    @objc optional func isViewDiscarded(_ view: NSView) -> Bool
    /// For a problem report: the page's paint and load state, and what each renderer process hosts.
    @objc(diagnosticsForView:) optional func diagnostics(forView view: NSView?) -> [String: Any]
    func goBack(in view: NSView)
    func goForward(in view: NSView)
    /// The session history for `view`, oldest→newest. Each entry: @{ "title", "url", "offset" } where
    /// offset is relative to the current entry (negative = back, 0 = current, positive = forward).
    /// Drives the back/forward long-press history menu. ObjC selector `historyEntriesIn:`.
    @objc optional func historyEntries(in view: NSView) -> [[String: Any]]
    /// Navigate `view` to a history entry `offset` steps from the current one (selector
    /// `goToHistoryOffset:in:`).
    @objc optional func goToHistoryOffset(_ offset: Int, in view: NSView)
    /// Reopen a closed tab with its history (selector `restoreHistoryURLs:titles:index:in:`); false = load it yourself.
    @objc optional func restoreHistoryURLs(_ urls: [String], titles: [String], index: Int, in view: NSView) -> Bool
    /// Page security + SSL certificate info for `view` (selector `securityInfoForView:`): keys
    /// scheme/host/secure/hasCert + subject/org/issuer/validFrom/validTo. Drives the Secure modal.
    @objc optional func securityInfo(forView view: NSView) -> [String: Any]
    /// Mute / unmute a tab's audio + query it (selectors `setAudioMuted:forView:` / `isAudioMutedForView:`).
    @objc optional func setAudioMuted(_ muted: Bool, forView view: NSView)
    /// getDisplayMedia's source picker (`setDisplayPickerHandler:`) and the sharing bar's two buttons.
    @objc optional func setDisplayPickerHandler(_ handler: @escaping (_ info: [String: Any], _ reply: @escaping (Int) -> Void) -> Void)
    @objc(stopTabShare:) optional func stopTabShare(_ view: NSView)
    @objc(shareThisTabInstead:) optional func shareThisTabInstead(_ view: NSView)
    @objc optional func isAudioMuted(forView view: NSView) -> Bool
    func reload(in view: NSView)
    /// Reload without the HTTP cache (⇧⌘R). Selector `reloadBypassingCacheIn:`.
    @objc optional func reloadBypassingCache(in view: NSView)
    func stop(in view: NSView)
    func setZoom(_ z: Double, in view: NSView)
    /// Zoom only this tab, leaving the per-site zoom alone; 0 hands it back (selector `setIsolatedZoom:in:`).
    @objc optional func setIsolatedZoom(_ z: Double, in view: NSView)
    func find(_ text: String, forward: Bool, in view: NSView)
    func clearFind(in view: NSView)
    /// Register a callback for chrome-state changes (title/url/favicon/loading/back-forward).
    func observe(_ view: NSView, onChange: @escaping ([String: Any]) -> Void)
    /// PNG snapshot of the Chromium-rendered content (compositor read-back) — used by dev capture
    /// to screenshot real engine pages (cacheDisplay can't grab the GPU surface). ObjC selector
    /// `snapshotPNGForView:`.
    @objc(snapshotPNGForView:) optional func snapshotPNG(for view: NSView) -> Data?
    /// The same, scaled down by the compositor to at most `maxPixelWidth` pixels wide (thumbnails), so a big Retina
    /// window isn't read back and PNG-encoded at full size on the main thread. Newer engines only.
    @objc(snapshotPNGForView:maxPixelWidth:) optional func snapshotPNG(for view: NSView, maxPixelWidth: Int) -> Data?
    /// The same without waiting: `done` gets the PNG on the main thread when the frame is back. Nothing is pumped
    /// meanwhile, so the window keeps working (the waiting one froze it for up to 12 s on a page still loading).
    @objc(snapshotPNGForView:maxPixelWidth:done:) optional func snapshotPNG(for view: NSView, maxPixelWidth: Int, done: @escaping (Data?) -> Void)
    /// Run JS in the view's WebContents; stringified result on the main thread (automation/testing).
    /// ObjC selector `runJavaScript:inView:completionHandler:`.
    @objc(runJavaScript:inView:completionHandler:) optional func runJavaScript(_ js: String, in view: NSView, completionHandler: @escaping (String?) -> Void)
    /// Same, after granting the page transient user activation — for APIs that insist on a gesture (video
    /// Picture-in-Picture) when the click happened in the shell's UI. ObjC selector `runJavaScriptWithUserGesture:inView:completionHandler:`.
    @objc(runJavaScriptWithUserGesture:inView:completionHandler:) optional func runJavaScriptWithUserGesture(_ js: String, in view: NSView, completionHandler: @escaping (String?) -> Void)
    /// Pause / resume / cancel / remove a Chromium-engine download by guid ("pause"|"resume"|"cancel"|"remove").
    /// ObjC selector `downloadAction:forGuid:`.
    @objc(downloadAction:forGuid:) optional func downloadAction(_ action: String, forGuid guid: String) -> Bool
    /// Render the view's WebContents to a PDF (headless print path) — Print (⌘P). PDF bytes (or nil)
    /// on the main thread. ObjC selector `printToPDF:completionHandler:`.
    @objc optional func printToPDF(_ view: NSView, completionHandler: @escaping (Data?) -> Void)
    /// Create a docked DevTools front-end NSView for the inspected view's WebContents (the shell
    /// places it in a split beside/below the page). `dockSide` ∈ {bottom,right,left,undocked}.
    /// ObjC selector `makeDevToolsViewForInspectedView:dockSide:`.
    @objc optional func makeDevToolsView(forInspectedView view: NSView, dockSide: String) -> NSView?
    /// The dock side the person last chose, so DevTools opens there directly.
    @objc optional func preferredDevToolsDockSide(forInspectedView view: NSView) -> String
    /// Destroy the docked DevTools front-end so a later reopen builds a fresh one.
    @objc optional func closeDevTools(forInspectedView view: NSView)
    /// Register a callback fired when the user changes the dock state from WITHIN the DevTools
    /// front-end (its ⋮ "Dock side" menu / close button). `action` ∈ {dock-bottom, dock-right,
    /// dock-left, undock, close, bounds:x,y,w,h}; `inspected` is the view of the page that front-end belongs to, so the
    /// shell re-lays (or closes) that page's DevTools and no other. ObjC selector `setDevToolsViewDockObserver:`.
    @objc optional func setDevToolsViewDockObserver(_ handler: @escaping (_ inspected: NSView, _ action: String) -> Void)
    /// Register the context-menu/renderer action observer: `(action, url)` where action ∈
    /// {open-tab, open-bg-tab, open-window, view-source, print}. The shell opens tabs/windows + prints.
    /// ObjC selector `setContextMenuObserver:`.
    @objc optional func setContextMenuObserver(_ handler: @escaping (String, String) -> Void)

    /// Register observers for EXTENSION-initiated tabs (chrome.tabs.create/remove, which drive the host
    /// Browser strip directly). `adopt` fires `(view, url)` when an extension opens a tab — the shell
    /// shows the view as a Little-Melon peek (the WebContents stays in the strip so the extension's tab id
    /// keeps working). `drop` fires `(view)` when the extension closes it — the shell closes that peek.
    /// A page's context (JSON: the Space its tab is in, the theme), relayed by the engine with each melon:// request the
    /// page makes and set in a tool page before its scripts run; the page can't change it. ObjC `setPageContext:forView:`.
    @objc optional func setPageContext(_ json: String?, forView view: NSView)
    /// Chromium's own menus, pages and Accept-Language, when the language changes while running. ObjC `setUILanguage:`.
    @objc(setUILanguage:) optional func setUILanguage(_ tag: String)
    /// The secret shared with the Core: the engine adds it to every melon:// request it relays. ObjC `setCoreToken:`.
    @objc optional func setCoreToken(_ token: String)
    /// Task Manager sampling (ObjC `setTaskManagerObserver:`), and End Process (`endTask:`).
    @objc optional func setTaskManagerObserver(_ handler: (([[String: Any]]) -> Void)?)
    @objc optional func endTask(_ taskId: Int64) -> Bool
    /// A clicked link leaving its page's site: return true after opening it elsewhere. ObjC `setCrossSiteLinkObserver:`.
    @objc optional func setCrossSiteLinkObserver(_ handler: @escaping (NSView, String) -> Bool)
    /// window.open / target=_blank: (the opened page's view, the opener's view, URL, background). ObjC `setOpenedPageObserver:`.
    @objc optional func setOpenedPageObserver(_ handler: @escaping (NSView, NSView, String, Bool) -> Void)
    @objc optional func setEngineTabAdoptObserver(_ handler: @escaping (NSView, String, Bool) -> Void)
    @objc optional func setEngineTabDropObserver(_ handler: @escaping (NSView) -> Void)

    /// Fired (with the page's NSView) when a WebContents gains focus — e.g. the user clicked inside the
    /// page. The shell maps the view to its tab and focuses that pane (so an in-page click focuses the tab).
    @objc optional func setWebContentsFocusedObserver(_ handler: @escaping (NSView) -> Void)

    /// Run the page's beforeunload before closing it (it may show "Leave site?"); `completion(false)` means the
    /// user chose Stay. A page stuck in its handler answers true after Chromium's timeout.
    @objc(requestCloseView:completion:) optional func requestClose(_ view: NSView, completion: @escaping (Bool) -> Void)
    /// Page Unresponsive: `(view, true)` when a visible page stops answering input, `(view, false)` when it recovers.
    @objc optional func setRendererHangObserver(_ handler: @escaping (NSView, Bool) -> Void)
    @objc(waitForUnresponsiveView:) optional func waitForUnresponsive(_ view: NSView)
    @objc(terminateRendererForView:) optional func terminateRenderer(_ view: NSView)
    /// A key the page didn't use comes back here; return true when a shortcut ran.
    @objc optional func setUnhandledKeyObserver(_ handler: @escaping (NSEvent) -> Bool)
    /// A page asked to come forward (window.focus(), client.focus() after a notification click).
    @objc optional func setActivateContentsObserver(_ handler: @escaping (NSView) -> Void)
    /// An extension asked for its side panel (chrome.sidePanel.open(), or a toolbar click with openPanelOnActionClick).
    @objc optional func setExtensionSidePanelOpenObserver(_ handler: @escaping (String) -> Void)
    /// chrome.action.openPopup(): show the extension's action popup; false fails the call.
    @objc optional func setExtensionActionPopupOpenObserver(_ handler: @escaping (String) -> Bool)
    /// Ad and tracker blocking in every profile: a hosts-style domain list, and the hosts where nothing is blocked.
    @objc(setContentBlockingEnabled:domainsFile:exceptions:) optional func setContentBlocking(_ enabled: Bool, domainsFile: String, exceptions: [String])
    @objc(setSafeBrowsingLocalList:google:apiKey:) optional func setSafeBrowsing(localList: Bool, google: Bool, apiKey: String?)
    @objc(setExtensionUpdatesEnabled:) optional func setExtensionUpdatesEnabled(_ enabled: Bool)
    /// Password sync: every saved login in a profile ({origin, username, password, blocked}), and removing some.
    @objc(exportPasswordsForProfileId:completion:) optional func exportPasswords(forProfileId profileId: String, completion: @escaping ([[String: Any]]) -> Void)
    @objc(removePasswords:fromProfileId:) optional func removePasswords(_ entries: [[String: String]], fromProfileId profileId: String)

    /// Fired when the user inspects an extension action popup — the shell pins the popover open so it and
    /// its DevTools target survive the outside-clicks DevTools generates.
    @objc optional func setExtensionPopupInspectObserver(_ handler: @escaping () -> Void)

    /// Fired when the inspected popup's DevTools CLOSES — the shell un-pins the popover (dismiss-on-blur resumes).
    @objc optional func setExtensionPopupDevToolsClosedObserver(_ handler: @escaping () -> Void)

    /// Register the per-Space permission observer: `(requestId, origin, kinds)` fired when a page
    /// requests a capability (clipboard / camera / mic / geolocation / …) that needs a user decision.
    /// `kinds` is a comma-separated list of permission keys. Respond once via `respondToPermission`.
    /// ObjC selector `setPermissionObserver:`.
    @objc optional func setPermissionObserver(_ handler: @escaping (String, String, String) -> Void)
    /// As `setPermissionObserver`, plus the requesting tab's engine view (nil if unknown). Preferred when the engine has
    /// it. ObjC selector `setPermissionViewObserver:`.
    @objc optional func setPermissionViewObserver(_ handler: @escaping (String, String, String, NSView?) -> Void)
    /// Fired when a pending request is withdrawn (page navigated / tab closed) so the shell drops the
    /// card. ObjC selector `setPermissionCanceledObserver:`.
    @objc optional func setPermissionCanceledObserver(_ handler: @escaping (String) -> Void)
    /// Register a callback for Chromium-engine downloads (guid, filename, path, progress 0…1 or -1, state
    /// "active"|"paused"|"done"|"failed", error text). ObjC selector `setDownloadObserver:`.
    @objc optional func setDownloadObserver(_ handler: @escaping (String, String, String, Double, String, String) -> Void)
    /// Companion of `setDownloadObserver`, fired right after it with a dictionary: guid, url, sourceURL, referrer, mime,
    /// receivedBytes, totalBytes (-1 unknown), speed (bytes/s), timeRemaining (s, -1 unknown), canResume, startTime,
    /// dangerous. ObjC selector `setDownloadDetailObserver:`.
    @objc optional func setDownloadDetailObserver(_ handler: @escaping (NSDictionary) -> Void)
    /// Chrome's password engine offers to save/update a submitted login: `(promptId, view, origin, username,
    /// isUpdate)`. The shell shows a native banner and replies once via `respondToPasswordPrompt` with
    /// "save" | "never" | "notnow". ObjC selector `setPasswordSaveObserver:`.
    @objc optional func setPasswordSaveObserver(_ handler: @escaping (String, NSView?, String, String, Bool) -> Void)
    /// A pending password prompt was withdrawn (navigation / tab closed). ObjC `setPasswordSaveCanceledObserver:`.
    @objc optional func setPasswordSaveCanceledObserver(_ handler: @escaping (String) -> Void)
    @objc optional func respondToPasswordPrompt(_ promptId: String, action: String)
    /// Chrome's address / card save prompts (autofill). `(promptId, kind, details)`; kind is "address-save",
    /// "address-update" or "card-save". Reply once via `respondToAutofillPrompt` ("accept" | "decline").
    @objc optional func setAutofillPromptObserver(_ handler: @escaping (String, String, [String: Any]) -> Void)
    @objc optional func setAutofillPromptCanceledObserver(_ handler: @escaping (String) -> Void)
    @objc optional func respondToAutofillPrompt(_ promptId: String, action: String, values: [String: Any]?)
    /// "Install as app" through Chrome's web-app system. `prompt(name, startURL, iconPNG, decide)` is the
    /// confirmation; `completion(appId, error)` ends the flow ("cancelled" when declined).
    @objc optional func installWebApp(inTab view: NSView,
                                      prompt: @escaping (String, String, Data?, @escaping (Bool) -> Void) -> Void,
                                      completion: @escaping (String?, String?) -> Void)
    @objc optional func webApps(forProfileId profileId: String) -> [[String: Any]]
    @objc optional func webAppId(forURL url: String, profileId: String) -> String?
    @objc optional func uninstallWebApp(_ appId: String, profileId: String, completion: @escaping (Bool) -> Void)
    /// Chrome's search engines for a profile: prepopulated plus the site searches it detected while browsing.
    /// `[{name, keyword, faviconURL, isDefault, active, detected}]`; empty until Chrome's engine list has loaded.
    @objc(searchEnginesForProfileId:) optional func searchEngines(forProfileId profileId: String) -> [[String: Any]]
    /// The results page for `terms` on the engine with `keyword`, filled in by Chrome. `use` turns on an engine Chrome
    /// detected on its own.
    @objc(searchURLForKeyword:terms:profileId:use:) optional func searchURL(forKeyword keyword: String, terms: String,
                                                                           profileId: String, use: Bool) -> String?
    /// One-time import of legacy Keychain-store logins into a Space's Chrome login DB. Entries are
    /// `{origin, username, password}` (or `{origin, blocked:"1"}` for a "never save" site). Returns #queued.
    @objc optional func importPasswords(_ entries: [[String: String]], intoProfileId profileId: String) -> Int
    /// Cookies from another browser (`ImportedCookie.engineEntry`) into a Space's profile, so its sites stay signed in.
    /// `completion` gets how many the cookie store accepted.
    @objc optional func importCookies(_ entries: [[String: Any]], intoProfileId profileId: String, completion: ((Int) -> Void)?)
    /// Resolve a pending permission request. Chrome persists the decision per Profile (= per Space).
    /// ObjC selector `respondToPermission:allow:`.
    @objc optional func respondToPermission(_ requestId: String, allow: Bool)
    /// Whether a pending request can be allowed for this visit only (camera, microphone, location…), and that answer.
    /// ObjC selectors `permissionCanAllowOnce:` and `respondToPermissionOnce:`.
    @objc optional func permissionCanAllowOnce(_ requestId: String) -> Bool
    @objc optional func respondToPermissionOnce(_ requestId: String)
    /// The per-Space state (allow/block/ask) of the main permissions for `url`, keyed by capability.
    @objc optional func permissionStates(forView view: NSView, url: String) -> [String: String]
    /// Set one permission's per-Space state (allow/block/ask).
    @objc optional func setPermission(forView view: NSView, url: String, type: String, state: String)

    // MARK: - DevTools-protocol capture (full page / element) — no scroll-and-stitch
    /// Full-page PNG via the DevTools protocol (captureBeyondViewport). Async; nil on failure.
    @objc optional func captureFullPagePNG(forView view: NSView, completionHandler: @escaping (Data?) -> Void)
    /// Clip (element/region) PNG via the DevTools protocol; rect in CSS px, page coordinates.
    @objc optional func captureClipPNG(forView view: NSView, x: Double, y: Double, width: Double, height: Double, completionHandler: @escaping (Data?) -> Void)

    // MARK: - Web Store extensions (full MV3, §10, §15)
    /// Installed extensions as dicts: id, name, version, iconURL, enabled, optionsURL.
    func listExtensions() -> [[String: Any]]
    func setExtension(_ id: String, enabled: Bool)
    func removeExtension(_ id: String)
    /// The extension's options page hosted in an extension-process WebContents (so it loads instead of
    /// being blocked). Returns the view to put in a window; nil if no options page. Optional: present
    /// once the framework adds it (selectors makeExtensionOptionsViewForId: / closeExtensionOptionsView:).
    @objc optional func makeExtensionOptionsView(forId id: String) -> NSView?
    @objc(closeExtensionOptionsView:) optional func closeExtensionOptionsView(_ view: NSView)
    /// Host a Browser-dependent chrome:// WebUI page (chrome://settings, …) in a windowless host Browser
    /// (so it renders instead of crashing). Returns the view to put in a window; nil if unavailable.
    @objc optional func makeWebUIView(_ urlString: String) -> NSView?
    /// Same, hosted in the given Space profile's host Browser (so profile-scoped chrome:// pages show that Space's data).
    @objc(makeWebUIView:profileId:) optional func makeWebUIView(_ urlString: String, profileId: String) -> NSView?
    @objc(closeWebUIView:) optional func closeWebUIView(_ view: NSView)
    /// Observe an in-tab WebUI page's chrome state (title/url/favicon/loading), so the tab reflects it
    /// like any other tab. The WebContents is owned by the host Browser; `view` is its native view.
    @objc(observeWebUI:onChange:) optional func observeWebUI(_ view: NSView, onChange: @escaping ([String: Any]) -> Void)
    /// Per-tab back/forward/reload for an in-tab WebUI page (acts on the host-Browser WebContents).
    @objc(webUIGoBack:) optional func webUIGoBack(_ view: NSView)
    @objc(webUIGoForward:) optional func webUIGoForward(_ view: NSView)
    @objc(webUIReload:) optional func webUIReload(_ view: NSView)
    /// Trigger a keyless Web-Store install for a CRX/extension id (routes via the engine, §15).
    func installExtension(fromWebStoreId id: String)
    /// A punycode host as Chromium shows it: unicode only when it can't pass for another name (`displayHostForHost:`).
    @objc(displayHostForHost:) optional func displayHost(forHost host: String) -> String
    /// The confirmation UI for installing (and, from the Web Store page, removing) an extension. `info`: kind
    /// ("install"/"remove"), source ("web"/"shell"), id, name, warnings, icon (PNG). Selector `setExtensionPromptObserver:`.
    @objc optional func setExtensionPromptObserver(_ handler: @escaping (_ info: [String: Any], _ reply: @escaping (Bool) -> Void) -> Void)
    /// Register a callback fired when the installed-extension set changes.
    func observeExtensions(_ onChange: @escaping () -> Void)
    /// Scope extension operations to a Space's profile (extensions are per-Space). Called on every Space
    /// switch with the Space's profileId; nil/"" = the shared Default profile.
    @objc optional func setActiveExtensionProfileId(_ profileId: String?)
    /// Copy the Default profile's extensions into `profileId` (for a newly-scoped Space). Returns the count.
    @objc optional func importExtensions(intoProfileId profileId: String) -> Int

    // Engine-side extension loading (Chromium //extensions) — used when running on the engine
    // instead of WKWebExtension (which is WebKit-only). Optional: present once the framework adds them.
    /// Load an unpacked extension folder; returns its id (selector loadExtensionFromPath:).
    @objc optional func loadExtension(fromPath path: String) -> String?
    /// Toolbar action icon PNG for an extension (selector extensionActionIconPNG:size:).
    @objc optional func extensionActionIconPNG(_ id: String, size: Double) -> Data?
    /// Trigger an extension's toolbar action/popup (selector performExtensionAction:inView:).
    @objc(performExtensionAction:inView:) optional func performExtensionAction(_ id: String, in view: NSView)
    /// Click an extension action: returns the popup's NSView to host in an NSPopover (no tab hijack),
    /// or nil after dispatching chrome.action.onClicked against `activeView`'s tab. `activeView` is the
    /// active tab's content view. Selector makeExtensionPopupViewForId:inActiveView:.
    @objc optional func makeExtensionPopupView(forId id: String, inActiveView activeView: NSView) -> NSView?
    /// Release the popup WebContents created by makeExtensionPopupView (call on popover close).
    @objc optional func dismissExtensionPopup()
    /// Re-assert the popup's visibility once it's in the on-screen popover, so it paints (not blank).
    @objc optional func presentExtensionPopupContents()
    /// The live extension popup's latest renderer-reported preferred size (NSZeroSize before the first
    /// report). The host reads this on appear; later changes arrive via "MelonExtensionPopupResized".
    @objc optional func extensionPopupPreferredSize() -> NSSize

    /// Install-time permission warnings for an extension (shown after install: Keep / Remove).
    @objc optional func permissionWarnings(forId id: String) -> [String]
    /// Side panel: host an extension's side-panel page; returns its NSView to dock in a side pane, nil if
    /// the extension has none. `extensionHasSidePanel` gates the "open side panel" affordance.
    @objc optional func makeExtensionSidePanelView(forId id: String, inActiveView activeView: NSView) -> NSView?
    @objc optional func dismissExtensionSidePanel()
    @objc optional func extensionHasSidePanel(_ id: String) -> Bool
    /// Extension keyboard commands: [{id,name,description,key,cmd,ctrl,alt,shift}] for the shell to match.
    @objc optional func extensionCommands() -> [[String: Any]]
    /// Fire a command by name (returns a popup NSView for action commands that open a popup).
    @objc optional func fireExtensionCommand(_ id: String, name: String, inActiveView activeView: NSView) -> NSView?

    // MARK: - Cast (media router)
    /// Whether casting is available for `view`'s tab. Selector pinned to match the engine exactly.
    @objc(canCastView:) optional func canCast(view: NSView) -> Bool
    /// Open Chrome's Cast / device-picker dialog for `view`'s tab. Selector pinned to match the engine.
    @objc(castTabForView:) optional func castTab(forView view: NSView)
}
