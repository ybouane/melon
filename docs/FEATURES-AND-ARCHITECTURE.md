# Melon — Features & Architecture

Melon is an AI-first, project-centric, Arc-style browser on **real Chromium** (ungoogled) with a native
macOS shell. The engine is currently **Chromium 159.0.8154.108** (ungoogled-chromium; pins in `engine/config.env`). This document lists what the browser supports today and explains how the pieces fit together.

> Sources: the codebase, `AGENTS.md`, `engine/EMBEDDING_STATUS.md`.
> [`docs/BROWSER-FEATURE-REVIEW.md`](BROWSER-FEATURE-REVIEW.md) is an earlier feature review; some of its
> "missing" items have since landed (downloads UI, password manager). Items marked **(unverified)** were
> not re-tested while writing this.

---

## 1. Architecture

### 1.1 The four layers

```
┌──────────────────────────── Melon.app ────────────────────────────┐
│ 1. Swift shell (AppKit + SwiftUI)   macos/Sources/Melon            │
│    window · sidebar · tab strip/panes · omnibox · Spaces · menus   │
│        │  MelonEngineProtocol (ObjC, loaded via NSClassFromString) │
│ 2. Engine: Melon.framework (Chromium, "Mode B")                    │
│    bare WebContents, per-profile stub Browser, melon:// scheme     │
│        │  melon:// requests relayed over a unix socket (no port)   │
│ 3. Core (Node/TS child process)     core/                          │
│    spaces · pty · agents · fs · git · lsp · search · secrets · mcp │
│        │  serves the web tools + typed RPC                         │
│ 4. Web tools (React/TS, Vite)       apps/browser-chrome, packages/ │
│    editor · terminal · files · git · agent · notes · … one origin  │
│    each: melon://<tool>/                                           │
└─────────────────────────────────────────────────────────────────────┘
```

**1. Swift shell.** Owns the *window chrome*: window, sidebar, tab strip, split panes, omnibox/command bar,
Spaces, menus, settings, downloads popover, permission prompts, extension popups. It loads `Melon.framework`
at runtime with `NSClassFromString` and talks to it through `MelonEngineProtocol` (`EngineBridge.swift`).
If the framework is absent it falls back to a WKWebView host (dev only; never test with it).
Key types: `AppModel`, `TabModel` (tabs/spaces/folders/hibernation), `PaneLayout` (split tree),
`TabHostView`, `SidebarView`, `CommandBar`, `MainWindowController`.

**2. Engine ("Mode B").** Genuine Chromium embedded as a framework. Instead of a full `Browser`/`BrowserView`
UI, each tab is a bare `WebContents` inside an `NSView`. Each profile gets a hidden **stub host `Browser`**
(`melon_stub_browser_window.*`) so that `chrome.tabs`, `chrome.windows`, and every `chrome://` page resolve
a real tab strip. The overlay lives in `engine/overlay/melon/embedder/` (`melon_engine.mm` is the core),
plus a small patch set in `engine/patches/` on top of `ungoogled-chromium-macos`. The engine registers
`melon://` as a standard/secure/CORS scheme and serves it from an in-process `MelonURLLoaderFactory`
that **relays to the Core over a unix socket** — there is no TCP port. The browser process runs on the
host CFRunLoop (non-blocking `ContentMainRunner::Run`), with the FeatureList-before-`finishLaunching`
ordering being load-bearing.

**3. Core.** A Node/TypeScript child process launched by the shell (`CoreProcess.swift`). It exposes
a length-prefixed framing server and RPC dispatcher on a unix socket (`core/src/sync/server.ts`) and
hosts the modules below. Capability checks key on the unforgeable `x-melon-origin` header, which the
engine fills from the Chromium `request_initiator` (`core/src/capabilities.ts`).

**4. Web tools.** Each tool is a single-pane React app, rendered as a native web-view tab from its own
origin (`melon://terminal`, `melon://editor`, …). Distinct origins give each tool an unforgeable identity
for capability gating, and tool URLs never render as ordinary tabs. They talk to the Core through a
typed RPC client (`packages/client`, contract in `packages/rpc-protocol`).

### 1.2 Request flow

