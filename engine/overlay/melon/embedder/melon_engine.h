// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// MelonEngine — the ObjC++ principal class of Melon.framework. This is the C/ObjC++
// embedding API the native Swift/AppKit shell loads via NSClassFromString("MelonEngine")
// and drives through the MelonEngineProtocol contract (see
// macos/Sources/Melon/Browser/EngineBridge.swift). It creates a Chromium content::WebContents
// hosted inside an NSView, exposes navigation + chrome-state observation, and wires the
// //extensions (MV3 Web Store) stack to ExtensionRegistry / ExtensionRegistrar.
//
// Compiles only inside a synced Chromium checkout (the gn/ninja build). The overlay copies
// this tree into src/melon/embedder and BUILD.gn declares the Melon.framework target.
//
// THREADING: every method below must be called on the macOS main thread (AppKit thread),
// which is also Chromium's browser UI thread once the browser process is initialized.

#ifndef MELON_EMBEDDER_MELON_ENGINE_H_
#define MELON_EMBEDDER_MELON_ENGINE_H_

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

// Mirrors macos/Sources/Melon/Browser/EngineBridge.swift's MelonEngineProtocol. We do NOT
// import the Swift-generated header here; the shell looks this class up dynamically and the
// selectors must match by ObjC name. Keep these signatures in sync with that protocol.
// Answers an extension prompt; `info` has kind ("install"/"remove"/"permissions"), source ("web"/"shell"), id,
// name and, for installs, warnings (strings) and icon (PNG data).
typedef void (^MelonPromptReply)(BOOL accept);
typedef void (^MelonPromptHandler)(NSDictionary<NSString*, id>* info, MelonPromptReply reply);

@interface MelonEngine : NSObject

// Spin up the Chromium browser process (content main runner + browser main parts) on the
// app's already-running AppKit/CFRunLoop. Idempotent. See melon_engine.mm for the
// external-message-pump integration that lets Chromium share the Swift-owned NSApplication
// run loop instead of taking it over.
- (void)initializeBrowserProcess;

// MUST be called by the host BEFORE it creates NSApp as Chromium's BrowserCrApplication (the
// engine requires NSApp to be that subclass — see EngineLoader.makeApplication). +[NSApplication
// sharedApplication] triggers +[BrowserCrApplication initialize], which reads the global
// base::CommandLine; so the command line must be initialized first. This idempotent class method
// does that minimal early process setup (base::CommandLine::Init with Melon's argv). Safe to call
// once, on the main thread, at the very start of the host's main().
+ (void)preInitializeForHostApp;

#pragma mark - Verification / browser-owned run loop (render harness)

// Boot the Chromium browser process and run its main loop on THIS thread (the main thread),
// taking ownership of NSApplication via Chromium's BrowserCrApplication. `ready` is invoked once,
// on the browser UI thread, after the browser process is fully up (ProfileManager etc. live) —
// this is where a host can create WebContents, navigate, and screenshot. The call BLOCKS in the
// Chromium/AppKit run loop until `+[MelonEngine quitBrowser]` (or NSApp termination) is called.
//
// This is the proven Chromium-embedding model where Chromium owns the run loop (the browser-test
// seam: ContentMain with a ui_task). It is used by the standalone render test to PROVE a page
// paints. The non-blocking, Swift-shell-owns-the-loop variant (external message pump) is
// `initializeBrowserProcess`; see EMBEDDING_STATUS.md.
- (int)runBrowserProcessWithReadyBlock:(void (^)(void))ready;

// Quit the run loop started by runBrowserProcessWithReadyBlock:. Posts a quit to the UI thread.
+ (void)quitBrowser;

// Asynchronously capture the rendered surface of the WebContents hosted by `view` and write it as
// a PNG to `path`. `done` is called on the UI thread with YES on success. Uses
// RenderWidgetHostView::CopyFromSurface (the canonical compositor read-back, works for the GPU and
// software paths alike). For verification/harness use.
- (void)capturePNG:(NSView*)view toPath:(NSString*)path done:(void (^)(BOOL))done;

#pragma mark - Docked DevTools (Mode B, TASK 2)

// Create a DEVTOOLS front-end NSView for the page hosted by `inspectedView` and return it so the
// Swift shell can place it in a split BESIDE/BELOW the page (Melon already has split-pane plumbing).
// `dockSide` is one of @"bottom" / @"right" / @"left" / @"undocked" (case-insensitive); it is passed
// to the front-end as its initial dock side. The returned NSView hosts a self-owned DevTools
// front-end WebContents (a devtools:// WebUI page) wired — via chrome's DevToolsUIBindings — to the
// inspected page's tab DevToolsAgentHost. This needs NO chrome Browser/BrowserView (the docking in
// chrome's DevToolsWindow does), so it works for Melon's bare embedded WebContents: Melon hosts the
// front-end itself and owns its layout. Returns nil if DevTools can't be opened (no browser process,
// shutting down, no profile, policy-disallowed, or the inspected view has no WebContents). The
// returned view is owned by the engine and torn down when the inspected view's tab is destroyed.
// Selector: makeDevToolsViewForInspectedView:dockSide:.
- (nullable NSView*)makeDevToolsViewForInspectedView:(NSView*)inspectedView
                                            dockSide:(NSString*)dockSide
    NS_SWIFT_NAME(makeDevToolsView(forInspectedView:dockSide:));

