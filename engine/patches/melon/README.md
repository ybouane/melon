# engine/patches/melon — Melon's own Chromium patches

Applied **after** ungoogled-chromium's patch series + domain substitution (`engine/build/20-apply.sh`,
with `MELON_INTEGRATE=1`). The apply step is **all-or-nothing per patch** and gated on a clean
`patch --dry-run`, so a patch that doesn't fit this Chromium is skipped (never half-applied).

Melon is based on **ungoogled-chromium**; these are the *minimal* additions that make it Melon.

## Web Store extensions (keyless, no proxy server)
ungoogled disables the Chrome Web Store and rewrites Google domains to `*.qjz9zk`. Melon doesn't
patch Chrome's own downloader back on: the engine overlay does the whole flow itself.
`MelonWebStoreInstallObserver` hooks "Add to Chrome" on chromewebstore.google.com, and
`-fetchAndInstallCRXForId:` downloads the CRX from `clients2.google.com/service/update2/crx` (with the
real `prodversion`) and hands it to `CrxInstaller`, which requires the store's publisher signature. Because
ungoogled removed Chrome's scheduler, `embedder/melon_extension_updater.cc` (all platforms) asks the update
service about every 5 hours which installed store extensions have a newer version, downloads only those, and
passes the store's malware and policy flags to Chrome's handler. There's no API key and no proxy
(rationale: `../../docs/adr/0001-engine-base.md`).

| Patch | Touches | Why |
|---|---|---|
| `0003-webstore-chrome-brand.patch` | `components/embedder_support/user_agent_utils.cc` | Advertises the "Google Chrome" brand in the UA client hints, so the Web Store shows its install button instead of a "Switch to Chrome" upsell. |

## chrome://melon WebUI (overlay + registration)
A legacy privileged page. The added source lives in `../../overlay` (`chrome/browser/melon/melon_ui.*` + `BUILD.gn`,
copied in, no patch). Its **registration** patches at `engine/patches/0001-register-melon-webui.patch`
(WebUIControllerFactory) and `0002-melon-build-deps.patch` (chrome/browser deps) are template-quality
(version-specific context) and are skipped; the product serves its tools through `melon://` and does not need them. Refresh them the same way `0002` here was built: read the
vanilla file via `git -C build/src show HEAD:<path>`, author the hunk with exact context, and
`patch --dry-run` against a temp extract.

## Verifying a patch applies (no full build needed)
```bash
cd engine/ungoogled-chromium-macos
TMP=$(mktemp -d); git -C build/src show HEAD:<path> > "$TMP/<path>"   # extract vanilla file(s)
patch -d "$TMP" -p1 --dry-run -i <abs path to .patch>                 # ✓ = applies cleanly
```

