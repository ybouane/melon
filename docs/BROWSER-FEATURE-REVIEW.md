# Melon: Browser Feature Review

An audit of Melon (Chromium embedded without a `chrome::Browser`, native Swift/AppKit shell) against what a
full desktop browser such as Chrome, Edge or Arc supports. Each row was checked against the source tree.
Status legend:

- ✅ **Done**: implemented
- 🟡 **Partial**: works with limits or rough edges
- ❌ **Missing**: not implemented
- (unverified): code is present, or was claimed, but behavior was not confirmed at runtime in this review

Tags show where the work lives: **[engine]** Chromium C++ embedder, **[swift]** AppKit shell,
**[web]** the web tool apps, **[native]** macOS integration, **[build]** build flags or bundled binaries.

---

## 1. Dialogs and page UI surfaces

| Feature | Status | Notes |
|---|---|---|
| alert / confirm / prompt, beforeunload | ✅ | Native alerts from the engine's JS dialog manager **[engine]** |
| File chooser (`<input type=file>`, directory, save) | ✅ | Open/save panels **[engine]** |
| File System Access prompts | ✅ | Native permission card; handle permissions are not persisted across sessions |
| Context menu | ✅ | Native menu for link, image, page, selection and extension items; spelling suggestions and Learn Spelling; Speech ▸ Start/Stop Speaking |
| Find in page (⌘F) | ✅ | Chromium find helper with a native find bar |
| `window.open` / `target=_blank` | ✅ | Opens as tab, split or peek |
| HTTP auth (401) dialog | ✅ | Native username/password prompt **[engine]** |
| HTML5 fullscreen (`requestFullscreen`) | ✅ | Engine hook plus shell fullscreen presentation |
| Hovered-link status bubble | ✅ | `UpdateTargetURL` is surfaced in the shell (unverified visual polish) |
| Color picker (`<input type=color>`) | ❌ | No `OpenColorChooser`; the eyedropper is handled via the macOS screen sampler |
| `<select>` popups, date/time pickers, form validation bubbles | (unverified) | Standard Chromium popup widgets; not confirmed in this review |

## 2. Permissions and device access

| Capability | Status | Notes |
|---|---|---|
| Geolocation, camera, microphone, notifications, clipboard, MIDI, sensors, idle, local fonts, window management, storage access, and others | ✅ | Per-Space prompts with per-site persistence in the tool-menu "Site permissions" section |
| Camera/microphone "in use" indicator | ✅ | Driven by Chromium's capture indicator |
| Screen share (`getDisplayMedia`) with picker | ✅ | Native source picker for screens, windows and tabs |
| WebUSB / WebHID / Web Serial / Web Bluetooth choosers | ✅ | Delegates plus a native device chooser **[engine][swift]** |
| Passkeys / WebAuthn | 🟡 | FIDO2 security keys work through Chromium's stack. Platform passkeys (iCloud Keychain, Touch ID) need an Apple-granted entitlement; the groundwork is in place (see `docs/PASSKEYS.md`) |
| FedCM account chooser, Payment Request / Apple Pay | ❌ | |
| Autofill address/card save and update prompts | ✅ | Native cards on top of Chromium's autofill controllers |

## 3. Media and graphics

| Feature | Status | Notes |
|---|---|---|
| WebGL / WebGL2 / WebGPU, WebRTC, WebCodecs, MediaRecorder | ✅ | |
| H.264 / AAC / MP3 playback | ✅ | `canPlayType` reports H.264, AAC, MP3 and VP9 as supported in the running app |
| Widevine / EME DRM | 🟡 | Reuses the CDM from an installed Google Chrome; without Chrome installed, DRM sites do not play |
| Picture-in-Picture (video) | ✅ | Plus optional automatic PiP when switching away from a playing tab |
| Document Picture-in-Picture | ❌ | |
| Media Session / Now Playing | 🟡 | Page media metadata and controls appear in a sidebar Now Playing card; no system Now Playing center or hardware media-key integration |
| Cast | 🟡 | Device picker present, off by default and toggled at launch from settings; AirPlay as a sink is not supported |
| Screen recording | ✅ | Built-in recorder with HUD (a shell feature, not a web API) |

## 4. Downloads, files and documents

| Feature | Status | Notes |
|---|---|---|
| Downloads | ✅ | Engine download manager delegate feeding a native downloads popover (progress, pause/resume, reveal, share) |
| Save As prompt | 🟡 | Downloads save without asking by default; a save panel is used for explicit "Save as" actions |
| PDF viewing | ✅ | Chromium's built-in viewer opens in-tab (thumbnails, zoom, print, download); no embedder-specific code needed |
| Print / Print to PDF (⌘P) | ✅ | Headless print-to-PDF path, opened in Preview; no native print panel with printer selection |
| Save Page As (MHTML) | 🟡 | Context-menu entry only |
| View Source | ✅ | |

## 5. Navigation and browsing UX

