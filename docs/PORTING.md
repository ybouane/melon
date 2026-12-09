# Porting Melon to Windows and Linux

Status: **Phase 0** (audit and extraction); the Windows cross-build pipeline and toolchain are in place.
`base_unittests`, the Views example browser and the first proof of concept
(`engine/overlay/melon/desktop_shell/poc`) cross-build for Windows x64 and ARM64. On Windows 11 ARM64 (a virtual machine), ARM64 `base_unittests` passes 8,964 of 8,971 and both windowed
programs run.

## Target architecture

- **One shared shell for Windows and Linux** built on Chromium Views + Aura, with Chromium's compositor (Viz/Skia).
  Chromium owns the window and the composition hierarchy; pages are native `WebContents`.
- **UI in React + TypeScript**, hosted in trusted internal WebUI, reused on macOS over time. No Electron, Qt, WinUI or
  Avalonia.
- **The same engine and the same Core.** Platform code stays behind narrow interfaces.
- **macOS keeps its Swift/AppKit shell** and adopts shared pieces only where nothing is lost.

Proposed layout (new folders next to the existing ones, no reorganisation):

| Path | What |
|---|---|
| `core/` | shared business logic (exists) |
| `packages/`, `apps/browser-chrome/` | React UI, themes, design system (exist; the shell UI grows here) |
| `packages/bridge/` | typed commands, events, state and capabilities between React, the shell and the Core |
| `engine/overlay/melon/desktop_shell/` | shared Windows/Linux Views shell, with `platform/{windows,linux}/` |
| `packaging/` | per-platform installers |

## Hypotheses the proof of concept must settle

These are assumptions, not facts. Wholesale UI migration waits until each is answered.

1. **Overlay above pages without extra OS windows:** an overlay `ui::Layer` with a transparent WebUI surface composes
   above sibling `WebContents`, takes input where drawn and passes it through elsewhere.
2. **Blur across surfaces:** a compositor backdrop filter on that layer samples the page surfaces below it. CSS
   `backdrop-filter` inside one document cannot do this.
3. **Rounded clipping** of page surfaces with layer rounded corners, without a readback.
4. **Behind-window materials:** Windows DWM Mica/Acrylic with a translucent Views window; on Linux which compositors
   offer a blur protocol that Ozone can drive (support differs between KDE, GNOME and X11, and some offer none). The
   fallback is a tinted opaque material.
5. **Window model:** whether to extend the embedder's own hosting or build on Chrome's `Browser`/`BrowserView`
   machinery, which already handles tab dragging, focus and accessibility on both platforms but brings Chrome's UI.
6. **UI surface budget:** how many persistent WebUI surfaces (sidebar, overlay, panel) are needed, and their memory.

The proof of concept (`melon_shell_poc`, Ctrl+K toggles the command bar) exercises 1 to 4: a frameless translucent
window, a web sidebar, two pages in a resizable split, and a command bar over both with a compositor blur behind it and
rounded surfaces. Its pages are inline HTML; React arrives with the WebUI hosting.

### First results (Windows 11 24H2 ARM64, virtual GPU)

Driven by `tooling/win/scenarios/poc.ps1` (synthetic mouse and keyboard, window state, screenshots).

| Hypothesis | Result |
|---|---|
| 1 overlay above pages | works: the command bar composites over both pages, takes typing, opens with Ctrl+K and closes with Esc |
| 2 blur across surfaces | works: one backdrop blur samples both page surfaces |
| 3 rounded clipping | works on page, sidebar and overlay surfaces; the window has the system's rounded corners and shadow |
| 4 materials | not settled: DWM accepts Mica, Mica Alt and Acrylic and the tint differs, but see-through blur is not visible on the VM |
| 5, 6 | not examined |

Also working: focus moving between sidebar, pages and command bar; the split divider; title bar drag; double-click and
button maximize and restore; minimize; close; resizing from the left, right, bottom and a corner. Still untried: how
smooth animation and live resizing look (screenshots cannot show it), display scaling above 100%, touch, IME, drag and
drop, x64, Linux.