// The dock side the person last chose ("bottom"/"right"/"left").
- (NSString*)preferredDevToolsDockSideForInspectedView:(NSView*)inspectedView
    NS_SWIFT_NAME(preferredDevToolsDockSide(forInspectedView:));

// Destroy the docked DevTools front-end for an inspected view so a later reopen builds a fresh one.
// Call when the shell closes DevTools (otherwise reopening reuses a dead front-end → nothing happens).
- (void)closeDevToolsForInspectedView:(NSView*)inspectedView
    NS_SWIFT_NAME(closeDevTools(forInspectedView:));

// TASK 1 — register an observer for the IN-DEVTOOLS dock/close controls. The DevTools front-end's
// ⋮ → "Dock side" buttons and the close ✕ post host messages to the embedder; Melon hosts its own
// front-end (no chrome Browser/DevToolsWindow), so those messages would otherwise no-op. This wires
// them to `handler`, which is invoked on the main thread with one of:
//   @"close"        — the ✕: Melon should remove the docked DevTools split.
//   @"dock-bottom"  — dock the front-end below the page.
//   @"dock-right"   — dock the front-end to the right of the page.
//   @"dock-left"    — dock the front-end to the left of the page.
//   @"undock"       — detach into a separate window (Melon decides how to host it).
// Pass nil to clear. The handler applies to every open front-end (one global observer). The dock side
// is derived exactly as chrome's DevToolsWindow does (from the inspected-page bounds the front-end
// requests), with the inspected page's view. Selector: setDevToolsViewDockObserver:.
- (void)setDevToolsViewDockObserver:(nullable void (^)(NSView* inspectedView, NSString* action))handler
    NS_SWIFT_NAME(setDevToolsViewDockObserver(_:));

// Context-menu / renderer actions the Swift shell must perform (it owns tabs/windows + the print
// path). Fired on the main thread with (action, url): action ∈ {open-tab, open-bg-tab, open-window,
// view-source, print}. Covers Open Link/Image in New Tab, Search the web, target=_blank, window.open,
// View Page Source, and Print. Pass nil to clear. Selector: setContextMenuObserver:.
- (void)setContextMenuObserver:(nullable void (^)(NSString* action, NSString* url))handler
    NS_SWIFT_NAME(setContextMenuObserver(_:));

// The secret shared with the Core the shell launched: every melon:// request relayed to it carries it. Set once,
// before any page loads. Selector: setCoreToken:.
- (void)setCoreToken:(NSString*)token;

// A page's context, set by the shell (JSON: its Space id and theme). The engine relays it to the Core with every
// melon:// request the page makes, where the page can't set or change it; a tool page learns its Space from it.
// Set it before loading the page. nil or "" clears it.
- (void)setPageContext:(nullable NSString*)json forView:(NSView*)view NS_SWIFT_NAME(setPageContext(_:forView:));

// The language changed while running: `tag` (BCP 47) becomes the language of Chromium's own menus, pages and
// Accept-Language. MELON_LANGUAGE already names it for Melon's own strings (melon_l10n.h).
- (void)setUILanguage:(NSString*)tag NS_SWIFT_NAME(setUILanguage(_:));

// EXTENSION-initiated tab sync. chrome.tabs.create/.remove drive a host Browser's tab strip directly
// (not via the context-menu/renderer path above), so the shell mirrors them through these. `adopt` fires
// on the main thread with (NSView, url) when an extension opens a tab — the shell shows the view as a
// Little-Melon peek (the WebContents stays in the strip so the extension's tab id keeps working). `drop`
// fires with (NSView) when the extension closes that tab — the shell closes the peek. Pass nil to clear.
// A page opened a new window or tab (window.open / target=_blank): `view` hosts the page Chromium made for it (opener
// kept), `opener` is the view of the page that opened it. Selector: setOpenedPageObserver:.
- (void)setOpenedPageObserver:(nullable void (^)(NSView* view, NSView* opener, NSString* url, BOOL background))handler
    NS_SWIFT_NAME(setOpenedPageObserver(_:));
// A link the person clicked that leaves its page's site: return YES after opening it elsewhere (it then doesn't load in
// the tab). Selector: setCrossSiteLinkObserver:.
- (void)setCrossSiteLinkObserver:(nullable BOOL (^)(NSView* view, NSString* url))handler
    NS_SWIFT_NAME(setCrossSiteLinkObserver(_:));
// Task Manager: about once a second while set, the browser's processes and tasks as dictionaries (id, title, pid, cpu %,
// memory and network bytes, type, killable, root task id, and `view` for a Melon tab). nil stops. Selector:
// setTaskManagerObserver:.
- (void)setTaskManagerObserver:(nullable void (^)(NSArray<NSDictionary*>* tasks))handler
    NS_SWIFT_NAME(setTaskManagerObserver(_:));
// End Process on a task; NO when it can't be ended (the browser process). Selector: endTask:.
- (BOOL)endTask:(int64_t)taskId NS_SWIFT_NAME(endTask(_:));
- (void)setEngineTabAdoptObserver:(nullable void (^)(NSView* view, NSString* url, BOOL asPeek))handler
    NS_SWIFT_NAME(setEngineTabAdoptObserver(_:));
- (void)setEngineTabDropObserver:(nullable void (^)(NSView* view))handler
    NS_SWIFT_NAME(setEngineTabDropObserver(_:));

