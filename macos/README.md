# Commander — native macOS shell

Swift, AppKit-cored + SwiftUI islands (PLAN.md §2.1, §16). Owns the window, the **native
SwiftUI sidebar + right rail**, launches the Core, and hosts the web content area — with a
clean seam between the production Chromium (ungoogled-chromium) embedding and the dev-host WebView.

## What's here

```
Sources/Commander/
├── main.swift                 # NSApplication entry (AppKit-cored)
├── AppDelegate.swift          # lifecycle: launch Core, open window, menu
├── MainWindowController.swift  # NSSplitViewController: sidebar | web content | rail
├── CoreProcess.swift          # spawns & supervises the Node/TS Core
├── RPC/
│   ├── Protocol.swift          # Codable mirror of @commander/rpc-protocol (Spaces…)
│   └── CommanderClient.swift   # URLSessionWebSocket client → the Core bridge (§2.3)
├── UI/
│   ├── AppModel.swift          # ObservableObject; native chrome state from the Core
│   ├── SidebarView.swift       # NATIVE SwiftUI sidebar (§4, §5)
│   └── RightRailView.swift     # NATIVE SwiftUI widget rail (§4, §13)
└── Web/
    ├── WebContent.swift        # WebContentHosting protocol + factory
    ├── ContentWebView.swift    # dev-host WKWebView surface
    └── EngineContentView.swift # production Chromium (ungoogled-chromium) embedding seam (§2.1, §15)
```

## Build & run (dev)

```bash
# 1. Build the Core + web apps (once), then the Core will be auto-launched by the shell.
(cd .. && pnpm build)

# 2. Run the web apps dev server (so the content area has something to show) OR rely on the
#    bundled static build the shell finds at apps/browser-chrome/dist/index.html.
(cd .. && pnpm dev:host)        # optional; serves http://localhost:5173

# 3. Build & run the shell.
swift build
COMMANDER_WEB_URL=http://localhost:5173 swift run Commander
```

Environment:
- `COMMANDER_WEB_URL` — where the content area loads the web apps (default: bundled dist, then
  `http://localhost:5173`).
- `COMMANDER_CORE_ENTRY` — explicit path to `core/dist/index.js` (else auto-discovered).
- `COMMANDER_FORCE_ENGINE=1` — pretend the engine is present (for wiring the embedding path).

## Content surface: dev host vs. engine

`WebContentFactory.make()` returns the **EngineContentView** (embeds the ungoogled-chromium fork's Chromium
`WebContents` as an `NSView`, full Web-Store MV3) when the built engine framework is present
(`engine/build/out/Commander.framework`), otherwise the **DevWebContentView** (WKWebView). This
is the §18.2 de-risking spine: the Workspace is host-portable, so swapping the dev view for the
engine is a swap, not a rewrite. **No Electron** — the dev surface is just a preview WebView.

## Packaging (distribution)

A `swift build` executable is for fast iteration / CI compile-checks. The shipped app is a
Developer ID-signed, **notarized** `.app` with Info.plist (ATS localhost exception for dev,
none needed for the engine), entitlements Chromium requires, and Sparkle auto-update — produced
by `tooling/` against the built engine (§16). The ungoogled-chromium-macos pipeline is inherited for this.
