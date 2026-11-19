# Architecture

```
┌──────────────────────────── Melon.app (one process tree) ────────────────────────────┐
│ 1. Swift shell (macos/)                                                              │
│    windows · sidebar · tab strip · command bar · Spaces · settings · native prompts  │
│        │ MelonEngineProtocol (EngineBridge.swift, ObjC selectors)                    │
│        ▼                                                                             │
│ 2. Engine: Melon.framework (engine/overlay/melon/embedder)                           │
│    Chromium browser process, Mode B: WebContents hosted in NSViews                   │
│    renderer / GPU / utility helpers in Melon.framework/Helpers                       │
│        │ melon:// requests → MelonURLLoaderFactory → unix socket ($MELON_SOCK)        │
│        ▼                                                                             │
│ 3. Core (core/, Node child process)                                                  │
│    sync server → capability check → Router → modules (fs, git, pty, agents, …)       │
│        ▲                                                                             │
│        │ fetch: POST /__melon/rpc · GET /__melon/events · POST /__melon/stream        │
│ 4. Web tools (apps/browser-chrome), one per melon://<tool>/ origin                   │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

## 1. Swift shell

`macos/Sources/Melon/`, a SwiftPM executable. AppKit at the core with SwiftUI views inside.

| File / folder | Role |
|---|---|
| `main.swift` | Picks `MELON_SOCK`, loads the engine (`EngineLoader.makeApplication()`), boots it (`EngineBridge.boot()`) before `NSApp.run()`, then installs `AppDelegate`. The order matters; read the comments before changing it. |
| `AppDelegate.swift` | Starts the Core, opens the first window, builds the menu bar, installs the `SIGUSR1` screenshot handler. |
| `CoreProcess.swift` | Finds `core/dist/index.js`, launches it with Node, waits for the ready line, restarts it with backoff if it crashes. |
| `MainWindowController.swift` | One browser window: layout, command bar candidates, dev launch flags. |
| `Browser/TabModel.swift` | `BrowserModel`: tabs, tool tabs, session restore, splits. `WebTabHosting` is the per-tab protocol. |
| `Browser/EngineBridge.swift` | `MelonEngineProtocol`, the contract with the engine. |
| `Browser/EngineWebTab.swift` / `WKWebTab.swift` | `WebTabHosting` implementations: engine-backed and the WKWebView fallback. |
| `Browser/MelonScheme.swift` | Generated HTML for `melon://start`, `history`, `bookmarks`, `settings`. |
| `Browser/PaneLayout.swift`, `TabHostView.swift` | The split-view pane tree and its layout. |
| `UI/` | SwiftUI and AppKit views: sidebar, top bar, command bar, settings (`SettingsWindow.swift` holds `Prefs`), Space editor, theme (`Theme.swift`, `ChromeLook.swift`). |
| `RPC/` | Swift client for the Core over the same unix socket (`CoreSocketClient.swift`, `MelonClient.swift`) and Codable mirrors of a few Core types (`Protocol.swift`). |
| `Cloud/` | Optional Melon Cloud account and sync client. |

The shell runs without the engine: if `Melon.framework` is missing, tabs render with WKWebView. That path exists for
UI development; product behavior must be checked with the engine.

## 2. Engine

`Melon.framework` is built from `engine/overlay/melon/embedder/` inside a patched ungoogled-chromium tree
(see [updating-chromium.md](updating-chromium.md)).

**Mode B.** Melon draws all window chrome itself. Chromium's Views UI (`BrowserView`, toolbar, omnibox) is not used.
The engine creates `WebContents` and hands their NSViews to the shell. To make Chrome features that expect a
`Browser` work (the `chrome.tabs` extension APIs, `chrome://` WebUI pages), regular web tabs live in a hidden
per-profile host `Browser` whose window is a no-op stub (`melon_stub_browser_window.cc`). Code that expects a real
`BrowserView` can still crash; that is what `engine/patches/melon/0006`-`0008` handle.

**The bridge.** The shell does not link the framework. `EngineLoader.swift` `dlopen`s it, `EngineBridge.swift`
looks up the ObjC class `MelonEngine` with `NSClassFromString`, registers the Swift protocol on it at runtime and
casts it to `MelonEngineProtocol`. Every protocol member must match an ObjC selector declared in
`melon_engine.h` and implemented in `melon_engine.mm`. Newer members are `@objc optional` so an older framework
still loads; callers check them (`engine.printToPDF != nil`).

