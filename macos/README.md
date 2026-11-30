# Melon: native macOS shell

Swift, AppKit at the core with SwiftUI views inside (SwiftPM package, `Sources/Melon`). The shell owns the window,
sidebar, tab strip, command bar, Spaces and settings. It launches the Core, loads `Melon.framework` (the Chromium
engine) at runtime and hosts web pages and tools as native views. No Electron.

## Layout

```
Sources/Melon/
├── main.swift, AppDelegate.swift   # entry, lifecycle, menu bar
├── MainWindowController.swift      # one browser window
├── CoreProcess.swift               # spawns and supervises the Node/TS Core
├── Browser/                        # tabs, panes, engine bridge, passwords, downloads, extensions, melon:// pages
├── UI/                             # sidebar, top bar, command bar, settings, theme
├── RPC/                            # client for the Core over its unix socket, Codable mirrors of Core types
├── Cloud/                          # optional account and sync client
├── Diagnostics/, Update/, Support/ # crash reports, self-update, helpers
Tests/MelonTests/                   # `swift test`
```

Details of each part: [docs/guide/architecture.md](../docs/guide/architecture.md).

## Build and run

The easy path is `./tooling/build-app.sh`, which builds the shell, embeds the engine if it has been built, and signs
`dist/Melon.app` (see [docs/guide/building.md](../docs/guide/building.md)). For quick iteration on the shell only:

```bash
(cd .. && pnpm install && pnpm build)   # Core + web tools, once
swift build                             # compile check
swift test
```

Useful environment variables: `MELON_FORCE_ENGINE=1` (use the Chromium engine; always test with it),
`MELON_CORE_ENTRY` (explicit path to `core/dist/index.js`). The full list is in
[docs/guide/building.md](../docs/guide/building.md).

## Content surface: engine vs. fallback

When `Melon.framework` is present the shell embeds Chromium's `WebContents` as `NSView`s (`EngineWebTab`). Without it
tabs fall back to WKWebView (`WKWebTab`), which exists only for UI development and is not the product.