// Fired (with the page's NSView) when a WebContents gains focus — e.g. the user clicked inside the page.
// The shell maps the view to its tab and makes it the active/focused pane, so an in-page click focuses
// the tab (important in split view). Pass nil to clear.
- (void)setWebContentsFocusedObserver:(nullable void (^)(NSView* view))handler
    NS_SWIFT_NAME(setWebContentsFocusedObserver(_:));

// Before closing a tab or quitting: run the page's beforeunload (it may show "Leave site?"). `completion` runs
// on the main thread with NO when the user chose Stay. A page stuck in its handler answers YES after content's
// timeout. Selector: requestCloseView:completion:.
- (void)requestCloseView:(NSView*)view completion:(void (^)(BOOL proceed))completion;
// Chrome's Page Unresponsive: fired on main with (view, YES) when a visible page stops answering input and
// (view, NO) when it recovers. Answer with -waitForUnresponsiveView: or -terminateRendererForView:.
- (void)setRendererHangObserver:(nullable void (^)(NSView* view, BOOL hung))handler
    NS_SWIFT_NAME(setRendererHangObserver(_:));
- (void)waitForUnresponsiveView:(NSView*)view;
- (void)terminateRendererForView:(NSView*)view;
// A key the page didn't use (no preventDefault) is offered to the shell; return YES when it ran a shortcut.
- (void)setUnhandledKeyObserver:(nullable BOOL (^)(NSEvent* event))handler
    NS_SWIFT_NAME(setUnhandledKeyObserver(_:));
// A page asked to come forward (window.focus(), client.focus() after a notification click). Pass nil to clear.
- (void)setActivateContentsObserver:(nullable void (^)(NSView* view))handler
    NS_SWIFT_NAME(setActivateContentsObserver(_:));
// An extension asked for its side panel: chrome.sidePanel.open(), or a toolbar click with openPanelOnActionClick.
- (void)setExtensionSidePanelOpenObserver:(nullable void (^)(NSString* extId))handler
    NS_SWIFT_NAME(setExtensionSidePanelOpenObserver(_:));
// chrome.action.openPopup(): `handler` shows the extension's action popup and answers YES, or NO to fail the call.
- (void)setExtensionActionPopupOpenObserver:(nullable BOOL (^)(NSString* extId))handler
    NS_SWIFT_NAME(setExtensionActionPopupOpenObserver(_:));
// Block ad and tracker domains (a hosts-style file) as third parties in every profile, except on `hosts`.
- (void)setContentBlockingEnabled:(BOOL)enabled domainsFile:(NSString*)path exceptions:(NSArray<NSString*>*)hosts;
// Safe Browsing: Melon's local malware/phishing list on or off, and Google Safe Browsing on or off with the build's
// API key (nil/empty leaves Google off).
- (void)setSafeBrowsingLocalList:(BOOL)local google:(BOOL)google apiKey:(nullable NSString*)key;
// Melon's periodic Chrome Web Store check for extension updates.
- (void)setExtensionUpdatesEnabled:(BOOL)enabled;
// Password sync: every saved login in a profile ({origin, username, password, blocked}), and removing some.
- (void)exportPasswordsForProfileId:(NSString*)profileId completion:(void (^)(NSArray<NSDictionary*>*))completion;
- (void)removePasswords:(NSArray<NSDictionary<NSString*, NSString*>*>*)entries fromProfileId:(NSString*)profileId;

// Fired when the user picks "Inspect Element" inside an extension action popup. The shell pins the
// popover open (so it + its DevTools target survive the outside-clicks DevTools generates). Pass nil to
// clear.
- (void)setExtensionPopupInspectObserver:(nullable void (^)(void))handler
    NS_SWIFT_NAME(setExtensionPopupInspectObserver(_:));

// Fired when the inspected extension popup's DevTools window CLOSES, so the shell un-pins the popover and
// the normal dismiss-on-blur resumes. Pass nil to clear.
- (void)setExtensionPopupDevToolsClosedObserver:(nullable void (^)(void))handler
    NS_SWIFT_NAME(setExtensionPopupDevToolsClosedObserver(_:));

// Per-Space permission prompts (clipboard / camera / mic / geolocation / …), like Chrome/Arc. The
// observer fires on the main/UI thread when a page requests a capability that needs a user decision;
// it receives an opaque requestId, the requesting origin (e.g. "https://example.com/"), and a
// comma-separated list of permission keys (e.g. "clipboard", "camera_stream,mic_stream"). The shell
// shows a prompt and replies exactly once via -respondToPermission:allow:. Chrome persists the
// decision in the active Profile's content settings (= per Space), so a decided origin won't prompt
// again. Pass nil to clear. Selector: setPermissionObserver:.
- (void)setPermissionObserver:(nullable void (^)(NSString* requestId, NSString* origin,
                                                 NSString* kinds))handler
    NS_SWIFT_NAME(setPermissionObserver(_:));

// As -setPermissionObserver:, plus the requesting tab's view (the NSView -makeWebContentsView… returned; nil if
// unknown), so the shell can hold a request until that tab is on screen and anchor it there. Preferred when set.
- (void)setPermissionViewObserver:(nullable void (^)(NSString* requestId, NSString* origin, NSString* kinds,
                                                     NSView* _Nullable view))handler
    NS_SWIFT_NAME(setPermissionViewObserver(_:));

// Fired when a pending permission request is withdrawn before the user decided (the page navigated
// away or the tab closed), so the shell can drop its prompt card. Pass nil to clear.
- (void)setPermissionCanceledObserver:(nullable void (^)(NSString* requestId))handler
    NS_SWIFT_NAME(setPermissionCanceledObserver(_:));

