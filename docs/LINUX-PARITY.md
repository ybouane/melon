# Linux parity (macOS and Windows -> Linux)

Linux runs the same shell as Windows: one Views + Aura window (`engine/overlay/melon/desktop_shell/`) with the React shell
UI (`apps/shell-ui`) inside it. Every surface of `docs/WINDOWS-PARITY.md` that is drawn by the UI or by `shell_view.cc`
behaves the same on Linux; this file lists only what is Linux-specific and how each was checked. Statuses are honest:
`Done` = seen working in the VM (GNOME 46, Wayland, Ubuntu 24.04 arm64), `Partial` = works with a stated gap, `Missing`,
`Untested` = implemented but no suitable desktop to check it on.

Pictures live in `/tmp/lshots` while a session runs (not committed); `tooling/linux/scenarios/` regenerates them.

## Platform layer (`platform/linux/`)

| Area | Status | Notes |
|---|---|---|
| Glass, wallpaper blur (GNOME, Wayland, anything without compositor blur) | Done | The UI blurs the desktop wallpaper itself (gsettings `picture-uri[-dark]`, Plasma applet config, `MELON_WALLPAPER`). Re-read every 5 s (file + mtime), so changing the wallpaper updates the window. |
| Glass legibility | Done | Where the desktop is not blurred (no compositor blur and no wallpaper to blur, or blur off) the tint floor rises from 82% to 98-92% of the Space colour, scaled by the Space's see-through setting (`glassTint` in `spaceBackground.ts`), so sidebar and chrome text stay readable on any wallpaper; the first-run guide card and dialog backdrop use the same floor (`.no-blur`). Checked on the VM against a light and a dark wallpaper (`/tmp/lshots/guide1.png`, `guide2.png`). |
| Flat when maximized, fullscreen or tiled | Done | The shell reports `maximized`, `fullscreen` and `tiled` (the frame's tiled state from the compositor); any of them turns glass off (opaque Space colour, the Noise look) and un-maximizing brings it back. Shared with Windows (`/tmp/lshots/max1.png`, `restored.png`). |
| Window corners and shadow | Done | The frame draws a 12 px rounded window with its shadow and drops both when maximized or tiled; checked on real-desktop captures (`/tmp/lshots/g-tl.png`, `g-br.png`, `z1.png`, `z2.png`), the guide window included. |
| Window buttons | Done | GNOME-style round buttons (`WindowButtons.tsx`), placed by the desktop's button layout (GNOME `button-layout`, GTK `gtk-decoration-layout`, KDE `kwinrc`; left or right, minimize/maximize/close only as the layout lists them). Windows keeps its own caption buttons. |
| DevTools dock | Done | Bottom, left, right or its own window from the dock menu in the DevTools toolbar; remembered (`currentDockState`); the page view is laid out at the bounds the front-end reserves, so docked layouts follow window resize and maximize (`/tmp/lshots/dk-bottom.png`, `dt5.png`, `dk-left.png`, `dk-undock.png`). Shared with Windows. |
| Glass position | Partial | Wayland gives a window no screen position, so the wallpaper is aligned as if the window sat at the monitor's origin; on X11 it follows the window. |
| Glass, KDE KWin blur | Untested (no Plasma VM; not attempted this round) | `_KDE_NET_WM_BLUR_BEHIND_REGION` on X11 Plasma; no Plasma VM. Wayland KDE (`org_kde_kwin_blur`, `ext-background-effect-v1`) is not requested yet (Ozone does not use either protocol), so it uses the wallpaper path. Blur of other windows behind Melon cannot be done without compositor help (reading them needs a screen-capture consent), so there is no compositor-independent real blur. |
| Window icon | Done | `shell_ui/appicon.png` as the window icon (X11 `_NET_WM_ICON`); Wayland shells use the desktop file's icon. |
| App id / taskbar grouping | Done | Wayland app id and X11 `WM_CLASS` = `melon`, matching `packaging/linux/melon.desktop` (`StartupWMClass=melon`). |
| Taskbar badge | Missing | Linux has no common overlay badge (Unity launcher API only). `SetTaskbarBadge` is a no-op. |
| Notification-area (tray) icon | Missing | StatusNotifierItem not implemented. |
| Secrets master key | Partial | `secret-tool` (Secret Service: GNOME Keyring, KWallet, KeePassXC) when installed and the default data folder is used; otherwise a 0600 file. A key already in the file always wins. |
| Core data isolation | Done | `--melon-home` (shared with Windows); `run.sh` gives each run `<profile>/melon`. |
| Sandbox | Done | On by default. Ubuntu 23.10+ needs the AppArmor profile (`tooling/linux/apparmor.sh` for dev, the package's postinst for installs). `--no-sandbox` only with `MELON_LINUX_NO_SANDBOX=1`. |
| Screen recording, tab and window | Done | `capture_recorder_linux.cc`: a hidden app page records with `MediaRecorder` (H.264 MP4, like the other platforms). The tab is read from its view, the window from the compositor's output (`RequestCopyOfOutput`), frames drawn into the recording; the file goes to `~/Videos` and opens in the Video Studio with the preset picker (`scenarios/record.sh tab\|window`; `/tmp/lshots/rec-tab-done.png`, `rec-window-done.png`). |
| Screen recording, whole display | Missing | Goes through Chromium's screen capture (PipeWire and the ScreenCast portal on Wayland). It fails with `NotReadableError`. Findings (2026-12-08): the log line "Failed to register with org.freedesktop.host.portal.Registry" is harmless (portal 1.18 has no Registry; Chromium says failing to register is not an error), so a `.desktop` file does not matter; the portal itself works (a direct `ScreenCast` CreateSession/SelectSources/Start from the VM shows GNOME's "Share Screen" dialog); the launch fails inside the browser before any portal call (`VideoCaptureController` "Launching device has failed" within a millisecond, no capturer log). Not solved: needs a `LOG` in `DesktopCaptureDevice::Create`/`CreateScreenCapturer` of a build with logging to see which step returns null. |
| Camera bubble recording | Untested | `CameraBubble` is shared; no camera in the VM. |
| Screenshot, Window mode | Done | The window as the compositor draws it (alpha kept), then the Screenshot Studio with its background presets (`/tmp/lshots/sc-window.png`, same editor as the other modes; Full Page: `sc-done.png`). |
| Firefox import | Partial | Profile discovery covers `~/.mozilla` and the snap path; import stays on "Working" for snap Firefox. |
| Packaging | Partial | `tooling/linux/package.sh` builds a `.deb` (installs to `/opt/melon`, desktop entry, icon, AppArmor profile + postinst) and a tarball. Not yet installed on a clean VM. |
| x64 | Missing | Only arm64 args and sysroot are wired (`MELON_LINUX_ARCH=x64` needs the matching sysroot). |
| Crash notice | Missing | `crash_watch_linux.cc` is empty. |

## Surfaces

Everything else (start page, sidebar, command bar, Settings, Space editor, first-run guide, downloads, find, tab switcher,
Little Melon, permission prompts, alerts, password/autofill banners, extension popup, DevTools dock, split view, private
window) is the shared Windows code; see WINDOWS-PARITY.md for each row's state. Linux-only checks and findings:

| Surface | Status | Notes |
|---|---|---|
| Settings (Ctrl+,) | Done | Opens. The earlier "does not open" was the test driver sending the wrong virtual key for punctuation (`drive.mjs key` now sends the OEM codes). |
| Native menus (Views `MenuRunner`) | Done | The shot watcher now paints the window's popups (menus, extension popup) onto the picture. |
| Window controls / drag / resize | Done | Drawn by the UI; the compositor handles resize and snap. |
| Fonts | Done | The shell uses `system-ui` (Ubuntu on GNOME, Noto Sans elsewhere), like Segoe UI on Windows and SF on macOS; Inter and Instrument Serif are bundled for the guide and start page. |
| HiDPI | Done | Fractional 1.49 scale (GNOME with `scale-monitor-framebuffer`; 2x is not offered for 1600x900): `devicePixelRatio` 1.49, text and icons sharp, dialogs fit (`/tmp/aud/hd2-set.png`). The Space editor and Settings were checked; the window shrinks to the smaller logical screen. |
| Dark / light | Done | Follows the Space's appearance, not the desktop. |
| Closing the last window | Done | It used to crash (SEGV in the host Browser window's teardown, Contextual Tasks) and then hang (the Core wait); Contextual Tasks is now disabled at startup and `StopCore` ends the Core, so the program exits in about a second. A `--remote-debugging-port` run (the test harness) keeps the program open by design (Chromium's REMOTE_DEBUGGING keep-alive). |
| File chooser, alerts, downloads, permission prompt | Done | Real input via `desk.sh`: the page's file input opens GNOME's chooser; `alert`/`confirm`/`prompt` show the shell's dialogs; a download appears in the address bar and in `~/Downloads`; the geolocation prompt shows in the tool-menu popover. |
| Files tool upload of a large file | Done | A 40 MB file chosen in GNOME's chooser arrives byte-identical (SHA-256 match). |
| Keyboard (Ctrl mapping) | Done | Real keys through Mutter: Ctrl+T (command bar), Ctrl+Tab (MRU switcher), Ctrl+W, Ctrl+Shift+N (private window opens on the command bar), F11 fullscreen (flat look, no corners). |
| Tool tabs | Done | Terminal, Editor, Git, Agent, Files open and render; the Agent key note no longer says "Keychain". |

## How to check

`tooling/linux/start.sh`, then `node tooling/linux/drive.mjs …` and `tooling/linux/shot.sh <name>`;
`tooling/linux/scenarios/*.sh` are repeatable runs (see their headers).