- **A normal web page**: shell → engine `load(url, in: view)` → Chromium network stack.
- **A tool** (`melon://editor/…`): engine URLLoaderFactory → unix socket → Core serves the built web app
  (static) → the page opens its RPC connection back to the Core over the same transport (fetch-stream).
- **Internal pages** (`melon://start|history|bookmarks|settings` (`melon://passwords` aliases `chrome://password-manager`)): generated HTML from
  `MelonScheme.swift` in the shell.
- **`chrome://` pages** (settings, flags, extensions, password-manager, …): Chrome's own WebUI, registered
  in the engine, rebranded with injected JS/CSS (allowlisted via `safeChromeHosts`).

### 1.3 Design rules

- **Reuse Chromium for anything rendering inside a `WebContents`** (chrome:// pages, content components).
  Own only the window chrome and bubbles that would otherwise need a `Browser`. Rebrand via
  string/CSS overrides, not forks.
- **Shell stays native** (Swift/AppKit/SwiftUI) — no Electron.
- Profiles: Spaces share web data by `profileId` (engine partitions by it). Default profileId = the Space's id.

### 1.4 Repo map

| Path | What |
|---|---|
| `macos/Sources/Melon/` | Swift shell (`Browser/`, `UI/`, `RPC/`) |
| `engine/overlay/melon/embedder/` | Engine C++/ObjC++ (`melon_engine.mm`, content client/delegates, URL loader factory, stub browser window) |
| `engine/patches/`, `engine/build/` | Chromium patches and numbered build scripts (`35-build-framework.sh`) |
| `core/src/` | Core: `modules/`, `sync/server.ts`, `router.ts`, `capabilities.ts`, `secrets-store.ts` |
| `apps/browser-chrome/src/` | Web tools: `panes/`, `chrome/`, `components/` |
| `packages/` | `agent-adapters`, `client`, `layout`, `rpc-protocol`, `types`, `ui` |
| `tooling/build-app.sh` | swift build + embed framework + sign → `dist/Melon.app` |

---

## 2. Features

### 2.1 Browser engine & web platform
- Real Chromium 159 (ungoogled): full web platform, WebGL/WebGL2/WebGPU, WebRTC, service workers, IndexedDB, site isolation.
- **MV3 extensions**: Web Store install (CRX), unpacked load, enable/disable/remove, action popups (auto-sized), options pages, content scripts, side panels, keyboard commands, auto-update, install-permission dialog, per-Space extension scoping, import from Default profile.
- **DevTools**: docked (bottom by default) or undocked, Inspect Element at coordinates, popup inspection.
- JS dialogs (alert/confirm/prompt/beforeunload) as native sheets; file chooser (open/directory/save) via NSOpenPanel/NSSavePanel.
- Print / Print-to-PDF (⌘P), built-in Chromium PDF viewer extension present **(unverified inline behavior)**.
- Picture-in-Picture, Cast device picker, per-tab audio mute, HTTPS lock + certificate details.
- Right-click context menu with link/image/page/extension items; Inspect Element.
- Find in page (⌘F), per-site zoom, favicons, history back/forward with history list.
- `chrome://` pages: flags, extensions, password-manager, etc. Settings is trimmed and rebranded to Melon; a bare `chrome://settings` lands on Privacy and security (the People landing page is blank in this build).

### 2.2 Tabs, Spaces & layout (Arc-style)
- **Spaces**: a Space = a folder/repo (local or remote-SSH) with its own accent color, tabs, tools, and browser profile. Switch Spaces and switch to a tab in another Space from the omnibar.
- Vertical **sidebar** with tabs, pinned tabs (kept alive/hibernated), **folders**, drag-reorder.
- **Split view as a recursive 2-D grid tree** (columns, rows, nested like `A B / C B`), edge drag-to-split, resizable dividers, sidebar mini-map, directional split menus, persisted per window (`splits.json`). Limits: 4×4 / depth 3.
- Pane headers: tab drag between panes, hide-header, narrow-pane address-bar collapse, 12px window-drag strip.
- **⌃Tab MRU switcher** with thumbnail previews (hold ⌃, Tab to step, release to commit).
- Tab hibernation, session restore, reopen closed tab, private (incognito) tabs (⇧⌘P).
- **Little Arc**: a floating peek window for a single URL; dismiss with ⎋ or promote to a real tab.
- Browser-backed tabs: every web tab is a real per-profile host-Browser tab, so `chrome.tabs`/windows work.

### 2.3 Omnibox & navigation
- Command bar / omnibox with open-tab, history, bookmark, and file search, and `>` command palette.
- Search-engine choice (Google, Bing, DuckDuckGo, Brave, …).
- History, bookmarks (`melon://history`, `melon://bookmarks`), start page, downloads popover with a download manager.
- Control center / tool-menu popover: DevTools, extensions, per-site info, and live permission prompts.

### 2.4 Permissions & privacy
- Per-Space prompts for geolocation, camera, mic, notifications, clipboard, MIDI, sensors, idle, local fonts, file-system, window management, etc., persisted per profile; per-site controls in the address-bar popover. (Engine `PermissionRequestManager` + native prompt.)
- Per-profile cookie/data isolation; private tabs use an off-the-record profile.
- Verified in the running app: HTML5 fullscreen, HTTP-auth dialog, certificate-error interstitial ("Your connection is not private"), H.264/AAC/MP3/VP9/HEVC playback, the Blink APIs for WebUSB/HID/Serial/Bluetooth/WebAuthn/getDisplayMedia/MediaSession are present.
- Hovered-link bubble, camera/mic/screen in-use indicator, spellcheck (NSSpellChecker) with suggestions in the context menu.
- Native WebUSB/WebHID/Web Serial/Web Bluetooth device chooser sheet matching Chrome's chooser (USB and HID verified with real devices; Serial/Bluetooth share the code path, untested); Widevine L3 registered from the user's installed Chrome (nothing redistributed; L1/hardware tier unavailable); getDisplayMedia picker (tabs, windows, screens, share-this-tab, tab audio, Screen Recording check, Stop-sharing panel; compiled, runtime unverified).
- Also verified: docked DevTools, context menu, extension popup, PDF viewer, native print panel, settings landing, getDisplayMedia (screen share) end-to-end with Screen Recording granted; local blocklist page; web pages cannot fetch `melon://`.
- **Safe Browsing replacement:** an engine `NavigationThrottle` blocks main/sub-frame navigations to hosts in a local hosts-style list (parent domains match; per-session token "Visit anyway"); the Core refreshes the list every 12h from malware-filter's URLhaus and phishing host lists (popular domains removed; a few shared platforms are never blocked whole) (`MELON_BLOCKLIST_FILE`, off with `MELON_BLOCKLIST=0`). The list is downloaded, never queried per URL.
- **Autofill (addresses + cards):** Chrome's controllers/importer/personal-data manager are reused unchanged; the engine supplies an `AutofillBubbleHandler` on the stub window so the Save address / Update address / Save card prompts render as native cards (`PromptCard`). `autofill.profile_enabled` / `credit_card_enabled` default on (ungoogled defaults them off) unless the user chose. Manage in `chrome://settings/addresses|payments`. **Verified:** save-address card → Save → entry in `chrome://settings/addresses`. **Save card** (needs an HTTPS page) → Save → Visa ••1111 listed in `chrome://settings/payments` with CVC saved; **Update address** and Chrome's own suggestion popup (fill) also verified. Card/IBAN controllers find their handler through the host Browser's `UnownedUserDataHost`, which the stub window now registers; an IBAN save prompt exists but is untested. Two small Chromium patches (0007/0008) keep Chrome's `BrowserView`-assuming code from crashing.
- **PWAs:** File > Install Page as App… runs Chrome's `FetchManifestAndInstall` (crafted manifest, or fallback info for any page) with a native confirmation; File > Web Apps lists/opens/uninstalls them per Space. **Verified:** install card (Chrome's manifest name + icon) → listed under File > Web Apps. No Dock/Launchpad shim yet (Chrome's shim copy fails harmlessly).
- **Profile import** (File > Import From Browser…, Settings > Import): Chrome/Arc/Brave/Edge/Safari bookmarks + history, Chromium passwords (Safe Storage Keychain prompt is the user's), Safari needs Full Disk Access.
- **Accessibility:** see `docs/ACCESSIBILITY.md` (labels/roles, keyboard navigation, announcements, Reduce Motion/Transparency/Increase Contrast).
- **Passkeys:** see `docs/PASSKEYS.md` (they depend on Apple's entitlement for the signed app).

### 2.5 Passwords
- Verified: save banner → login DB → autofill → chrome://password-manager.
- Chrome's real password engine runs per WebContents (engine overlay: `MelonPasswordManagerClient`, a `ChromePasswordManagerClient` subclass pre-attached with Chrome's autofill client before the tab joins the host Browser; `kCredentialsEnableService` forced on per profile). Capture, autofill, the login DB (OSCrypt) and `chrome://password-manager` are Chrome's; the Save/Update prompt is Melon's native banner (Save / Not now / Never / Update) relayed engine -> shell. `melon://passwords` aliases `chrome://password-manager`. The legacy Keychain store is imported once into every Space's profile (kept as `.migrated`), then retired; the old content-script path is removed. iCloud Passwords does not work (Apple verifies the calling browser).

### 2.6 Appearance
- **Noise** (opaque Space-color frame with grain) or **Glass** (translucent `NSVisualEffectView` tinted by Space color) with a visual picker and per-mode intensity; Light/dark theming; transparent rounded window corners.

### 2.7 Screenshot & recording
- Window/page/full-page/region capture via CDP, annotation in the Screenshot web tool; native screen recording (tab/window/display) using ScreenCaptureKit + AVAssetWriter with a floating HUD.
- Dev hooks: `--melon-shot <path>`, `kill -USR1 <pid>` (writes to `MELON_SHOT_PATH`).

### 2.8 Workspace tools (web apps, one origin each)
| Tool | Highlights |
|---|---|
| **Editor** | Monaco, LSP (local + remote), breadcrumbs, status bar, wide language detection |
| **Terminal** | xterm (WebGL), file:line links, find, scrollback persistence, local or `ssh -tt` remote |
| **Files** | Explorer, ripgrep search, git badges, drag-upload/download |
| **Git** | Status, stage/commit/push/pull, diffs, branches, worktrees, PRs via `gh` |
| **Agents** | Claude (via `@anthropic-ai/claude-agent-sdk`) and Codex (`@openai/codex-sdk`); streaming chat, tool cards, permission prompts, model picker, tab = session; cwd preset per Space |
| **Notes** | CodeMirror 6, backlinks |
| **Tasks**, **Search**, **Activity**, **Docs**, **Logs** | Task list, ripgrep + fuzzy search, activity feed, rendered markdown, logs |
| **Screenshot / Video Studio** | Annotate, compose, export |
| **Browser / Preview** | Embedded web views |

### 2.9 Core services (RPC surface)
`spaces.*`, `fs.*`, `git.*`, `pty.*`, `agents.*`, `lsp.*`, `search.*`, `notes.*`, `tasks.*`, `mcp.*`
(MCP servers via `@modelcontextprotocol/sdk`), `secrets.*` (AES-256-GCM, Keychain master key),
`ssh.*` (`~/.ssh/config` hosts), `activity.*`. Capability-gated per origin.

### 2.10 Remote (SSH) Spaces
- Host list from `~/.ssh/config`, Local/Remote picker in the Space editor, remote terminal, remote fs/git/search/LSP through the same Core modules.
- SSH operations have timeouts with typed errors and idempotent-only retry; remote terminals and language servers auto-reconnect with backoff.

### 2.11 Platform integration
- Native menus and shortcuts, system fullscreen, native notifications, window frame restore, ⌘A/⌘Z reach the page via a web-aware edit menu.

---

## 3. Known limitations
- Serial/Bluetooth device pickers and media keys have not been exercised at runtime.
- iCloud Passwords does not work (Apple verifies the calling browser); in a profile with the "iCloud Passwords" extension, that extension turns off Chrome's built-in password saving (same as Chrome).
- Passkeys depend on Apple's entitlement for the signed app.
- Remote (SSH) Spaces: MCP stdio servers get the local cwd; `git.prCreate` is local-only.
- No Dock/Launchpad shim for installed PWAs.

## 4. Build & verify
```bash
(cd apps/browser-chrome && npm run build)   # web tools
(cd core && npm run build)                  # Core
engine/build/35-build-framework.sh --check  # engine compile-check (then full relink if C++ changed)
./tooling/build-app.sh                      # → dist/Melon.app
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon
```
Always test with the Chromium engine, never the WKWebView fallback. Engine rebuilds are long, so batch engine changes.