// Resolve a pending permission request by its observer-supplied requestId. allow=YES grants (and
// persists) the capability for the origin; NO denies it. Safe no-op if the request is already gone.
- (void)respondToPermission:(NSString*)requestId allow:(BOOL)allow
    NS_SWIFT_NAME(respondToPermission(_:allow:));

// Whether a pending request can be allowed for this visit only (camera, microphone, location and the other
// capabilities Chrome offers "Allow this time" for), and that answer.
- (BOOL)permissionCanAllowOnce:(NSString*)requestId NS_SWIFT_NAME(permissionCanAllowOnce(_:));
- (void)respondToPermissionOnce:(NSString*)requestId NS_SWIFT_NAME(respondToPermissionOnce(_:));

// The per-Space state of the main permissions for `url` (camera/microphone/location/notifications/
// clipboard) → "allow" / "block" / "ask". Resolved on the view's Space Profile.
- (NSDictionary<NSString*, NSString*>*)permissionStatesForView:(NSView*)view url:(NSString*)url
    NS_SWIFT_NAME(permissionStates(forView:url:));
// Set one permission's per-Space state. state ∈ {allow, block, ask} ("ask" clears the exception).
- (void)setPermissionForView:(NSView*)view url:(NSString*)url type:(NSString*)type state:(NSString*)state
    NS_SWIFT_NAME(setPermission(forView:url:type:state:));

// Full-page screenshot via the DevTools protocol (Page.captureScreenshot + captureBeyondViewport) —
// no scroll-and-stitch, so sticky/fixed elements appear once. PNG (or nil) returned asynchronously.
- (void)captureFullPagePNGForView:(NSView*)view completionHandler:(void (^)(NSData* _Nullable))handler
    NS_SWIFT_NAME(captureFullPagePNG(forView:completionHandler:));
// Clip (element/region) screenshot via the DevTools protocol; rect is CSS px in page coordinates.
- (void)captureClipPNGForView:(NSView*)view
                            x:(double)x
                            y:(double)y
                        width:(double)width
                       height:(double)height
            completionHandler:(void (^)(NSData* _Nullable))handler
    NS_SWIFT_NAME(captureClipPNG(forView:x:y:width:height:completionHandler:));

// VERIFICATION ONLY: synthesize the "Inspect Element" context-menu action on the WebContents hosted
// by `view` (open DevTools at the given web-coords). Exercises the exact crash-prone path the
// right-click "Inspect Element" item triggers, so the render harness can confirm it does NOT crash a
// bare embedded WebContents (which has no chrome Browser). Not part of MelonEngineProtocol.
- (void)inspectElementForTestInView:(NSView*)view x:(int)x y:(int)y;

// VERIFICATION ONLY: reproduce the exact key-equivalent crash path. Synthesizes key-equivalent
// NSEvents (Cmd+A/Cmd+C/Cmd+F + arrow keys) to the WebContents' RenderWidgetHostViewCocoa hosted by
// `view`, driving -performKeyEquivalent: -> [NSApp.mainMenu cr_menuItemForKeyEquivalentEvent:] (the
// path that used to call +[AppController sharedController] and crash once a non-AppController owns
// NSApp.delegate). If `simulateModeBDelegate` is YES, NSApp.delegate is first replaced with a dummy
// (foreign) delegate to reproduce the Mode-B condition where Melon's Swift AppDelegate has displaced
// chrome's AppController. Returns after dispatching; the harness asserts the process kept running
// (no AppController CHECK fired). Not part of MelonEngineProtocol.
- (void)synthesizeKeyEquivalentsForTestInView:(NSView*)view
                          simulateModeBDelegate:(BOOL)simulateModeBDelegate;

// VERIFICATION ONLY: reproduce the second AppController crash — the termination path. With a foreign
// (non-AppController) NSApp.delegate installed to mimic Mode B, invoke -[BrowserCrApplication
// terminate:] (the exact selector Cmd+Q / Quit and chrome::AttemptExit drive). Before the fix this
// routed through +[AppController sharedController]'s CHECK_EQ(NSApp.delegate, sharedController) and
// SIGTRAPped. After the fix the swizzled terminate: takes the foreign-delegate branch and never
// touches the AppController. Runs in a TEST mode so it does NOT actually terminate the harness;
// returns YES if the no-crash foreign branch was reached. Not part of MelonEngineProtocol.
- (BOOL)terminateUnderModeBDelegateForTest;

// SYNCHRONOUS snapshot of the Chromium-rendered surface of the WebContents hosted by `view`,
// returned as PNG-encoded NSData (nil on failure). The Swift shell calls this as
// `snapshotPNG(for:)` to grab Chromium's GPU surface — cacheDisplay/WKWebView snapshots cannot
// read it. Uses the SAME compositor read-back as capturePNG: (RenderWidgetHostView::CopyFromSurface),
// blocking briefly on a nested run-loop until the async callback fires so the call is synchronous
// for the caller. MUST be called on the macOS main thread (the browser UI thread).
- (nullable NSData*)snapshotPNGForView:(NSView*)view;
// The same, scaled by the compositor so the PNG is at most `maxPixelWidth` pixels wide (0 = full size). Thumbnails use
// this so a large Retina window isn't read back and encoded at full resolution on the main thread.
- (nullable NSData*)snapshotPNGForView:(NSView*)view maxPixelWidth:(NSInteger)maxPixelWidth;
// The same without waiting: the PNG (nil on failure) goes to `done` on the main thread when the compositor hands the
// frame back. Nothing is pumped meanwhile, so the window keeps taking clicks and keys (the waiting version froze it for
// up to 12 s on a page that hadn't painted yet). Thumbnails use this.
- (void)snapshotPNGForView:(NSView*)view
             maxPixelWidth:(NSInteger)maxPixelWidth
                      done:(void (^)(NSData* _Nullable png))done;