Constraints learned:

- Pages must be created after the window exists, and the window contents must come from the `WidgetDelegate`.
- The window must not be `kTranslucent` on Windows: Views then gives it no sizing frame and no maximize, and pages
  stayed white unless occlusion detection was off. A normal window already composites transparency over the backdrop.
- Do not extend the DWM frame over the client area: DWM draws its own caption buttons under the shell's.
- No web view may reach a window edge: its child HWND takes the mouse there and the edge stops resizing.
- The custom maximize button does not offer Windows 11 snap layouts (it would need to hit-test as `HTMAXBUTTON`).

## The Windows shell so far

`melon_shell` (`engine/overlay/melon/desktop_shell/shell/`) hosts the React shell UI (`apps/shell-ui`) in
`chrome://melon-shell` and places web pages from the typed bridge (`packages/bridge`). Tab, split and ordering logic is
`packages/shell-model`.

**Window model:** Melon owns the window. The shell runs inside Chrome (`chrome/melon_desktop_delegate.cc`, hooked in
by `tooling/win/patches/0002-melon-shell-in-chrome.patch`; `--melon-stock-ui` gives Chrome's own window), and pages are
real tabs of a hidden Chrome `Browser` per profile, so popups keep their opener.

**One UI surface:** the UI fills the window under the pages; while an overlay is up it is raised above them, with a
compositor blur behind the overlay. Tab state therefore lives in one place.

Verified on Windows 11 ARM64: opening and loading sites from the command bar (also over a page), switching tabs, split
and divider drag, titles, restored tabs, window drag, resize, maximize, minimize and close.

The sidebar follows the macOS layout: controls, address, Favorites, Space, New Tab, tabs with favicons, split rows and
Space switcher; the sidebar toggle sits in the title strip. The macOS app draws SF Symbols, which are licensed for Apple
platforms only, so `apps/shell-ui/src/icons.tsx` holds our own drawings under the same names. The app icon is made from
the macOS artwork (`tooling/win/make-ico.py`).

**Glass works** (acrylic, verified over a striped window). It needs two things: Chromium's `RemoveRedirectionBitmap`
feature, and telling DWM when the window is active, because Views answers `WM_NCACTIVATE` itself for a frameless window
and DWM then paints the backdrop's flat fallback.

**The Core and the tools work.** The shell starts the Core beside the program (`core/`, `webapp/`) in a job object
that ends it with the shell, hands it a DPAPI-sealed secret key and a randomly named pipe, and serves `melon://`
through the same relay as macOS. Spaces come from the Core; the UI may only call the `spaces.*` methods. Terminal,
Files, Editor, Agent, Git (empty-folder state), Search, Notes and Tasks open from the command bar, each tab given its
Space as page context. Web pages get no `melon://` loader and cannot navigate there. `--melon-home` and
`--melon-core-dir` isolate a test run.

Verified on the VM: a first-run Space, a Space with a folder, PowerShell in that folder, Files listing it, closing the
window leaving no Chrome or Node process. Not verified: Git on a repository (the VM has no git), an agent turn (no
provider installed), Search, Notes, Tasks, a restored tool tab after the Core is slow to start.

The shared Core also runs on Ubuntu 24.04 ARM64 from its packaged runtime (RPC over the Unix socket, `node-pty`,
ripgrep). The Linux shell itself has not been built.

Each Space browses in the profile its record names (`melon-<id>`, as on macOS); New Space can ask for a separate
one.

Not there yet: extensions UI, downloads UI, permission, password and autofill prompts, pinned tabs
and folders, the Space editor, pane headers, find, context menus, drag and drop, internal `melon://` pages (history,
bookmarks, settings), settings, onboarding, import, sync and remote Spaces, installer and branding, an x64 build.

More constraints learned:

- The UI's web view must not take the mouse over the title strip (an event targeter), or the window cannot be dragged.
- Something must hold keyboard focus after a restore, or shortcuts do nothing.

## Build and test setup

**Windows** is cross-compiled for ARM64 and x64 on an Apple Silicon Mac, which Chromium supports; a Windows machine only runs and
tests it. Scripts and details: `tooling/win/README.md`. It needs, once, a toolchain zip (Visual
Studio 2026, Windows SDK 10.0.28000, Debugging Tools), which can be assembled on the Mac itself.

**Linux** (arm64) is cross-compiled on the Mac too, with the same pinned Chromium; see the Linux section below and
`tooling/linux/README.md`.

## Core audit

The Core already ran on Linux as the Melon Server. Running its tests on Windows 11 (x64) found and led to these fixes
(`core/src/platform.ts`, tested on every platform branch):

| Area | Problem on Windows | State |
|---|---|---|
| Data folder | macOS path everywhere | fixed: `%APPDATA%\Melon`, `$XDG_DATA_HOME/melon` |
| Terminal | default shell `/bin/zsh`, no terminal could start | fixed: PowerShell 7 or Windows PowerShell, `MELON_SHELL` override |
| Space paths | `/` assumed for containment and relative paths | fixed |
| Search | backslash paths in results | fixed |
| Git "which repo" | cut the path at `/` | fixed |
| Turn checkpoints | `core.autocrlf` rewrote restored files | fixed: bytes are stored and restored as they are |
| Folder download | no `zip` command | fixed: Windows `tar` |

Still open:

| Area | What is needed |
|---|---|
| Local transport | done: a named pipe (default access list, a random name per run) in the Core and the engine relay, run end to end |
| File permissions | `0600`/`0700` mean nothing on Windows; secret and identity files need ACLs |
| Secrets master key | done on Windows (DPAPI); Linux uses an owner-only file, Secret Service still to do |
| Agent CLIs | `claude.exe` / `codex.exe` are found on `PATH` and in the home folders; npm's `.cmd` shims are not supported yet, and detection has not run on Windows |
| SSH | uses `ssh` from `PATH`; askpass and `-tt` behaviour need checking with Windows OpenSSH |
| Services | systemd/launchd/Windows definitions exist; Windows self-update is not implemented |
| zstd | compressed Codex rollouts need Node 22.15+; the stated minimum is 22.13 |
| Tests | many use a `#!` fake `ssh`, `sleep`, `unzip`, `plutil`, `/bin/sh` or Unix sockets, so they cannot run on Windows. Make the fakes portable so Windows CI means something |

CI runs the Core on Linux and macOS for every push; the Windows runtime workflow runs only on demand. Add Windows to the
push matrix once the test fakes are portable.

## Swift shell audit

About 50k lines in `macos/Sources/Melon`, grouped by what has to happen to them.

### Shared logic (move to the Core or a shared package; no UI)

`Browser/TabModel` (model half), `Browser/PaneLayout`, `Browser/ArchiveStore`, `Browser/FavoritesOrder`,
`Browser/PinnedOrder`, `Browser/LinkCleaner`, `Browser/OpenSearch`, `Browser/ArcSpaceIcons`, `Browser/ChromeSessions`,
`Browser/ProfileImport*`, `Browser/FaviconStore`, `Browser/FaviconCache` (storage), `Browser/Shortcuts` (rules),
`UI/OmniRanking`, `UI/AppModel*` (state), `UI/ConnectionsModel`, `Cloud/*` (sync, vault, space location, account),
`RPC/Protocol` (the Core already defines it in `packages/rpc-protocol`).

Order: pure functions with tests first (ordering, pane tree, omnibox ranking, link cleaning), then the tab and Space
model, then sync. Started: `packages/shell-model` has the pane tree and link cleaning (tested; panes save in the same form as
`splits.json`). Sync is already specified and has a TypeScript reference for the vault (`core/src/secure/vault.ts`).

### Shared React UI

| Swift | Notes |
|---|---|
| `UI/SidebarView`, `UI/SplitTabs`, `Browser/SidebarSelection` | tabs, Spaces, folders, favorites, drag and drop |
| `UI/ContentTopBar`, `UI/BrowserControls`, `UI/CommandBar`, `UI/TabSwitcher` | needs the overlay surface (hypothesis 1) |
| `UI/SettingsDialog`, `*Settings`, `UI/SpaceEditor`, `UI/BackgroundPicker`, `UI/ImportSheet`, `UI/Onboarding` | plain forms, the safest first migration, usable on macOS too |
| `UI/VaultViews`, `UI/RemoteApprovals`, `UI/RemoteHostSetup`, `UI/SpaceLocationDialogs`, `UI/SpaceDeleteDialog`, `Diagnostics/FeedbackWindow` | dialogs |
| `UI/DownloadsPopover`, `UI/AgentsPanel`, `UI/ArchivePopover`, `UI/NowPlayingCard`, `UI/PermissionPrompt`, `UI/HoverTip`, `UI/FilePicker`, `UI/QuickAsk`, `UI/LittleArc` | overlays and floating panels |
| `Browser/PasswordSaveBanner`, `Browser/PromptCard`, `Browser/AutofillPrompts`, `UI/ExtensionsUI` | prompts that sit above pages |
| `UI/Theme`, `UI/ChromeLook`, `UI/Brand`, `UI/DialogStyle` | become design tokens (`packages/ui`) |

The web tools (terminal, editor, files, git, agents, notes) are already React and move unchanged.

### Browser integration (becomes the shared C++ shell)

`MainWindowController`, `Browser/TabHostView`, `Browser/ContentContainerView`, `Browser/EngineBridge`,
`Browser/EngineWebTab`, `Browser/MelonScheme`, `Browser/PageClose`, `Browser/MemoryRelief`,
`Browser/DownloadsManager`, `Browser/WebExtensions`, `UI/ExtensionPopupWindow`, `UI/SidePanelWindow`,
`UI/FindController`, `UI/ChooserPanel`, `CoreProcess`.

The engine overlay's main file (`melon_engine.mm`) is Objective-C++ around `NSView`; its portable logic has to be split
from the AppKit hosting before the shell can call it.

### Platform adapters (one per OS)

| Capability | macOS today | Windows | Linux |
|---|---|---|---|
| Window material | `NSVisualEffectView` | DWM Mica / Acrylic | compositor blur, tinted fallback |
| Secrets | Keychain (`Keychain`, `PasswordStore`, `VaultKeyStore`) | Credential Manager / DPAPI | Secret Service |
| Notifications, badges | `Notifier`, `UI/DockBadge` | toast, taskbar badge | desktop notifications |
| Screen capture and recording | ScreenCaptureKit (`Browser/Screen*`, `Camera*`, `UI/Recording*`, `UI/ScreenshotStudio`) | Chromium desktop capture | PipeWire portal |
| Updates | `Update/Updater` | installer with signature check | package manager or AppImage update |
| Form autofill from the OS | `Browser/WebAutoFill`, `AutoFillOverlay` | no equivalent planned | none |
| Translation | Apple translation (`PageTranslator`) | web translation only | web translation only |
| iCloud Passwords | `ICloudPasswordsGuard` | not applicable | not applicable |
| Menus, shortcuts, file dialogs | `AppDelegate`, `UI/MenuValidation`, `NSOpenPanel` | Views menus, system dialogs | Views menus, desktop portals |
| Privacy permissions pane | `UI/MacPrivacy` | OS settings links | portals |

## Feature parity checklist

Tracked per platform once Phase 3 starts: sidebar, Spaces, tabs, folders, favorites · navigation, profiles, downloads,
find, permissions, extensions · splits and tab management · command bar, overlays, hover cards, menus · terminal,
editor, files, git, agents, notes · remote servers, SSH, sync · settings, onboarding, import · passwords and autofill ·
updates.

## Windows status

What the Windows shell does today, all verified on a Windows 11 ARM64 machine with screenshots (`tooling/win/scenarios`):

- Window: Chromium Views window with Windows glass (Mica, Mica Alt, Acrylic or none; Settings), the Space gradient, saved
  position/size/maximized state, one shell UI (`apps/shell-ui`) over native pages.
- Pages: every Space is a Chrome profile (or shares the Default one); pages are real tabs of a hidden host `Browser`, so
  `chrome.tabs`, DevTools and `chrome://` pages work. Alerts, downloads (silent, with a panel), find in page, zoom,
  permission prompts, a save/update password prompt (Chrome's password manager with the shell's own card).
- Sidebar: Favorites tiles, pinned tabs that sleep when closed, rows with spinner/sound/mute, tab context menus (native
  Windows menus through `menu.show`), drag to reorder, favorite, pin, or move to a Space, Space editor, split rows.
- Splits: nested split grid, pane headers, drag a tab to a pane edge to split, move out of a split, dividers.
- Command bar with tabs, commands, Chrome pages and search; Ctrl+Tab most-recently-used switcher; first-run guide.
- Extensions: toolbar buttons per profile and popups in a bubble (`extension_actions.cc`).
- Tools: terminal, editor, files, git and agents are the Core's web apps at `melon://<tool>/`, launched by the shell
  (`core_process.cc`) with a DPAPI-sealed key.
- Packaging: `tooling/win/package.sh` makes a zip with `install.ps1` (per-user install and Start menu shortcut).

- Little Melon: Shift or Alt on a link opens it in a small window (`little_melon.cc`), with "Open as tab"; Quick Ask rows
  in the command bar (Claude, ChatGPT, Perplexity) open it too. Import from other browsers uses Chrome's importer.
  Notifications use Chrome's message center. The host browser knows its native window (`SetNativeWindow`, shared with macOS).

- Also done: docked DevTools (`devtools_dock.cc`), Chrome's Task Manager (Shift+Esc), `melon://history|bookmarks|passwords|downloads`
  mapped to Chrome's pages, sidebar tab folders, the archive (tabs idle for 12 h), a now-playing card, remote Spaces and
  Settings ▸ Connections (servers, pairing, tunnel/direct), self-update (`core/src/appupdate`, signed feed, helper started by
  Task Scheduler so it survives the browser), and Settings ▸ Account & Sync (`Account.tsx`: sign in by emailed code, vault
  key, devices) with the sync bridge (`Sync.ts`: snapshots of Spaces, folders and tabs, remote changes applied and acked).
  Verified against a local melon-cloud (sign-in, key creation, "Up to date"); applying another device's changes in the shell
  is covered by the reducer test and the Core's two-device test, not yet by a two-machine run..

- Look and feel (compared with fresh macOS captures, 2026-12-06): the toolbar (back, forward, reload, address, split, page
  controls) sits over the page as on macOS, the Space name leads the sidebar, rows are 38 px with the close button on the
  selected row, the footer holds the Spaces with "+" at the right, and the page is inset with rounded corners. The title strip
  drags the window except where the UI reports buttons (`window.noDrag`). Settings ▸ Appearance has the six backgrounds
  (Flat, Gradient, Aurora, Glass, Midnight, Paper) with previews, Grain, and the address bar above the page or in the sidebar.
  The Space editor, command bar and start page follow the macOS ones, and the page controls popover (zoom, view source,
  print, per-site permissions, security) is native-backed (`page.zoom`, `page.print`, `page.permission`).
  Still different: context menus are native Windows menus (macOS draws its own glass menus), there is no Cast/record/screenshot
  quick action yet, and Aurora/Glass use CSS approximations of the macOS drawings.

Not done yet: a signed installer (the zip is unsigned) and Space sharing / prefs / history / password sync. Official builds
(`MELON_OFFICIAL=1`, see the "Official build" notes in `tooling/win/README.md`) carry the cloud configuration and update feed.
The x64 chrome target builds (`out/win-x64`) and starts and shows the shell on the ARM VM under emulation (checked once; the
first launch of freshly copied files takes minutes). x64 needs its own `core.sh` run and `build.sh chrome` to pick up the current shell UI.

## Linux (arm64, 2026-12-08)

Cross-built on the Mac (`tooling/linux`: setup, prepare, build, stage, deploy, run, dev, start, shot, drive) and run
on an Ubuntu 24.04 aarch64 UTM VM (GNOME 46, Wayland). Chromium does not support this host/target pair, but it needs
nothing special: the hooks fetch the Debian bullseye arm64 sysroot, Chromium's clang already carries the
`aarch64-unknown-linux-gnu` runtimes, Rust builds its std from source, and the host tools build natively for macOS
(one patch, `tooling/linux/patches/0000`, lets the macOS SDK config load under `target_os=linux`). A full
`chrome` build is about 50,000 steps, roughly 1.5 hours on a 20-core Mac Studio (component build, no symbols).

What runs: the shell (`melon_desktop` linked into `chrome`, one `0001` patch for `chrome_main.cc`), the shell UI, web
pages, the Core (Node 22 + `node-pty`, packaged by `tooling/linux/core.sh`) with Terminal, Files, Editor, Git, Agent,
Notes, Tasks and Search tabs, first-run guide, command bar, window controls.

Linux-specific findings:

- **Keyring stalls every request.** Chrome asks Secret Service/KWallet for the cookie key and the network stack waits;
  with a locked keyring nothing loads. The delegate sets `--password-store=basic` unless one is given.
- **HTTPS-First dialog crashes Mode B** (`TabDialogManager` CHECK, a tab-scoped dialog needs a Browser). The delegate
  disables `HttpsFirstDialogUi` (interstitial instead), on every platform.
- **Sandbox:** on by default. Ubuntu 23.10+ blocks unprivileged user namespaces, so the program needs an AppArmor
  profile like Chrome's .deb: `tooling/linux/apparmor.sh` installs it for the dev copy on the VM (done), and the package
  (`packaging/linux/apparmor-melon` + postinst) installs it for `/opt/melon/chrome`. `--no-sandbox` is opt-in
  (`MELON_LINUX_NO_SANDBOX=1` for `run.sh`).
- **Reaching the VM:** the Mac had no IPv4 route to it, but an IPv6 link-local address with the bridge scope works
  (`user@fe80::…%bridge101`); `common.sh` passes it as an ssh `HostName` option so rsync's host:path parsing is happy.
- **Screenshots:** GNOME denies `org.gnome.Shell.Screenshot` and the portal prompts, so tests use the shell's own watcher
  (`MELON_SHOT_DIR`, `tooling/linux/shot.sh`): the window's composited output, without native menus or the desktop.
- **Driving the UI:** `--remote-debugging-port` + `tooling/linux/tunnel.sh` + `drive.mjs` (CDP click/key/type/eval).
  Careful with coordinates: a click on the minimize button hides the window and frames stop.

Packaging: `tooling/linux/package.sh` makes a `.deb` (`/opt/melon`, `melon.desktop`, icon, AppArmor profile, postinst) and a
tarball from the staged program. App id / `WM_CLASS` is `melon` (matches `StartupWMClass`). The window icon is
`shell_ui/appicon.png` (X11 reads it from the window; Wayland shells use the desktop file). The Core key lives in the
Secret Service through `secret-tool` when installed (default data folder only), else in a 0600 file. `--melon-home` isolates
the Core's data (`run.sh` passes `<profile>/melon`). The wallpaper is looked at again every 5 s while glass is on, so a
changed wallpaper shows without a restart. Status of every Linux row: `docs/LINUX-PARITY.md`.

Glass: KWin takes `_KDE_NET_WM_BLUR_BEHIND_REGION` (set on X11 under KDE). GNOME, and Wayland generally, have no
blur-behind for clients, so `WallpaperBackdropRequested()` is true there and the UI blurs the wallpaper itself (read from
gsettings `picture-uri[-dark]`, or Plasma's applet config; `MELON_WALLPAPER`/`MELON_BACKDROP` override). Wayland gives
a window no position, so the wallpaper is aligned as if the window sat at the monitor origin.

Not on Linux yet: screen/camera recording (Windows-only code), taskbar badge and notification-area icon, crash notice,
x64 builds, an Import step that finishes when Firefox is a snap (it stays on "Working"), HiDPI and KDE checks (no such
machine), cross-platform sync/remote smoke tests.
