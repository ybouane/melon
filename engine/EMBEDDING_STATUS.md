# Melon engine embedding

How Chromium is embedded into Melon's native shell as `Melon.framework`, and what to know before changing it.
The source of truth is the code in `engine/overlay/melon/embedder/`; this page is the map.

## Approach

- `Melon.framework` is a `mac_framework_bundle("Melon")` (`engine/overlay/melon/embedder/BUILD.gn`) that links
  `//chrome:chrome_dll`, the same source set the real Chrome framework links: the full `//chrome/browser`, the
  complete `//extensions` MV3 stack and the macOS entry glue. Helpers (renderer, GPU, utility) live in
  `Melon.framework/Helpers`.
- The framework exposes one ObjC++ class, `MelonEngine` (`melon_engine.h` / `melon_engine.mm`). The Swift shell
  never links the framework: `EngineLoader.swift` `dlopen`s it, and `EngineBridge.swift` finds `MelonEngine` with
  `NSClassFromString` and casts it to `MelonEngineProtocol`. Every protocol member must match a selector declared in
  `melon_engine.h`.
- **Mode B:** the engine creates bare `WebContents` and hands their `NSView`s to the shell. There is no Chrome
  `BrowserView` or toolbar. To keep Chrome features that expect a `Browser` working (`chrome.tabs`,
  `chrome.windows`, every `chrome://` page), each profile has a hidden host `Browser` whose window is a stub
  (`melon_stub_browser_window.cc`).
- The Swift shell owns `NSApplication`'s run loop. The browser process is brought up through
  `ContentMainRunner` without blocking, and runs on the host CFRunLoop. Ordering matters: the `FeatureList` must
  exist before `finishLaunching`, and posting delayed tasks during init crashes; read the comments in
  `melon_engine.mm` and `main.swift` before changing startup.

## What lives where (`engine/overlay/melon/embedder/`)

| File | Role |
|---|---|
| `melon_engine.{h,mm}` | The `MelonEngine` class: boot, `WebContents` views, navigation, zoom, find, extensions, DevTools, printing, permissions, downloads, screenshots, context menu. |
| `melon_main_delegate.mm` | `ChromeMainDelegate` subclass: calls `content::ContentMain` directly (not `ChromeMain`, which assumes Chromium.app's layout) and does Melon's path/bundle setup. |
| `melon_content_browser_client.*`, `melon_content_client.*`, `melon_content_renderer_client.*` | Content clients; register `melon://` and install the URL loader factory. |
| `melon_url_loader_factory.*` | Serves `melon://` by relaying to the Core over the unix socket (`$MELON_SOCK`), passing the unforgeable `request_initiator` origin. |
| `melon_stub_browser_window.*` | The no-op `BrowserWindow` used by the per-profile host `Browser`. |
| `melon_autofill_ui.*` | Autofill bubble handler so Chrome's save/update address and card prompts render natively. |
| `melon_device_chooser.*` | WebUSB / WebHID / Web Serial / Web Bluetooth chooser. |
| `melon_blocklist.*` | Local hosts-style blocklist used as a Safe Browsing replacement. |
| `melon_webapps.*` | PWA install and management. |

## Non-obvious requirements

- **Bundle id and Mach-port rendezvous.** Child processes look up a Mach service named from the base bundle id of
  the outer app. The browser must use the same id (`SetBaseBundleIDOverride` in `melon_main_delegate.mm`), the host
  must be a real `.app` with the framework in `Contents/Frameworks/`, and every binary must be signed (ad hoc is
  enough locally), or children die with `bootstrap_look_up ... Permission denied`.
- **AtExitManager.** With a `ui_task`, `ContentMainRunnerImpl` does not create one; the engine creates a leaked
  `base::AtExitManager` before `RunContentProcess`.
- **Keychain.** The browser blocks in OSCrypt while reading its key if the Keychain prompt cannot be shown. A
  freshly re-signed app asks for Keychain access on first launch; `MELON_MOCK_KEYCHAIN=1` opts into a mock keychain
  for unattended test runs only.
- **Visibility.** A new `WebContents` starts hidden and paints nothing until it is marked visible.
- **AppController.** Chrome's `+[AppController sharedController]` does `CHECK_EQ(NSApp.delegate, sharedController)`,
  but the Swift shell replaces `NSApp.delegate`. The engine neutralizes the `AppController` key-equivalent hook and
  the `BrowserCrApplication terminate:` path instead of patching Chromium (`melon_engine.mm`, search for
  `AppController`).
- **Profile lifetime.** Each non-off-the-record profile is held by a `ScopedProfileKeepAlive` so Chromium does not
  destroy it when its last host-`Browser` window goes away.
- **Code assuming a `BrowserView` can crash.** Several Chrome call sites do; the fixes are the small patches in
  [patches/melon/README.md](patches/melon/README.md).
- **`evaluateJS` results are JSON-encoded** by the engine; scripts must return an object.

## Features implemented on top of Chromium

Context menu (native `NSMenu`), print and print-to-PDF, docked and undocked DevTools, Inspect Element, MV3
extensions (Web Store install, popups, options pages, side panels, commands, auto-update), find in page, zoom,
favicons and chrome state in the state dictionary, per-profile permission prompts, downloads, spellcheck, getDisplayMedia
picker, device choosers, password and autofill engines reused from Chrome, PWAs, the local blocklist, and CDP-based
screenshots. See [docs/FEATURES-AND-ARCHITECTURE.md](../docs/FEATURES-AND-ARCHITECTURE.md) for the user-facing list.

## Build and verify

```bash
engine/build/35-build-framework.sh --check         # compile only the embedder (fast); run this first
engine/build/35-build-framework.sh                 # full framework link + stage (long, ThinLTO)
./tooling/build-app.sh                              # embed into dist/Melon.app
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon
```

If you add an overlay source file, also add it to the `--check` list in `35-build-framework.sh`. Batch engine C++
changes: each relink is long. Bumping the Chromium base is covered in
[docs/guide/updating-chromium.md](../docs/guide/updating-chromium.md).