// VERIFICATION ONLY: resolve `profileId` to its Chromium Profile and report the profile's on-disk
// path and off-the-record flag as a dictionary (@{ @"path": NSString, @"isOffTheRecord": NSNumber },
// or nil if no Profile resolves). Lets the render harness PROVE per-Space isolation: two distinct
// profileIds must resolve to two DIFFERENT profile paths, "default" must keep working, and an
// "incognito"-style id must report isOffTheRecord == YES. Not part of MelonEngineProtocol.
- (nullable NSDictionary<NSString*, id>*)profileInfoForIdForTest:(NSString*)profileId;

// VERIFICATION ONLY (TASK 1 — profile-destruction crash): exercise the exact ProfileDestroyer churn
// that crashed the real app. Resolves spaceA/spaceB/incognito profiles (holding the per-profile
// ScopedProfileKeepAlive added in profileForId:), creates + then DESTROYS WebContents bound to each,
// then pumps the run loop PAST ProfileDestroyer's destruction timeout (1s on macOS) so the destroyer
// would fire if a profile's keep-alive count had reached zero. Returns YES iff every resolved
// profile is STILL valid + stable afterwards (i.e. the keep-alive prevented destruction and no
// ~WebContentsOfBrowserContext NOTREACHED / abort occurred). The render harness asserts the
// PROFILE_DESTROYER_CHURN_OK marker this logs. Not part of MelonEngineProtocol.
- (BOOL)churnProfilesForTest;

// Create a Chromium WebContents bound to `profileId` and return its host
// NSView. The returned view is owned by the engine; the shell adds it to its view hierarchy.
// NOTE: the selector is `makeWebContentsViewWithProfileId:` to match Swift's @objc mapping of
// `func makeWebContentsView(profileId:)` in MelonEngineProtocol.
- (NSView*)makeWebContentsViewWithProfileId:(NSString*)profileId
    NS_SWIFT_NAME(makeWebContentsView(profileId:));

// Like the above but for an INTERNAL TOOL view (terminal / screenshot / editor / …): a trusted,
// chromeless view that does NOT get extension content-script injection, Web Store hooks, or a session
// tab id, and whose permission requests auto-allow (our own UI never prompts itself).
- (NSView*)makeInternalWebContentsViewWithProfileId:(NSString*)profileId
    NS_SWIFT_NAME(makeInternalWebContentsView(profileId:));

// Navigation + lifecycle, addressed by the view returned above.
- (void)load:(NSURL*)url in:(NSView*)view;
- (void)loadHTML:(NSString*)html baseURL:(nullable NSURL*)baseURL in:(NSView*)view;
// Tab visibility/focus: on show, WasShown() (fires the page's visibilitychange) + Focus() (gives the
// page keyboard focus so a terminal/agent input is ready to type without a click); on hide, WasHidden().
- (void)setVisible:(BOOL)visible forView:(NSView*)view;
// Memory Saver (Chrome's tab discarding, on by default in Melon): tabs hidden for hours are unloaded in
// place (the WebContents, its history and the shell's view are kept) and reload when shown again.
- (BOOL)memorySaverEnabled;
- (void)setMemorySaverEnabled:(BOOL)enabled;
// Unloading a page now (see melon_tab_awake.h; `trigger` is melon::UnloadTrigger: 0 idle, 1 memory short, 2 asked for).
// It reloads in place when next shown. The reasons it has to stay loaded, in words; empty when it may be unloaded:
- (NSArray<NSString*>*)awakeReasonsForView:(NSView*)view trigger:(NSInteger)trigger;
// Unloads it when nothing keeps it. Returns whether it was unloaded.
- (BOOL)unloadView:(NSView*)view trigger:(NSInteger)trigger;
- (BOOL)isViewDiscarded:(NSView*)view;
// For a problem report: the state of `view`'s page and what each renderer process hosts (no addresses or titles).
- (NSDictionary<NSString*, id>*)diagnosticsForView:(nullable NSView*)view;
- (void)goBackIn:(NSView*)view;
- (void)goForwardIn:(NSView*)view;
// The session history for `view`, oldest→newest. Each entry: @{ @"title": NSString, @"url": NSString,
// @"offset": NSNumber } where offset is relative to the current entry (negative = back, 0 = current,
// positive = forward). Drives the back/forward long-press history menu. Empty if no view/contents.
- (NSArray<NSDictionary<NSString*, id>*>*)historyEntriesIn:(NSView*)view;
// Navigate `view` to a history entry `offset` steps from the current one (negative back / positive
// forward), as returned by -historyEntriesIn:. No-op if the offset isn't reachable.
- (void)goToHistoryOffset:(NSInteger)offset in:(NSView*)view;
// Reopen a closed tab with its history: `urls`/`titles` (oldest→newest) become `view`'s session history with `index`
// current, then that entry loads. Only before `view` has loaded anything; otherwise it just loads the current entry.
- (BOOL)restoreHistoryURLs:(NSArray<NSString*>*)urls
                    titles:(NSArray<NSString*>*)titles
                     index:(NSInteger)index
                        in:(NSView*)view;
