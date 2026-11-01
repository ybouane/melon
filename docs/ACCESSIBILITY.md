# Accessibility (native shell)

Scope: `macos/Sources/Melon`. Web content is Chromium's own accessibility tree; this covers the native chrome.
Shared helpers live in `UI/Accessibility.swift` (`A11y`, `Motion`, `.a11yButton`, `.a11yKeyboard`).

## What is covered

- **Roles / labels / state.** Custom tappable rows (tab rows, pinned tiles, folder rows, bookmarks, split chips, space
  tiles + "New Space", address pill, appearance cards, tab-switcher cards, command-bar results) are exposed as one
  accessibility button with label, value (pinned/loading/muted/private/expanded), hint and `selected`. Icon-only
  buttons (back/forward/reload, downloads, split menus, controls, zoom, find bar, record/stop, extensions) have labels.
- **Hidden controls as actions.** Hover-only controls (tab close, mute, pin, duplicate, rename, space edit/rename,
  folder actions) are VoiceOver custom actions on the row (rotor "Actions").
- **Panes and dividers.** Each pane is a group named after its tab. Split dividers are `splitter` elements,
  focusable, resizable with arrow keys (Shift = larger step) or the "Move divider" custom actions.
- **Announcements** (`NSAccessibility.post .announcementRequested`): tab opened / closed / switched, download
  started / complete / failed, permission request (urgent), password save/update banner (urgent), Core status
  banner, tab-switcher highlight, command-bar highlighted suggestion ("n of m").
- **Keyboard.** Custom rows are focusable (macOS 14+) with a visible focus ring; Return/Space activate; Up/Down in
  the tab list select the previous/next tab and move focus with it. Esc dismisses popovers (system), the command bar,
  find bar, tab switcher, and the password banner. Tab / Shift-Tab traversal of the toolbar and sidebar requires
  System Settings > Keyboard > "Keyboard navigation" (Full Keyboard Access) — a macOS rule for SwiftUI controls.
- **Menus.** ⌘1...9 (Window > Go to Tab), ⌃⌘↑/↓ (Move Tab Up/Down) and ⌘⇧S (View > Take Screenshot) are now in the
  menu bar, so every shortcut is discoverable there.
- **System settings.**
  - Reduce Motion: all SwiftUI animations go through `Motion` (disabled), the Space-color cross-fade is instant.
  - Reduce Transparency: Glass appearance falls back to opaque Noise (`Prefs.effectiveAppearanceMode`); live
    toggle via `NSWorkspace.accessibilityDisplayOptionsDidChangeNotification`.
  - Increase Contrast: muted/faint chrome text and `Theme.textMuted/textFaint` are lifted; focus ring is thicker.
  - Password banner auto-dismiss extends from 30s to 180s when VoiceOver is on.

## Debug: print the AX tree

```
dist/Melon.app/Contents/MacOS/Melon --melon-dump-ax      # dumps at +6s and +12s to stderr
kill -USR2 <pid>                                         # dump on demand
```
Lines tagged `<-- MISSING LABEL` are unlabeled buttons/images. Output prefix: `[ax]`.

## Not done / known gaps

- Dynamic Type: macOS has no system text-size setting; chrome uses fixed point sizes. Not addressed.
- Hover-only close buttons are reachable by action, not by Tab.
- Drag-and-drop (tab reorder / split) has no keyboard equivalent besides Move Up/Down and the split menus.
- Arrow-key list navigation covers the regular tab list, not pinned tiles or bookmarks.
- Detached windows (ImportSheet, ConnectionsSettings, SpaceEditor, ScreenshotStudio, FilePicker) were only touched for
  motion; their label coverage is unaudited.
- Not yet verified at runtime with VoiceOver (build-verified only).

## Manual VoiceOver checklist (⌘F5 to toggle VO)

1. Launch; VO+Right through the window: sidebar toggle, space header, pinned tiles, bookmarks, tabs, New Tab, space bar.
2. Each tab row reads "title, selected, button" plus value (loading/muted); VO+⌘Space opens Actions: Close, Pin, Mute.
3. Open a tab (⌘T): hear "New tab opened". Switch (⌃Tab / click): hear "Switched to ...". ⌘W: "Closed tab ...".
4. ⌃Tab: hear each highlighted tab "n of m"; release commits.
5. Toolbar: Back/Forward/Reload, address pill ("Address bar, <url>"), Downloads, Split, Controls all named.
6. ⌘L: type; Up/Down speak suggestions; Return opens; Esc closes.
7. Trigger a download: "Download started", then "Download complete". Open tray: rows read name + status.
8. Visit a camera/location page: permission request announced, Allow/Block reachable.
9. Submit a login form: password banner announced; Esc dismisses; Save/Never/Not now reachable.
10. Split view: panes read "Pane: title"; focus a divider, arrow keys resize.
11. Settings: appearance cards read selected state; sliders read percent.
12. Space bar: each space reads name + status; "New Space" button works with VO+Space.
13. System Settings > Accessibility > Display: toggle Reduce Transparency (Glass turns opaque live), Increase
    Contrast (text gets lighter), Reduce Motion (no tab/space fades).
14. Full Keyboard Access on: Tab through toolbar and sidebar rows; focus ring visible; Space/Return activate.