| Feature | Status | Notes |
|---|---|---|
| History, session restore, reopen closed tab | ✅ | |
| Per-site zoom, favicons, command bar with suggestions, search-engine Tab-to-search | ✅ | |
| Tabs: pin, favorites, folders, drag reorder, archive, middle-click close | ✅ | |
| Split view (recursive grid of panes) | ✅ | Drag-to-split, resizable dividers, persisted layout |
| Tab switcher (⌃Tab, most-recently-used with previews) | ✅ | |
| Peek ("Little Arc") window, Quick Ask | ✅ | |
| Memory management | ✅ | Lazy restore, tab freezing, discard of idle tabs, memory-pressure unloading, Task Manager window |
| Spellcheck | ✅ | macOS spell checker with context-menu suggestions |
| Password manager | ✅ | Chromium's password engine with a native save banner and `chrome://settings/passwords` |
| macOS AutoFill and card/address autofill | ✅ | |
| Translate | ✅ | Opt-in page translation through Google Translate with an offer card |
| Reader mode (⌥⌘R) | 🟡 | A lightweight in-page extractor; not Chromium's DOM Distiller |
| Import from other browsers | ✅ | Chromium-family browsers, Firefox and Safari (Safari needs Full Disk Access) |
| Ad and tracker blocking | ✅ | Built in; local blocklist |
| Link cleaning (tracking parameters) | ✅ | |
| Shortcuts customization | ✅ | Arc-style, configurable |
| Reading list | ❌ | |
| Bookmarks | ✅ | Modeled as pinned tabs and favorites plus `melon://bookmarks` |
| Back-forward cache | ✅ | Chromium default |

## 6. Extensions (MV3)

| Feature | Status | Notes |
|---|---|---|
| Load unpacked / CRX, enable, disable, remove, Chrome Web Store install | ✅ | |
| Action popups, content scripts, options pages | ✅ | |
| Install permission dialog, auto-update | ✅ | |
| Keyboard commands, side panel | ✅ | |
| `chrome.tabs` / `chrome.windows` | ✅ | Web tabs are backed by a per-profile host `Browser` |
| declarativeNetRequest | (unverified) | |
| Omnibox keyword API | ❌ | Deferred |
| Extensions in every Space profile | 🟡 | Extensions load into one profile while each Space can use its own; popups from other-profile Spaces have limits |
| identity / sync / gcm APIs | ❌ | Need Google services absent from the ungoogled base |

## 7. Security and privacy

| Feature | Status | Notes |
|---|---|---|
| Site isolation, sandboxing | ✅ | Chromium default |
| HTTPS lock and certificate details | ✅ | |
| Certificate-error interstitial | ✅ | Chromium's "Your connection is not private" page shows for an expired/untrusted certificate (Advanced / Back to safety); verified in the running app |
| Private windows, per-Space profiles | ✅ | Spaces share web data by profile |
| Safe Browsing | 🟡 | Local blocklist; Google Safe Browsing is optional and needs a key supplied at build time |
| Privacy switches for Google services | ✅ | Settings ▸ Privacy |
| Clear browsing data, cookie controls | 🟡 | Delegated to Chromium's `chrome://settings` pages |
| Component updater | ❌ | Disabled in the ungoogled base |
| Secrets and keys in the macOS Keychain | ✅ | |

## 8. macOS integration

| Feature | Status | Notes |
|---|---|---|
| Menu bar, shortcuts, system fullscreen | ✅ | |
| Default browser, links from other apps | ✅ | URL types declared; first-launch and day-one prompts to set default |
| Web Notifications | ✅ | Delivered through Notification Center (unverified end to end) |
| Dock badge | ✅ | |
| Accessibility (VoiceOver) for the native shell | 🟡 | Labels, actions, announcements, Reduce Motion/Transparency; not verified at runtime with VoiceOver (`docs/ACCESSIBILITY.md`) |
| Auto-update | ✅ | Built-in updater with dev and stable channels |
| Handoff, Services menu, Touch Bar, Spotlight indexing | ❌ | |
| Native sharing (share sheet) | 🟡 | Page URL and downloads; the Web Share API is not routed to it |

## 9. PWAs / web apps

| Feature | Status | Notes |
|---|---|---|
| Install page as app, installed-apps menu, per-Space launch | ✅ | Chromium's manifest and install pipeline with a native confirmation |
| Dock or Launchpad app shims, file/protocol handlers, share target | ❌ | |

## 10. Other web APIs

| API | Status |
|---|---|
| Web Share → macOS share sheet | ❌ |
| Web Speech (recognition) | ❌ |
| Push API | ❌ (no push service) |
| Service workers, IndexedDB, Cache, storage quota, WebSockets, WebTransport | ✅ (Chromium default) |

## 11. Beyond a conventional browser

Features that sit alongside the browser: Spaces (local or remote over SSH), built-in tool tabs (terminal, editor,
files, git, search, screenshot studio, notes, tasks), agent sessions, Space and tab sync, and an iOS companion app.
Optional accounts and sync are available in official builds. These are described in
`docs/FEATURES-AND-ARCHITECTURE.md`.

---

## Remaining gaps, by priority

1. Platform passkeys (needs the Apple entitlement and provisioning profile).
2. Widevine without a separately installed Chrome.
3. System Now Playing and media-key integration.
4. Color picker, Document PiP, Web Share, Web Speech recognition.
5. Reading list, a fuller Reader mode, Handoff and Services.
6. Runtime VoiceOver verification.
7. Load extensions into every Space profile; omnibox keyword API.

## To verify at runtime

`<select>` popups, date/time pickers, validation bubbles, declarativeNetRequest, end-to-end Web Notifications
(the permission state reads `default`, as expected).