// Page security + SSL certificate details for `view`'s visible page (drives the Secure-button modal):
// @{ "scheme", "host", "secure": NSNumber(BOOL), "hasCert": NSNumber(BOOL), and when hasCert:
// "subject", "org", "issuer", "validFrom"/"validTo": NSNumber epoch-seconds }.
- (NSDictionary<NSString*, id>*)securityInfoForView:(NSView*)view;
// Mute / unmute a tab's audio, and query its muted state (tab audio controls).
- (void)setAudioMuted:(BOOL)muted forView:(NSView*)view;

/// getDisplayMedia's source picker. `info`: host, view (the asking tab's), sources [{kind: "tab"|"screen"|"window",
/// title, view | displayId | windowId+app+pid}]. Answer with an index into sources, or -1 to refuse.
- (void)setDisplayPickerHandler:(nullable void (^)(NSDictionary<NSString*, id>* info, void (^reply)(NSInteger index)))handler;
/// The sharing bar's buttons (the state dictionary's "tabShare": text, stop, shareHere; empty when nothing is shared).
- (void)stopTabShare:(NSView*)view;
- (void)shareThisTabInstead:(NSView*)view;
- (BOOL)isAudioMutedForView:(NSView*)view;
- (void)reloadIn:(NSView*)view;
- (void)reloadBypassingCacheIn:(NSView*)view;
- (void)stopIn:(NSView*)view;
- (void)setZoom:(double)z in:(NSView*)view;
// Zoom only this tab, without touching the per-site zoom Chrome remembers (Quick Ask's compact chat). z <= 0
// returns the tab to the per-site zoom.
- (void)setIsolatedZoom:(double)z in:(NSView*)view;
- (void)find:(NSString*)text forward:(BOOL)forward in:(NSView*)view;
- (void)clearFindIn:(NSView*)view;

// Register a callback for chrome-state changes (title/url/favicon/loading/back-forward).
// The dictionary keys are documented in melon_engine.mm (kMelonState* constants).
- (void)observe:(NSView*)view onChange:(void (^)(NSDictionary<NSString*, id>*))onChange;

#pragma mark - JavaScript evaluation (test automation)

// Execute `js` in the WebContents hosted by `view` (the page's main frame, global world) and call
// `handler` on the MAIN thread with the result stringified as JSON (e.g. `"\"hello\""` for a string,
// `42` for a number, `null` for undefined/no-result/failure). Uses ExecuteJavaScriptForTests in the
// global world so it works on arbitrary http(s) pages (plain ExecuteJavaScript is restricted to
// chrome://). The Swift shell calls this as `runJavaScript(_:inView:completionHandler:)`.
- (void)runJavaScript:(NSString*)js
               inView:(NSView*)view
    completionHandler:(void (^)(NSString* _Nullable result))handler;

#pragma mark - Print to PDF (⌘P)

// Render the WebContents hosted by `view` to a PDF document and call `handler` on the MAIN thread
// with the PDF bytes (nil on failure / empty page). Melon hosts a bare WebContents with no
// print-preview UI, so window.print() / ⌘P had no path; this gives the Swift shell a real print
// capability (it wires the Print menu item to write/open the returned PDF). Implemented via the same
// headless print-to-PDF path the DevTools `Page.printToPDF` command uses (HeadlessPrintManager +
// the PDF compositor → print_to_pdf::PdfPrintJob); no chrome Browser / no physical printer required.
// Defaults: Letter/portrait, chrome default margins, CSS backgrounds included. The handler may fire
// after this returns (the render+composite is async). Selector: printToPDF:completionHandler:.
- (void)printToPDF:(NSView*)view
    completionHandler:(void (^)(NSData* _Nullable pdf))handler;

#pragma mark - Web Store extensions (full MV3, §15)

// Load an UNPACKED extension from a folder (its top directory, where manifest.json lives) into the
// engine's Profile via extensions::UnpackedInstaller. The extension is granted its declared
// permissions and enabled, so its content scripts / background / action run immediately. The loaded
// path is persisted (under the user-data dir) and re-loaded on the next initializeBrowserProcess so
// it survives relaunch. Returns the loaded extension id once known (this method kicks off an async
// load and waits briefly for completion), or nil on failure.
- (nullable NSString*)loadExtensionFromPath:(NSString*)path;

// Installed extensions as dicts: id, name, version, iconURL, enabled, optionsURL. Scoped to the ACTIVE
// extension profile (-setActiveExtensionProfileId:), so this reflects only the current Space's extensions.
- (NSArray<NSDictionary<NSString*, id>*>*)listExtensions;
- (void)setExtension:(NSString*)extId enabled:(BOOL)enabled;
- (void)removeExtension:(NSString*)extId;

// Scope extension operations (list/install/load/popup) to a Space's profile. The shell calls this on
// every Space switch with the Space's profileId (the same value its tabs use); pass nil/"" for the
// shared Default profile. Extensions are per-Space: an extension installed in one Space's profile does
// not appear in another's.
- (void)setActiveExtensionProfileId:(nullable NSString*)profileId
    NS_SWIFT_NAME(setActiveExtensionProfileId(_:));
// Copy every user extension from the Default profile into `profileId` (for a newly-scoped Space).
// Returns the number queued for import.
- (NSInteger)importExtensionsIntoProfileId:(NSString*)profileId
    NS_SWIFT_NAME(importExtensions(intoProfileId:));