**Profiles.** `makeWebContentsView(profileId:)` creates a `WebContents` in the Chromium profile for that id. Each
Space has a `profileId` (by default the Space's own id), so cookies, storage and extensions are separate per Space
unless two Spaces share a profile. Private windows use an off-the-record profile.

**The `melon://` scheme.** The engine registers `melon` as a standard, secure, CORS-enabled scheme and installs
`MelonURLLoaderFactory` for it (`melon_content_browser_client.cc`): for every `melon://` navigation, and for
subresource requests only when the initiator is a `melon://` page or the browser itself. A normal web page's
`fetch("melon://…")` gets no factory and fails. The factory relays each request to the Core over the unix socket at `$MELON_SOCK` with a
small length-prefixed framing, and streams the response back. It also passes the requesting page's origin
(`request_initiator`), which the renderer cannot forge.

## 3. Core

`core/`, Node + TypeScript, ES modules. Entry: `core/src/index.ts`.

- **Boot**: `loadConfig()` (`config.ts`), `SpaceStore` (`store/spaceStore.ts`), `createContext()` (`ctx.ts`),
  `buildModules()` + `Router` (`router.ts`), then `startSyncServer()` (`sync/server.ts`). When ready it prints one JSON
  line, `{"melon-service":"ready","protocol":1,…}`. The shell checks that `protocol` equals
  `CoreProcess.protocolVersion`; bump both (and `core/src/version.ts`) together if the wire protocol changes.
- **Modules** (`core/src/modules/*.ts`): `spaces`/`profiles`, `fs`, `git`, `lsp`, `pty`, `agents`, `search`, `notes`,
  `tasks`, `mcp`, `ssh`, `secrets`, `activity`, `remote`. Each is a `ModuleFactory` returning
  `{ name, handlers, init?, dispose?, onStreamData?, onStreamClose? }` (`modules/module.ts`). Modules don't call each
  other; shared state goes through `CoreContext` and the event bus.
- **RPC contract**: `packages/rpc-protocol/src/methods.ts` declares every method as `"module.method": { params; result }`.
  `events.ts` declares Core-to-view events. Both the Core and the clients are typed from these.
- **Transports** (`sync/server.ts`), all feeding one handler:
  - Unix socket framing, used by the engine relay and the Swift shell. When `MELON_SOCK` is set the Core listens
    only there (no TCP port). The socket is chmod 0600.
  - Loopback HTTP + WebSocket on `MELON_PORT` (default 8787), only when no socket is set (dev and tests).
  - Endpoints: `POST /__melon/rpc` (call), `GET /__melon/events` (newline-delimited JSON downlink of events and
    stream data), `POST /__melon/stream` (stream input such as keystrokes), plus static files for the web tools.
- **Capability gating** (`core/src/capabilities.ts`, applied through `core/src/remote/authz.ts`): the tool is the host
  of the `x-melon-origin` header (`melon://terminal` means `terminal`). Each known tool may call `COMMON` methods plus
  its own `TOOL_CAPS` list. No tool identity (the Swift shell, `melon://app`) means trusted. An unknown tool fails
  open, so always add an entry for a new tool. Details and threat model: [docs/SECURITY-REVIEW.md](../SECURITY-REVIEW.md).
- **Remote Spaces**: `remote/supervisor.ts` can forward calls for Spaces bound to another machine. Which methods are
  forwarded is decided by the `LOCAL_ONLY` and `REMOTE_KEYED` regexes there. See [docs/MELON-REMOTE.md](../MELON-REMOTE.md).

## 4. Web tools

`apps/browser-chrome/`, one React app. Opened at `melon://<tool>/?spaceId=…`, it renders only that tool's pane
(`SinglePane.tsx`) and talks to the Core through `@melon/client` using `fetch`, same origin. Full details in
[web-tools.md](web-tools.md).

## Spaces and profiles

- A **Space** (`packages/types/src/space.ts`) has a name, icon, accent color(s), an optional background, an optional
  folder binding (local path, SSH host or remote environment), a `profileId`, pinned URLs and note folders.
- The Core owns Space data: `spaces.list/get/create/update/delete/reorder` RPCs, stored under `<MELON_HOME>/spaces/<id>/`.
- The shell mirrors the Space type in `macos/Sources/Melon/RPC/Protocol.swift` and reads it through the RPC client
  (`UI/AppModel.swift`). Add new Space fields to both.
- **Profiles** are named web-data partitions (`<MELON_HOME>/profiles/`). The engine partitions Chromium profiles by
  `profileId`.

## Where state lives

Defaults shown; the variables in [building.md](building.md#environment-variables-runtime) redirect each root.

| Owner | Location | Contents |
|---|---|---|
| Shell | `~/Library/Application Support/Melon/` (`MELON_APP_SUPPORT`) | `session.json`, `splits.json`, `folders.json`, `bookmarks.json`, `history.json`, `archive.json`, `zoom.json`, `extensions.json`, `Favicons/`, `space-icons/`, `blocklist/hosts.txt`, `passwords*.{dat,json}`, `cloud/`, `sync/state.json` |
| Shell | `UserDefaults` domain `surf.melon.browser` | `Prefs`: search engine, homepage, auto-archive, appearance options |
| Core | `~/Library/Application Support/Melon/` (`MELON_HOME`) | `spaces/<id>/` (Space record, layout, `tasks.json`, `mcp.json`, agent runs), `profiles/`, `terminals/`, `checkpoints/`, `environment/`, `secrets.json` (encrypted), `state.db` (SQLite) |
| Engine | `~/Library/Application Support/Melon/` (`MELON_USER_DATA_DIR`) | Chromium user data dir: profiles, cookies, extensions, login DB |
| Keychain | | Core secret-store master key, cloud session, Chromium's "Melon Safe Storage" key |

All three default to the same folder. Repos and note folders are referenced by path and are only changed when a tool
writes to them.