## Mode B browser-window lookup
| Patch | Touches | Why |
|---|---|---|
| `0007-browser-window-lookup-embedder-fallback.patch` | `chrome/browser/ui/views/frame/browser_view.cc` (`BrowserWindow::FindBrowserWindowWithWebContents`) | Chrome's autofill address/card controllers call `FindBrowserWindowWithWebContents(wc)->GetAutofillBubbleHandler()`. In Mode B the host Browser's window is Melon's stub `BrowserWindow`, not a `BrowserView`, so the lookup returned null and the first save-address prompt crashed. Falls back to `browser->window()`. |
| `0017-browser-window-lookup-past-embedder-widget.patch` | `chrome/browser/ui/views/frame/browser_view.cc` (on top of 0007) | On Windows and Linux the window showing a page is a views widget without a `BrowserView`, so the lookup returned null before reaching 0007's fallback and saving an address crashed Melon. It now goes on to the host Browser with the tab. The Windows and Linux `build.sh` apply it to checkouts already prepared. |
| `0018-copy-link-without-trackers.patch` | `chrome/browser/renderer_context_menu/render_view_context_menu.cc` (on top of 0016) | Windows/Linux shell: the page menu's Copy Link Address goes through a hook the shell sets, which removes tracking parameters as the Mac does; without the hook (macOS) Chrome behaves as before. Applied by the Windows and Linux `build.sh`. |
| `0008-autofill-address-promo-null-browser-view.patch` | `chrome/browser/ui/autofill/address_bubbles_controller.cc` | After accepting a save-address prompt Chrome runs `FindBrowserWindowWithWebContents(wc)->AsBrowserView()->browser()` for a Google iOS promo; Mode B has no `BrowserView`, so the accept crashed. Returns early when there is none. |
| `0009-read-anything-detach-without-side-panel.patch` | `chrome/browser/ui/read_anything/read_anything_side_panel_controller.cc` | When the active tab of a host Browser detached (Melon quitting, or an extension closing or moving the active tab), Reading Mode's `TabWillDetach` hit `CHECK_IS_TEST()` because Mode B's stub window has no side panel, crashing Melon. With no side panel there's nothing to close, so it returns. |
| `0019-no-toast-without-an-anchor.patch` | `chrome/browser/ui/toasts/toast_controller.cc` | The page menu's Copy Link Address (and Copy Image) raise a "copied" toast. Mode B's host Browser has nowhere to anchor it, and Chrome checked that only a test would get there, which crashed Melon. With no anchor no toast is shown. All platforms. |
| `0021-clear-browsing-data-without-browser-view.patch` | `chrome/browser/ui/webui/settings/settings_clear_browsing_data_handler.cc` | "Delete browsing data" in `chrome://settings` tells the BrowserView about it (for in-product help) and CHECKed that one exists, so it crashed Melon. With none it returns (also in `settings_utils.cc`, which does the same behind a feature). All platforms. |
| `0020-desk-view-camera.patch` | `media/base/mac/video_capture_device_avfoundation_helpers.mm` | Pages (and the recorder) list the Desk View camera too (macOS 13+): Chromium asks macOS for built-in, external and Continuity cameras only. macOS. |
| `0012-notification-fullscreen-check-without-exclusive-access.patch` | `chrome/browser/notifications/platform_notification_service_impl.cc` | Before showing a web notification Chrome asks whether the page's window is fullscreen through `ExclusiveAccessManager::From(browser)`, which Mode B's host Browser doesn't have, so a notification from the site in the active tab (Gmail, Slack) crashed Melon. With no manager the window counts as not fullscreen. |
| `0027-mac-notifications-current-api.patch` | `chrome/services/mac_notifications/mac_notification_{provider_impl,service_un}.mm`, `chrome/browser/notifications/mac/notification_utils.cc` | The shell posts its own notifications with `UNUserNotificationCenter`, and macOS refuses a bundle that also uses `NSUserNotificationCenter`, so no web notification appeared. The browser process uses Chrome's `UNUserNotificationCenter` service, which now leaves notifications it didn't create alone. The "(Alerts)" helper's `NSUserNotificationCenter` showed nothing, so `requireInteraction` and progress notifications take the same path as the rest. |
| `0028-tab-share-bars-in-the-capturers-profile.patch` | `chrome/browser/ui/views/tab_sharing/tab_sharing_ui_views.cc` | Chrome puts the "Stop sharing / Share this tab instead" bars on the tabs of the last used profile. Each Melon Space is its own profile, so its tabs got none; they now go on the capturing page's profile. All desktop platforms. |
| `0013-file-system-access-restore-bubble-without-browser-view.patch` | `chrome/browser/ui/views/file_system_access/file_system_access_restore_permission_bubble_view.cc` | A site restoring access to files it opened before shows Chrome's restore bubble, anchored to the page-info icon of a BrowserView that Mode B doesn't have, so Melon crashed. With no BrowserView the request is answered "dismissed" (the site asks again with a regular prompt) and the queue moves on. |
| `0014-file-system-access-embedder-prompt.patch` | `chrome/browser/file_system_access/file_system_access_permission_request_manager.{h,cc}` | Adds `SetEmbedderPrompt()`: when set, File System Access requests (a site asking to read or edit files and folders it was given, e.g. after a restart) go to the embedder instead of Chrome's Views dialogs. Melon shows them on its native permission card (kinds `files-read` / `files-edit`), so "Reconnect" works instead of crashing. |
| `0015-no-reading-mode-context-item.patch` | `chrome/browser/renderer_context_menu/render_view_context_menu.cc` | Chrome's "Open in reading mode" page context-menu entry needs the Browser's side panel, which the host Browser does not have, so the click did nothing. The entry is no longer added. |
| `0016-translate-page-menu-item.patch` | `chrome/browser/renderer_context_menu/render_view_context_menu.cc` | Windows/Linux shell: the page context menu offers "Translate to <language>" (as the Mac does) and hands it to the shell translator through a hook it sets; without the hook (macOS) Chrome behaves as before. |
| `0025-security-component-updates.patch` | `components/component_updater`, `components/update_client` | ungoogled points the component updater at a blocked domain and returns early from every update check, so revoked certificates (CRLSet), certificate transparency and pinning data, and TLS error rules never updated. Fetches those three from Google, and nothing else (Widevine, hints, models… stay unfetched). All platforms. |
| `0026-keep-busy-pages-loaded.patch` | `chrome/browser/performance_manager/policies/discard_eligibility_policy.{h,cc}`, `content/browser/renderer_host/render_frame_host_impl.cc`, `content/public/browser/melon_live_connection.h` | Chrome's Memory Saver unloads pages that are downloading, show a submitted form's result, warn before leaving or hold a WebSocket, WebTransport or WebRTC connection. Adds an embedder veto to the discard rules and a query for a frame's live connections (see `melon_tab_awake.h`). All platforms. |
| `0029-no-melon-address-on-printed-pages.patch` | `chrome/browser/ui/webui/print_preview/print_preview_handler.cc` | The header and footer of a page printed from a Melon tool (the Markdown or HTML preview) carried the internal `melon://editor/?path=…` address. It is left empty for `melon://` pages. All platforms. |

## Bundle + team identifier
| Patch | Touches | Why |
|---|---|---|
| `0010-melon-bundle-and-team-id.patch` | `chrome/app/theme/chromium/BRANDING` | Sets `MAC_BUNDLE_ID` to `surf.melon.browser` and `MAC_TEAM_ID` to the signing team. Chromium builds its Keychain access groups (Touch ID passkeys, device-bound session keys, secure payment confirmation) from these, so they must name the app. A fork signing with its own identity should set its own values. Changing it regenerates `chrome_version.h`, which recompiles most of `//chrome`. |

## Keychain item for cookie and password encryption
| Patch | Touches | Why |
|---|---|---|
| `0011-melon-safe-storage.patch` | `components/os_crypt/common/keychain_password_mac.mm` | OSCrypt keeps its key in the "Melon Safe Storage" keychain item instead of "Chromium Safe Storage". That item is shared with every other Chromium build, so reading it made macOS ask for the login keychain password on install. Profiles encrypted under the old item lose their cookies and saved passwords (no migration). |