// The extension's options page hosted in an extension-process WebContents (so it isn't blocked); the
// shell shows the returned view in a window and calls -closeExtensionOptionsView: when it closes.
- (nullable NSView*)makeExtensionOptionsViewForId:(NSString*)extId;
- (void)closeExtensionOptionsView:(NSView*)view;

// Host a Browser-DEPENDENT chrome:// WebUI page (chrome://settings, history, …) in a windowless host
// Browser so it renders instead of crashing in Mode B; returns the view for the shell to put in a window.
// The shell calls -closeWebUIView: when the window closes.
- (nullable NSView*)makeWebUIView:(NSString*)urlString;
- (nullable NSView*)makeWebUIView:(NSString*)urlString profileId:(NSString*)profileId;
- (void)closeWebUIView:(NSView*)view;
// Trigger a keyless Web-Store install for an extension id (routes via the engine, §15). Downloads
// the .crx from the Google CRX endpoint (prodversion=120.0.6099.0) and installs it via
// extensions::CrxInstaller into the engine's Profile. The selector matches the Swift shell's
// `installExtension(fromWebStoreId:)` (ObjC name installExtensionFromWebStoreId:).
- (void)installExtensionFromWebStoreId:(NSString*)extId;
// A host name as Chromium shows it (IDN spoof checks).
- (NSString*)displayHostForHost:(NSString*)host NS_SWIFT_NAME(displayHost(forHost:));
// The shell's confirmation UI. Without one, installs that need consent are refused.
- (void)setExtensionPromptObserver:(nullable MelonPromptHandler)handler;
// Register a callback fired when the installed-extension set changes.
- (void)observeExtensions:(void (^)(void))onChange;

// The PNG bytes of an extension's toolbar action (browser_action/action) default icon at the given
// pixel size, read from the extension's declared default_icon set (nil if the extension has no
// action icon). Lets the Swift shell draw real toolbar action buttons. No chrome Browser required.
- (nullable NSData*)extensionActionIconPNG:(NSString*)extId size:(double)px;

// Perform an extension's toolbar action (the click a user makes on the toolbar button). If the
// action declares a default_popup, the popup page is loaded into the WebContents hosted by `view`
// (Melon owns no popup window/Browser, so the shell decides where to host it); otherwise this
// dispatches the chrome.action.onClicked event to the extension. No chrome Browser required.
- (void)performExtensionAction:(NSString*)extId inView:(NSView*)view;

// Click an extension's toolbar action. If it has a popup, returns an NSView (the popup's own
// WebContents) for the shell to host in an NSPopover — it does NOT navigate the active tab. If there
// is no popup, dispatches chrome.action.onClicked against `activeView`'s tab and returns nil.
// `activeView` is the active tab's content view (resolves the current tab id). Selector
// makeExtensionPopupViewForId:inActiveView:.
- (nullable NSView*)makeExtensionPopupViewForId:(NSString*)extId
                                   inActiveView:(NSView*)activeView
    NS_SWIFT_NAME(makeExtensionPopupView(forId:inActiveView:));

// Release the popup WebContents created above (call when the NSPopover closes).
- (void)dismissExtensionPopup;

// Install-time permission warnings for an installed extension (Chrome's install-prompt strings).
- (NSArray<NSString*>*)permissionWarningsForId:(NSString*)extId
    NS_SWIFT_NAME(permissionWarnings(forId:));

// Side panel: host the extension's side-panel page in a WebContents and return its NSView for the shell to
// dock in a side pane; nil if the extension has none. extensionHasSidePanel: gates the "open" affordance.
- (nullable NSView*)makeExtensionSidePanelViewForId:(NSString*)extId
                                       inActiveView:(NSView*)activeView
    NS_SWIFT_NAME(makeExtensionSidePanelView(forId:inActiveView:));
- (void)dismissExtensionSidePanel;
- (BOOL)extensionHasSidePanel:(NSString*)extId NS_SWIFT_NAME(extensionHasSidePanel(_:));

// Extension keyboard commands: a list of {id,name,description,key,cmd,ctrl,alt,shift} the shell matches
// against key events; fire one by name (returns a popup NSView for action commands that open a popup).
- (NSArray<NSDictionary<NSString*, id>*>*)extensionCommands;
- (nullable NSView*)fireExtensionCommand:(NSString*)extId
                                    name:(NSString*)cmdName
                            inActiveView:(NSView*)activeView
    NS_SWIFT_NAME(fireExtensionCommand(_:name:inActiveView:));

// Re-assert the popup's visibility once the shell has placed its view in the on-screen NSPopover, so the
// compositor attaches a surface and the popup paints (avoids the blank-popover race). Call from onAppear.
- (void)presentExtensionPopupContents;

// The live popup's latest renderer-reported preferred (content) size, or NSZeroSize before the first
// report. The shell reads this when its popover appears so an already-loaded popup opens at the right
// size; subsequent changes arrive via the "MelonExtensionPopupResized" NSNotification.
- (NSSize)extensionPopupPreferredSize;

// Chrome's real password engine runs per WebContents; its Save/Update prompt is shown by the SHELL (Mode B has
// no Browser toolbar to anchor Chrome's bubble). The observer fires on the UI thread when a login was
// submitted and Chrome offers to save/update it: (promptId, view, origin "https://host", username, isUpdate).
// Reply exactly once via -respondToPasswordPrompt:action: with action in {"save","never","notnow"}.
- (void)setPasswordSaveObserver:(nullable void (^)(NSString* promptId, NSView* view, NSString* origin,
                                                   NSString* username, BOOL isUpdate))handler
    NS_SWIFT_NAME(setPasswordSaveObserver(_:));
// Fired when a pending prompt is withdrawn before the user answered (navigation / tab closed).
- (void)setPasswordSaveCanceledObserver:(nullable void (^)(NSString* promptId))handler
    NS_SWIFT_NAME(setPasswordSaveCanceledObserver(_:));
- (void)respondToPasswordPrompt:(NSString*)promptId action:(NSString*)action
    NS_SWIFT_NAME(respondToPasswordPrompt(_:action:));
// "Install as app" (PWA) via Chrome's web-app system. `prompt` asks the user (call decide once); `done` gets
// the app id, or nil + an error ("cancelled" when the user declined).
- (void)installWebAppInTab:(NSView*)view
                    prompt:(void (^)(NSString* name, NSString* startURL, NSData* _Nullable iconPNG,
                                     void (^decide)(BOOL accept)))prompt
                completion:(void (^)(NSString* _Nullable appId, NSString* _Nullable error))done
    NS_SWIFT_NAME(installWebApp(inTab:prompt:completion:));
// [{id, name, startURL, scope}] for the profile's installed apps.
- (NSArray<NSDictionary*>*)webAppsForProfileId:(NSString*)profileId NS_SWIFT_NAME(webApps(forProfileId:));
- (nullable NSString*)webAppIdForURL:(NSString*)url profileId:(NSString*)profileId
    NS_SWIFT_NAME(webAppId(forURL:profileId:));
- (void)uninstallWebApp:(NSString*)appId profileId:(NSString*)profileId completion:(void (^)(BOOL ok))done
    NS_SWIFT_NAME(uninstallWebApp(_:profileId:completion:));

// Chrome's search engines for a profile (TemplateURLService: the prepopulated ones plus the site searches Chrome
// detects as you browse, from OpenSearch descriptions and search forms). [{name, keyword, faviconURL, isDefault,
// active}], leaving out engines the user turned off and the @bookmarks/@history starter pack. Empty until the service
// has loaded (this call starts the load).
- (NSArray<NSDictionary*>*)searchEnginesForProfileId:(NSString*)profileId
    NS_SWIFT_NAME(searchEngines(forProfileId:));
// The results page for `terms` on the engine with `keyword` (Chrome fills the template), or nil. `use` = the user is
// searching with it now: an engine Chrome detected on its own is turned on, as choosing it in Settings would.
- (nullable NSString*)searchURLForKeyword:(NSString*)keyword
                                    terms:(NSString*)terms
                                profileId:(NSString*)profileId
                                      use:(BOOL)use
    NS_SWIFT_NAME(searchURL(forKeyword:terms:profileId:use:));
// Chrome's address / card save prompts (autofill). Mode B has no toolbar for Chrome's bubbles, so the shell
// presents them. dispatch(promptId, kind, details): kind is "address-save" | "address-update" | "card-save";
// details has title/body/summary/ok/cancel (+ original, holder, expiry, requestName, requestExpiry).
// Answer exactly once via -respondToAutofillPrompt:action:values: (action "accept" | "decline"; values
// {name, month, year} when the card prompt asked for them).
- (void)setAutofillPromptObserver:(nullable void (^)(NSString* promptId, NSString* kind,
                                                     NSDictionary* details))handler
    NS_SWIFT_NAME(setAutofillPromptObserver(_:));
- (void)setAutofillPromptCanceledObserver:(nullable void (^)(NSString* promptId))handler
    NS_SWIFT_NAME(setAutofillPromptCanceledObserver(_:));
- (void)respondToAutofillPrompt:(NSString*)promptId action:(NSString*)action values:(nullable NSDictionary*)values
    NS_SWIFT_NAME(respondToAutofillPrompt(_:action:values:));
// One-time import of logins from Melon's legacy Keychain-backed store into the Space's Chrome login DB.
// Each entry: {origin, username, password}. Returns the number queued (async write).
- (NSInteger)importPasswords:(NSArray<NSDictionary<NSString*, NSString*>*>*)entries
                 intoProfileId:(NSString*)profileId
    NS_SWIFT_NAME(importPasswords(_:intoProfileId:));
// Cookies from another browser's Cookies database (decrypted by the shell) into the Space's profile, so its sites stay
// signed in. Each entry is one row: name, value, domain, path, creation/expires/lastAccess/lastUpdate (microseconds
// since 1601), secure, httpOnly, sameSite, priority, sourceScheme, sourcePort, sourceType, topFrameSiteKey,
// hasCrossSiteAncestor. `completion` gets how many the cookie store accepted.
- (void)importCookies:(NSArray<NSDictionary*>*)entries
        intoProfileId:(NSString*)profileId
           completion:(nullable void (^)(NSInteger accepted))completion
    NS_SWIFT_NAME(importCookies(_:intoProfileId:completion:));

// Cast (media router). canCastView: reports whether casting is available for the tab; castTabForView:
// opens Chrome's Cast / device-picker dialog anchored to the tab.
- (BOOL)canCastView:(NSView*)view;
- (void)castTabForView:(NSView*)view;

@end

NS_ASSUME_NONNULL_END

#endif  // MELON_EMBEDDER_MELON_ENGINE_H_
