# Windows parity checklist (macOS → Windows)

Goal: the Windows port reproduces the macOS app **exactly**, visually and functionally. This file lists every
user-visible piece of the macOS app, where it lives in the Swift code, and its state on Windows. It drives the
remaining Windows work.

Snapshot: 2026-12-07, `main` at `fd4944bc`. The working tree also holds **uncommitted work in progress** on the
per-Space background and the Space editor (`apps/shell-ui/src/spaceBackground.ts`, `SpaceEditor.tsx`,
`space-editor.css`, `tokens.css`, `App.tsx`, `spaces.ts`, `styles.css`, `material_win.cc`). Rows that depend on it say
"uncommitted" and count as Partial until it is committed and checked on the VM.

## How to read this file

- **Status**: `Done` (matches macOS), `Partial` (exists but differs; the row says how), `Missing`, `N/A` (cannot or
  should not exist on Windows; the row says why).
- **Mac refs** are `path:line` in `macos/Sources/Melon/` unless another root is given. `E/` = `engine/overlay/melon/embedder/`.
- **Windows refs**: files without a folder are in `apps/shell-ui/src/`. `shell_view.cc`, `little_melon.cc`,
  `extension_actions.cc`, `permissions.cc`, `downloads.cc`, `settings_prefs.cc`, `core_process.cc`, `host_browser.h`,
  `import_browsers.cc`, `devtools_dock.cc` are in `engine/overlay/melon/desktop_shell/shell/`. Some sections use the
  prefixes `M/` (= `macos/Sources/Melon/`), `W/` (= `apps/shell-ui/src/`), `D/` (= `engine/overlay/melon/desktop_shell/shell/`),
  `T/` (= `apps/browser-chrome/src/`), as noted at the top of the section.
- **Windows architecture** (for implementers): one React shell UI (`apps/shell-ui`, served as `chrome://melon-shell`)
  fills the window under the pages; overlays raise it above the pages (`overlay.set`) with a compositor blur. Commands and
  events go through the typed bridge `packages/bridge/src/protocol.ts`; tab/split/order logic is `packages/shell-model`.
  Pages are real tabs of a hidden per-profile Chrome `Browser`. Context menus go through `menu.show` (native Views menu).
- **Testing**: macOS surfaces open with `--melon-*` launch flags (full list in §4.1) in an isolated copy:
  `MELON_HOME=/tmp/mh-x MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon <flags> --melon-shot <png>`.
  Windows has no such flags yet; `tooling/win/scenarios/*.ps1` drive it with synthetic input (`tooling/win/drive.ps1`).

Contents: 1 Window & chrome · 2 Main menu (burger menu) · 3 Context menus · 4 Dialogs, sheets, popovers, panels, cards,
banners, HUDs (+ launch flags) · 5 Settings · 6 Space editor · 7 Animations · 8 Features (8.0 keyboard shortcuts) ·
9 Totals · 10 Prioritised batches.

---

## 1. Window & chrome

Paths: Mac relative to `macos/Sources/Melon/`; Windows relative to `apps/shell-ui/src/` unless they start with `engine/`.
App.tsx line numbers refer to the current working copy.

### 1a. Frame, background, look

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-1 | Window frame | Titled + fullSizeContentView, transparent title bar, system rounded corners and shadow | MainWindowController.swift:55-68 | Done | Frameless Views window with system corners and shadow; shell_view.cc:99 (kTitleBar 48) |
| W-2 | Minimum window size | 740×500 | MainWindowController.swift:71 | Done | shell_view.cc GetMinimumSize 740x500 |
| W-3 | Window frame save/restore | Saved under "MelonMainWindowV4", fitted to the screens on restore | MainWindowController.swift:76-78,1124-1132,1200 | Done | Position, size and maximized state saved |
| W-4 | Traffic lights | At x=16, centred on a 25pt line (50pt title bar) | MainWindowController.swift:2443-2460; Theme.swift:54-61 | N/A | Windows caption buttons instead, 46×40, close hover #c42b1c (App.tsx:353-366, styles.css:118-128). Still to do: Windows 11 Snap Layouts flyout on maximize (needs `HTMAXBUTTON` hit-testing) |
| W-5 | Window drag band | 8pt strip above pane headers and the sidebar's top strip drag the window; double-click zooms; empty space under the tab list also drags | Theme.swift:51-54; SidebarView.swift:186,820-827 | Partial | 48px title strip drags except where buttons report themselves (App.tsx:57-79, shell_view.cc:187,1450-1455). Empty sidebar space doesn't drag |
| W-6 | Flat background | Frame = #121214 blended 66% with the accent (dark) or #F5F3EF blended 20% (light). A second colour gives a 240×150 mesh of three soft radial blobs | Theme.swift:72-84; ChromeLook.swift:159-242 | Done | Formulas ported with AppKit's Generic RGB mixing (NSColor.blended and calibratedHue: spaceBackground.ts blend/fromHSB). Measured against macOS: one colour 80,85,96 / 220,219,218 on both; two colours (9DD9C4 + A6CFE8) within 1–3 levels at the frame points (compare/frame-mesh-D/L.png) |
| W-7 | Glass background | macOS 26: system glass tinted by the Space colour, tint 0.82−0.66×see-through. Older macOS: blurred material + colour layer. Light/dark follows the tone | ChromeLook.swift:244-251,354-470 | Partial | Acrylic/Mica/Mica Alt (engine/overlay/melon/desktop_shell/platform/windows/material_win.cc:60-75) + CSS colour layer (spaceBackground.ts:91-93,174-177), uncommitted. See-through blur not yet seen on the VM |
| W-8 | Glass in an inactive window | Keeps its tint while another app is in front | ChromeLook.swift:497-538 | Partial | Windows shows its own flat inactive fallback |
| W-9 | Tone and text contrast | Dark or Light per Space; text goes dark when the frame is bright (luma > 0.6). Three text strengths: 95/74/52% white on dark, 92/62/45% black on light | Theme.swift:88-119 | Partial | Contrast rule ported (spaceBackground.ts:102-106), uncommitted. Only two text strengths (styles.css:1-8,896-901) |
| W-10 | Grain | Soft Gaussian film grain, 768px tile shown at 384pt, overlay blend. Strength = noise×0.5×(1 light / 0.75 dark); Flat only | Theme.swift:138-165; ChromeLook.swift:102-105,395-400 | Done | Same Gaussian grey tile (grainImage in spaceBackground.ts, one speck per device pixel) in overlay at grainOpacity; measured on screen at grain 0.5: dark 80,85,96 sd 4.8, light 220,219,218 sd 2.7 on both platforms |
| W-11 | Background stored per Space | Space string like `"glass light noise=0.50 see=0.62"`, fallback to the Settings default | ChromeLook.swift:111-134; Accessibility.swift:140-142 | Partial | Read from the Space with Settings fallback (App.tsx, uncommitted); set by the WIP Space editor (§6) |
| W-12 | Accessibility display options | Reduce Transparency turns Glass into Flat; Increase Contrast strengthens faint text | Accessibility.swift:143-149; Theme.swift:33-40 | Done | Reduce Transparency → Flat (spaceBackground.ts); Increase Contrast = prefers-contrast: more lifting the frame/text muted+faint tokens to the Mac values (tokens.css) |
| W-13 | Private window look | Fixed colour #4B3F72, Flat dark, "Private window" header with eyeglasses icon, footnote | ChromeLook.swift:166; SidebarView.swift:241-260; MainWindowController.swift:2405-2407 | Done | No private windows |
| W-14 | Menus match the window's tone | Native menus and sheets go light/dark with the Space | MainWindowController.swift:2418-2419 | Partial | Windows menus follow the system theme (menu.ts) |

### 1b. Sidebar

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-15 | Sidebar width | 240 default, resizable 210–320, remembered | MainWindowController.swift:1156-1160,1235-1260; SidebarView.swift:229 | Done | 210–320, drag the edge, double-click resets, remembered (Sidebar.tsx .sb-resize) |
| W-16 | Order of sections | Top strip → (address) → Favorites → Space name → Pinned → divider → New Tab → Today → status banners → Now Playing → Cloud notice → crash row → update row → Space switcher | SidebarView.swift:161-237,1370-1383 | Partial | Mac order, compared (compare/sidebar2/01-rest.png); Core banner, cloud notice and crash row now in place (Diagnostics.tsx; compare/agents/w-shot-02-notices.png); their data needs the native/Core pieces of W-44/W-45 |
| W-17 | Top strip and toggle | Toggle 28×28, 13pt icon at 75% ink, right-aligned in the strip (after a 72pt gap when the address is in the sidebar) | SidebarView.swift:166-189 | Partial | Toggle 30×28 at left 204 / top 9 (styles.css:139-147, App.tsx:346-352) |
| W-18 | Hidden sidebar reveal | Hovering a 6pt strip at the left edge slides in a floating 248-wide sidebar (right corners 12, shadow, own background); Show Sidebar button by the traffic lights | MainWindowController.swift:2310-2398 | Done | 6px edge strip → 248-wide floating sidebar over the page (overlay.set), right corners 12, shadow, Space surface; in 0.18s / out 0.15s (compare/sidebar2/24-float.png) |
| W-19 | Favorites grid | Up to 4 per row (3 for 5, 6 or 9 items); tiles 46 high, 8 apart, radius 12; frosted white fill brighter on hover/active; 22pt icon; height capped at half the sidebar then scrolls; small bar when away from its pinned page | SidebarView.swift:290-380,3061-3137 | Done | Mac column rule, 46 tiles, 22 icon, away bar (compare/sidebar2/01-rest.png) |
| W-20 | Favorites drop target when empty | Thin strip growing to 44 with "Drop to add to Favorites"; accent outline while dragging over | SidebarView.swift:340-373 | Partial | Thin strip "Drop to add to Favorites" (Sidebar.tsx .fav-strip); not yet compared |
| W-21 | Space name header | Icon 16pt + name 13pt semibold, muted; double-click to rename; remote status pill on the right; right-click gives the sidebar menu | SidebarView.swift:415-450 | Done | 16/13 semibold muted header, double-click inline rename (compare/sidebar-*.png) |
| W-22 | Remote status pill | Coloured dot (green/amber/red) that expands to the host name on hover; spinner while connecting; "Offline · retry in Ns"; click opens Reconnect/Disconnect menu; hover card shows latency | SidebarView.swift:3890-4165 | Done | Coloured dot + spinner; connected shows the host name, offline "Offline · retry in Ns" countdown / "Couldn't connect"; click/right-click Reconnect Now/Retry Now/Try Again + Disconnect/Stop Connecting + detail; hover card after 450 ms (RemotePill.tsx, remoteStatus.ts) |
| W-23 | Pinned section | Folders nest (14pt indent per level); pinned splits show as one pill | SidebarView.swift:760-790 | Partial | One folder level (Sidebar.tsx:351-404, styles.css:1863); no pinned split pills |
| W-24 | Pinned/Today divider | Thin line always shown; on hover "↓ Clear" archives Today's web tabs; dropping on it pins at the end | SidebarView.swift:676-711 | Done | Line always, Clear on hover, drop pins at the end (compare/sidebar2/03-divider-hover.png) |
| W-25 | New Tab row | Plus icon in the icon column, muted text, hover plate; dropping a tab here puts it at the top of Today | SidebarView.swift:1339-1368 | Done | Drop → top of Today |
| W-26 | Row sizes by density | Compact 32 / 13pt text / 16pt icon; Regular 40 / 14 / 18; Comfortable 46 / 14 / 18; radius 8 | ChromeLook.swift:26-43 | Done | 32/40/46 rows, 13/14 text, 16/18 icon, radius 8 (sidebar.css) |
| W-27 | Active tab pill | Soft: white 16% (black 13% on light) + faint outline + small shadow. Solid: near-white with dark text | ChromeLook.swift:328-344; Theme.swift:121-123 | Done | White 16% / black 13% + outline + shadow; solid variant (sidebar.css) |
| W-28 | Row hover plate | White 6% / black 6%, radius 8 | Theme.swift:121-123; SidebarView.swift:2589 | Done | White/black 6%, radius 8, 0.12s |
| W-29 | Close ✕ on a row | Only on hover, never just because selected; hidden while renaming; on pinned tabs it unloads | SidebarView.swift:2559-2576 | Done | Hover only (minus on loaded pinned = unload), hidden while renaming |
| W-30 | Title fades under the ✕ | Title fades out on hover instead of being cut | SidebarView.swift:2427-2441 | Done | Mask fade under the ✕ (sidebar.css --sb-clear) |
| W-31 | Loading indicator | Small spinner at the right end (hidden on hover); favicon stays | SidebarView.swift:2544-2546 | Done | Small spinner at the right end, hidden on hover; favicon stays |
| W-32 | Sound indicator | Small speaker icon, hidden on hover; click mutes | SidebarView.swift:2534-2542 | Done | Small speaker in the trail, hidden on hover, click mutes |
| W-33 | Camera/mic/screen in-use indicator | Red icon on the row | SidebarView.swift:2525-2531 | Partial | UI ready (red camera/mic/screen icon, PageState.capturing); the engine must send page.state capturing {camera, microphone, screen} |
| W-34 | Favicons | Rounded corners; single-colour white/black icons recoloured to stay visible; tool tabs use the tool icon; agent badge in the corner | SidebarView.swift:3417-3485 | Partial | As-is or a globe; tool icons work (icons.tsx). No recolouring, rounding, badge |
| W-35 | Selecting several tabs | ⌘/⇧-click; selected rows get a light fill and ring | SidebarView.swift:2274-2300 | Done | Ctrl/Shift-click fill + ring (compare/sidebar2/06-multi.png); selection menu is the menu worker's |
| W-36 | Pinned tab that browsed away | Favicon becomes ↩ on hover ("Back to Pinned URL"); "/" before the title; "Separate From Pinned Tab" | SidebarView.swift:2444-2490 | Done | "/" + title, ↩ on icon hover, Separate From Pinned Tab |
| W-37 | Sleeping pinned tab | Looks the same as a loaded one | SidebarView.swift:3093-3097 | Done | Same look as loaded |
| W-38 | Folder row | Closed/open folder icon; hover plate; click toggles; double-click renames | SidebarView.swift:2784-2830 | Done | Closed/open icon at the Mac size, toggle, rename, nested + draggable (compare/sidebar2/08-folder-closed.png) |
| W-39 | Split pill and its four styles | One pill per split, filled only when on screen; Hybrid / Mini-map / Rows / Grid card | SidebarView.swift:960-1000,3140-3415; ChromeLook.swift:45-66 | Done | SplitGroup.tsx, sidebar-looks.css:1-235 |
| W-40 | Named split header | Icon and name above a split's panes | SidebarView.swift:975-985 | Done | Icon (or split glyph) + 12pt name above the panes; Rename… / Change Icon… inline (compare/sidebar2/30-named-split.png) |
| W-41 | Drop feedback | White insertion bar with a dot, indented by depth; half-row hint when a drop will split; bar at the end of the list | SidebarView.swift:2228-2314,828-834 | Done | Bar with dot by depth, half-row split hint, end bar (compare/sidebar2/12-dropbar.png, 13-splithint.png) |
| W-42 | Thin scroller | 3pt capsule shown while scrolling, hides 0.8s later | SidebarView.swift:895-918 | Done | 3pt capsule while scrolling, hides 0.8s later (Sidebar.tsx .sb-scroller) |
| W-43 | Scroll-to-current-tab arrow | Round button when the active tab is scrolled off | SidebarView.swift:866-893,1749-1774 | Done | Round arrow when the active row is off screen (compare/sidebar2/20-totab.png) |
| W-44 | Crash and update rows | "Melon quit unexpectedly · Send Report · ✕" and "New Melon Version Available", glass rows | SidebarView.swift:1386-1441 | Partial | Update row matches ("New Melon Version Available", Sidebar.tsx); crash row built (Diagnostics.tsx CrashNoticeRow, compare/agents/w-shot-02-notices.png) but nothing detects a crash yet: needs the native `app.crashed` event  (Core `cloud.feedback` done) |
| W-45 | Core status banner and Cloud notice card | Shown in the sidebar | SidebarView.swift:215-217,3807-3848; CloudNoticeCard.swift | Partial | CoreStatusBanner + CloudNoticeCard built (Diagnostics.tsx, compare/agents/w-shot-02/03-notices.png); "Starting Core…" works from the UI; restarting/failed need the native `core.status` event + `core.retry`; notices come from Core `cloud.messages` (done) |
| W-46 | Now Playing card | Glass card with media controls | NowPlayingCard.swift | Partial | Simpler bar (Sidebar.tsx:485-510, styles.css:1892-1925) |

### 1c. Space switcher

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-47 | Switcher row | Always shown, even with one Space; tiles shrink 38→30 to fit, gaps spread evenly; scrolls sideways with faded edges when full, current Space centred | SidebarView.swift:1453-1625 | Done | Always shown; Mac slot math (38→30, gaps ≤14), sideways scroll with faded edges, current centred (SpaceSwitcher.tsx; compare/sidebar-*.png) |
| W-48 | Tile look | Current on a raised plate; hover plate + slight grow; other icons dimmed; icon-less Space = small dot (initial only for current in Icons style) | SidebarView.swift:1850-1925 | Done | Raised plate, hover plate + 1.06 grow, others dimmed, dot for icon-less, initial for current (compare/sidebar-*.png) |
| W-49 | Orbs style | Current icon-less Space drawn as an orb of its colours | SidebarView.swift:1905-1912 | Done | sidebar-looks.css:252-300 |
| W-50 | "+" New Space button | Slides in at the right on hover; right-click → Archived Tabs… | SidebarView.swift:1590-1596,1683-1695 | Done | Slides in on hover; right-click → Archived Tabs… (compare/sidebar-*.png) |
| W-51 | Space name bubble | Dark bubble above the tile after a short hover; moving along shows the next instantly | SidebarView.swift:1600-1621,1726-1747 | Done | Dark bubble after 0.45s, next shown instantly (compare/sidebar-*.png) |
| W-52 | Tile badges | Agent status or connection trouble in the tile corner | SidebarView.swift:1914-2065 | Partial | Agent badges on the tiles, compared (compare/agents/02-tile-badges.png); the connection-trouble badge is not drawn yet |
| W-53 | Switcher drag and drop | Drag tiles to reorder; drop a tab on a Space to move it | SidebarView.swift:1655-1667 | Partial | Tile drag reorder + tab drop moves; reorder not screenshot-compared |

### 1d. Toolbar, address bar, pane headers

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-54 | Header on each pane | Every pane has its own address row (34 tall); the focused one has back/forward/reload, address, downloads, split menu, pinned extensions, controls button | ContentTopBar.swift:16-90; Theme.swift:54-59 | Partial | One toolbar for the whole window (Sidebar.tsx:299-350, styles.css:71-110) |
| W-55 | Address capsule | 28 tall, radius 9, centred, host bright + path dimmed, 80% opacity when pane not focused | ContentTopBar.swift:126-185; ChromeLook.swift:267-270 | Done | Toolbar.tsx + chrome.css `.address` (28 tall, r9, host + dim path, 80% unfocused) |
| W-56 | Address icon | Search icon when empty, lock for https, amber warning "Not secure", eyeglasses in private | ContentTopBar.swift:126-140 | Partial | search when empty + amber "Not secure" (Toolbar.tsx); no private-window eyeglasses |
| W-57 | Copy Link on hover | Button in the address with "Copied" feedback | CopyLinkButton.swift | Done | Toolbar.tsx Copy Link + 1.5 s "Copied" |
| W-58 | Loading progress in the address | Fill sweeps across the address | ContentTopBar.swift:584-605 | Partial | fill UI ready (Toolbar.tsx `.load`, uses `page.progress`); engine must report progress, else a guess sweep |
| W-59 | Back/forward history menu | Right-click lists history; middle/⌘-click opens in a new tab | ContentTopBar.swift:100-122 | Partial | Toolbar and pane-header Back/Forward: right-click or a long press lists the history (useMenus backForwardMenu over page.history.list); middle/Ctrl-click to a new tab needs the engine (menu.picked has no event flags) |
| W-60 | Downloads button | Circle-arrow icon (filled while running), shown once there are downloads | ContentTopBar.swift:249-266 | Done | arrow.down.circle(.fill), pop + ring on arrival (chrome.css) |
| W-61 | Split control | Alone: menu of split directions. In a split: per-pane menu with directions, Separate Tab, Close Pane | ContentTopBar.swift:290-345 | Done | Split View direction menu; pane menu with directions, Separate Tab, Close Pane (App.tsx) |
| W-62 | Extensions in the toolbar | Only pinned extensions; the rest in the controls popover | ContentTopBar.swift:66 | Partial | Every extension shown + puzzle button (Sidebar.tsx:335-346) |
| W-63 | Controls (sliders) button | Opens the page controls popover | ContentTopBar.swift:69-76 | Done | Toolbar.tsx; glows while a permission waits |
| W-64 | Narrow pane | Below 322pt, nav and secondary buttons fold into the controls popover | ContentTopBar.swift:47-76 | Partial | App.tsx: a pane header under 322 hides back/forward/reload; PageControls shows them as a nav row (`nav`); not exercised on the VM |
| W-65 | Tool tab header | Tool icon + title, split options, view controls, Save for the editor | ContentTopBar.swift:351-490 | Partial | Address shows the tool's name; rest is the web toolbar |
| W-66 | Address in the sidebar | Nav buttons in the sidebar top strip; 34-tall address field with security/tool/split icon, Copy Link, progress, split/controls buttons; right-click Reload / Copy Link / Separate Tab | SidebarView.swift:166-195,3571-3783 | Partial | Simpler sidebar toolbar (styles.css:2483-2516) |
| W-67 | Page reaches the window top | With the address in the sidebar, a lone page has no header and runs to the top edge | TabHostView.swift:840-845 | Missing | 48px row stays |
| W-68 | Label-only split headers | Address in sidebar → split panes get small 22-tall labels | ContentTopBar.swift:153-166; TabHostView.swift:647-649 | Missing | — |
| W-69 | Split pane headers | Full header per pane; dragging the header moves the pane | ContentTopBar.swift:16-90; TabHostView.swift:1086-1100 | Partial | 34-tall headers with nav/pill/controls/split menu; dragging a header moves the pane to another pane's edge (App.tsx); drag not screen-verified (synthetic drags do not start HTML drag and drop) |

### 1e. Page card and content area

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-70 | Page margin and corners | Margin 8 (3–18), radius 11 (0–22), continuous corners | ChromeLook.swift:143-144; SettingsDialog.swift:431-432 | Done | Same defaults/ranges (settings.ts:31-34, App.tsx:150-158, shell_view.cc:1206); corners are circular, not continuous |
| W-71 | Card shadow and hairline | Soft shadow outside the page + faint 0.5pt edge | TabHostView.swift:679-691,818-827 | Done | chrome.css `.page-card` (shadow + 0.5 hairline tokens) |
| W-72 | Split focus ring | 2pt accent outline on the focused pane, only in a split | TabHostView.swift:780-827 | Done | `.page-card.focused` accent 0.7, 2 px (tokens) |
| W-73 | Split spacing | Panes inset by half the margin with a 2pt gap | TabHostView.swift:345-370,836-840 | Partial | Gap is the full margin (App.tsx:134, styles.css:327-335) |
| W-74 | Drop-to-split hint | White outline over the pane edge, page-corner radius | TabHostView.swift:50-60 | Done | `.edge.hot` white outline, page radius |
| W-75 | Video/element full screen | Page fills the window edge to edge, headers hidden, sidebar collapsed | TabHostView.swift:830-838; MainWindowController.swift:2165-2185 | Missing | Not handled |
| W-76 | Window full screen | Traffic lights hidden; Show Sidebar button moves to the left edge | MainWindowController.swift:2290-2298 | Missing | — |
| W-77 | Hovered-link URL | Pill at the bottom-left showing the link under the pointer | ContentContainerView.swift:52-90 | Partial | Pill built (App.tsx hover-pill, chrome.css .hover-pill; 11 px muted, 9×4, sidebar-bottom tone, top-right r8, hairline) from page.state hoverURL, off behind HOVER_PILL: showing UI over a page needs overlay.set `passthrough` in the engine (a raised UI takes the mouse and ends the hover) |
| W-78 | Start page / empty Space | Shaded card with keyboard hints | TabHostView.swift:500-555; Browser/StartPage.swift | Done | StartPage.tsx, styles.css:525-715 |

### 1f. Shared look

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| W-79 | Toolbar icon buttons | Hover plate; shrink to 0.92 when pressed | ChromeLook.swift:296-326 | Done | hover plate inset 2 r7 + press 0.92 (chrome.css) |
| W-80 | Floating cards (command bar, popovers) | Dark #232327 / light #FBFAF8, faint border, large soft shadow; glass on macOS 26 | Theme.swift:16-20,178-200 | Done | glass fills from tokens (chrome.css `.glass/.panel-glass/.card-glass`) |
| W-81 | Font | SF Pro | system | N/A | Segoe UI 13px (styles.css:21-27); SF Pro is licensed for Apple platforms only |
| W-82 | Icons | SF Symbols | — | Done | Own drawings under the same names (icons.tsx) |
| W-83 | Tooltips | System tooltips; glass hover card for the connection status | HoverTip.swift:1-190 | Done | Native title tooltips as macOS .help; the connection pill has the glass card (A-46, D-70) |
| W-84 | Default Space colour | Neutral slate #6B7280 when a Space has no colour | Theme.swift:131-136 | Done | #6B7280 (spaces.ts) |

## 2. Main menu bar → Windows burger menu

Paths: Mac relative to `macos/Sources/Melon/`; Windows relative to `apps/shell-ui/src/`, or `engine/overlay/melon/desktop_shell/shell/` for `.cc`.

How macOS builds it: `AppDelegate.installMenu` (AppDelegate.swift:198-341); `AccessibilityMenu.install`
(UI/AccessibilityCommands.swift:15-36) appends items to View and Window. Enable rules: `validateMenuItem`
(UI/MenuValidation.swift:5-37); actions not listed there are always enabled. After launch
`Shortcuts.shared.applyToMenu()` (Browser/Shortcuts.swift:276-296) **replaces the key equivalents** with the Shortcuts
table, so the menu shows: New Space ⌃⇧N (not ⇧⌘N), Show Next/Previous Tab ⌥⌘↓/⌥⌘↑ (not ⌃Tab), Next/Previous Space
⌥⌘→/⌥⌘←. Menu items only *display* keys; the keys run through the local key monitor (MainWindowController.swift:2791-2900).

Mac menus: **Melon, File, Edit, View, Develop, History, Window, Help**. There is no Bookmarks, Spaces or Tabs menu.

On Windows every row below must appear in the burger menu with the same order, separators, submenus, check marks,
accelerator labels and enable rules. Status says whether the *command* works on Windows today; none has a menu entry yet (M-0).

| # | Menu ▸ Item | Mac shortcut | Win shortcut | Action / enable condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|---|---|
| M-0 | **Burger menu (whole main menu)** | — | Alt / button in title strip | Hosts every row below | AppDelegate.swift:198-341 | Done | No main-menu surface. `showMenu` (menu.ts:9 → `menu.show`, shell_view.cc:~487-528) has no submenus, check marks or accelerator labels (`MenuItem` = label/disabled/separator). Sidebar background menu (Sidebar.tsx:253-262) has a small subset |
| | **Melon** | | | | | | |
| M-1 | About Melon | — | — | Opens Settings ▸ About | AppDelegate.swift:203,164-167 | Done | SettingsPanel.tsx:41,985 |
| M-2 | Check for Updates… | — | — | Only when `Updater.isAvailable` | :204-206,159 | Done | Updates.tsx, About pane |
| — | separator | | | | :207 | | |
| M-3 | Settings… | ⌘, | Ctrl+, | Settings dialog | :208 | Done | shell_view.cc:748, App.tsx:266 |
| M-4 | Passwords… | — | — | New tab `chrome://password-manager` | :209; MainWindowController.swift:3508 | Done | Settings ▸ Privacy row (SettingsPanel.tsx:761) |
| — | separator | | | | :210 | | |
| M-5 | Hide Melon | ⌘H | — | NSApp.hide | :211 | N/A | No app hide on Windows |
| M-6 | Hide Others | ⌥⌘H | — | | :212 | N/A | same |
| M-7 | Show All | — | — | | :213 | N/A | same |
| — | separator | | | | :214 | | |
| M-8 | Warn Before Quitting (⌘Q) ✓ | — | — | Check toggle of `QuitConfirm.enabled`; when on, ⌘Q must be held 1.0 s (HUD fade 0.25 s) | :215-216,154-157; UI/QuitConfirm.swift:10-30,114 | Partial | No quit confirm |
| M-9 | Quit Melon | ⌘Q | Ctrl+Shift+Q (hold) | `QuitConfirm.quit()`; a menu click quits at once | :217,153 | Done | About pane "quit" = `window.close` (App.tsx:525); no key, no hold |
| | **File** | | | | | | |
| M-10 | New Tab | ⌘T | Ctrl+T (also Ctrl+K) | Command bar, new-tab mode | :221 | Done | shell_view.cc:727, App.tsx:216 |
| M-11 | New Window | ⌘N | Ctrl+N | New browser window | :222 | Done | Single window only |
| M-12 | New Private Window | ⇧⌘N | Ctrl+Shift+N | Private window (OTR profile) | :223; MainWindowController.swift:3211 | Done | |
| M-13 | New Space | ⌃⇧N (shown) | Ctrl+Alt+N (proposed) | `promptNewSpace`; refused in a private window | :224; Shortcuts.swift:158 | Done | Footer "+", background menu, command bar `target:"space"` (App.tsx:385); no key |
| — | separator | | | | :225 | | |
| M-14 | Open Location… | ⌘L | Ctrl+L (+Alt+D, F6) | Command bar editing the current URL (empty for tool tabs) | :226 | Done | shell_view.cc:733; Alt+D/F6 not handled |
| M-15 | Open File… | ⌘O | Ctrl+O | FilePicker over the Space folder, else an open panel (multi-select) → tabs | :227; MainWindowController.swift:3266-3282 | Done | Ctrl+O opens Melon's file picker when the Space has a folder, else the system dialog (App.tsx openFile; compare/agents/03-picker.png) |
| — | separator | | | | :228 | | |
| M-16 | Save | ⌘S | Ctrl+S | `saveActiveDocument()` (editor tool); otherwise the key goes to the page | :229; MainWindowController.swift:2885,3293 | Partial | Ctrl+S reaches the tool page unrouted; not verified |
| — | separator | | | | :230 | | |
| M-17 | Import From Browser… | — | — | ImportSheet | :231; UI/ImportSheet.swift:94 | Done | Settings ▸ Import (SettingsPanel.tsx:794); onboarding |
| — | separator | | | | :232 | | |
| M-18 | Install Page as App… | — | — | `WebAppsController.installActive`; enabled when `isRealSite` | :233; MainWindowController.swift:3444; MenuValidation.swift:21-23 | Missing | |
| M-19 | Web Apps ▸ (dynamic) | — | — | Per Space: "No apps installed in this Space" (disabled) or one item per app with submenu Open / Uninstall | :234-236; Browser/WebApps.swift:50-68 | Partial | |
| — | separator | | | | :237 | | |
| M-20 | Print… | ⌘P | Ctrl+P | Enabled when `isWebPage` | :238; MenuValidation.swift:19-20 | Partial | Page controls ▸ Print (App.tsx:584); no Ctrl+P |
| — | separator | | | | :239 | | |
| M-21 | Reopen Closed Tab | ⇧⌘T | Ctrl+Shift+T | Enabled when `canReopenClosedTab` | :240; MenuValidation.swift:17 | Done | shell_view.cc:728 (no enable rule) |
| M-22 | Pin or Unpin Tab | ⌘D | Ctrl+D | Enabled with a tab, not private | :241; MenuValidation.swift:18; MainWindowController.swift:3445 | Done | Tab context menu only (Sidebar.tsx:169) |
| M-23 | Close Tab | ⌘W | Ctrl+W | `requestCloseTab` (beforeunload); with no tab closes the window | :242; MainWindowController.swift:3288-3291 | Done | shell_view.cc:736 (terminal keeps its own Ctrl+W, :707) |
| M-24 | Close Window | ⇧⌘W | Ctrl+Shift+W | performClose | :243 | Done | Title-strip close button only |
| | **Edit** (`WebAwareEditMenu`: in web views ⌘A/Z/X/C/V, ⇧⌘Z, ⇧⌘V go to the page) | | | | AppDelegate.swift:247-264,411-421 | | |
| M-25 | Undo | ⌘Z | Ctrl+Z | | :249 | Done | Chromium native |
| M-26 | Redo | ⇧⌘Z | Ctrl+Y / Ctrl+Shift+Z | | :250 | Done | |
| — | separator | | | | :251 | | |
| M-27 | Cut | ⌘X | Ctrl+X | | :252 | Done | |
| M-28 | Copy | ⌘C | Ctrl+C | | :253 | Done | |
| M-29 | Paste | ⌘V | Ctrl+V | | :254 | Done | |
| M-30 | Paste and Match Style | ⇧⌘V (also ⌥⇧⌘V) | Ctrl+Shift+V | Plain-text paste | :256,424-426 | Done | Blink native |
| M-31 | Select All | ⌘A | Ctrl+A | | :257 | Done | |
| — | separator | | | | :258 | | |
| M-32 | Find ▸ Find… | ⌘F | Ctrl+F | Find bar | :259-262 | Done | FindBar.tsx; shell_view.cc:742 |
| M-33 | Find ▸ Find Next | ⌘G | Ctrl+G / F3 | Enabled with a tab | :263; MenuValidation.swift:27 | Done | Enter inside the find bar only (FindBar.tsx:28) |
| M-34 | Find ▸ Find Previous | ⇧⌘G | Ctrl+Shift+G / Shift+F3 | Enabled with a tab | :264 | Done | Shift+Enter inside the find bar only |
| | **View** | | | | | | |
| M-35 | Reload Page | ⌘R | Ctrl+R / F5 | Enabled when `isWebPage` | :268 | Done | Ctrl+R (shell_view.cc:739); F5 missing |
| M-36 | Force Reload | ⇧⌘R | Ctrl+Shift+R / Ctrl+F5 | Bypasses cache | :269 | Done | Ctrl+Shift+R does a normal reload (shell_view.cc:739,1001) |
| M-37 | Stop | ⌘. | Esc | Enabled when `isLoading` | :270; MenuValidation.swift:16 | Done | Reload button turns into stop (Sidebar.tsx:310); no key |
| — | separator | | | | :271 | | |
| M-38 | Actual Size | ⌘0 | Ctrl+0 | Enabled with a tab | :272 | Done | shell_view.cc:720 (web pages only) |
| M-39 | Zoom In | ⌘+ (⌘= / ⇧⌘=) | Ctrl+= / Ctrl++ | | :273; Shortcuts.swift:224-227 | Done | shell_view.cc:712 |
| M-40 | Zoom Out | ⌘- | Ctrl+- | | :274 | Done | shell_view.cc:716 |
| — | separator | | | | :275 | | |
| M-41 | Reader Mode | ⌥⌘R | Ctrl+Alt+R | Enabled when `isRealSite` | :276; MainWindowController.swift:3301 | Done | menus/commands.ts readerMode, shell_view.cc page.reader |
| M-42 | Translate Page | ⌥⌘T | Ctrl+Alt+T | Apple on-device translation; enabled when `isRealSite` | :277; MainWindowController.swift:3299; Browser/PageTranslator.swift | Missing | Greyed out (no backend) |
| M-43 | Toggle Sidebar | ⌘/ | Ctrl+/ | | :278 | Done | Title-strip toggle (App.tsx:353), background menu "Hide Sidebar"; no key |
| M-44 | Toggle Split View | ⌘\ | Ctrl+\ | `browser.toggleSplit()` | :279; MainWindowController.swift:3285 | Done | Toolbar split = `splitWithPrevious` (App.tsx:326); no key, no toggle-off |
| M-45 | Enter Full Screen | ⌃⌘F | F11 | Window full screen | :280 | Partial | |
| — | separator | | | | AccessibilityCommands.swift:32 | | |
| M-46 | Take Screenshot… | ⇧⌘S | Ctrl+Shift+S | Screenshot flow | AccessibilityCommands.swift:33-35; MainWindowController.swift:3420 | Done | Main menu row and Ctrl+Shift+S open the capture chooser (menus/commands.ts "screenshot" → Capture.tsx) |
| | **Develop** | | | | | | |
| M-47 | Toggle Developer Tools | ⌥⌘I | F12 / Ctrl+Shift+I | Enabled with a tab (tools included) | :284 | Done | shell_view.cc:695; not for `melon://` tools |
| M-48 | View Source | ⌥⌘U | Ctrl+U | Enabled when `isRealSite` | :285 | Done | Page controls ▸ View Source (App.tsx:579); no key |
| — | separator | | | | :286 | | |
| M-49 | Experimental Features (chrome://flags) | — | — | New tab `chrome://flags` | :287; MainWindowController.swift:3501 | Done | Not in command bar PAGES (CommandBar.tsx:7-13) |
| — | separator | | | | :288 | | |
| M-50 | "Inspect Element — right-click any page (opens DevTools)" (disabled hint) | — | — | | :289-291 | Done | Trivial label |
| | **History** (dynamic tail via `menuNeedsUpdate`) | | | | | | |
| M-51 | Back | ⌘[ (also ⌘←) | Alt+← (also Ctrl+[) | Enabled when `canGoBack` | :296; MenuValidation.swift:14 | Done | Toolbar button (Sidebar.tsx:301); no key |
| M-52 | Forward | ⌘] (also ⌘→) | Alt+→ (also Ctrl+]) | Enabled when `canGoForward` | :297 | Done | same |
| M-53 | Home | ⇧⌘H | Alt+Home | `go("melon://start")` | :298; MainWindowController.swift:3388 | Done | |
| — | separator | | | | :299 | | |
| M-54 | Show All History | ⌘Y | Ctrl+H | New tab `melon://history` | :300; MainWindowController.swift:3503 | Done | Command bar "History", Page controls ▸ More (App.tsx:595); no key |
| M-55 | Archived Tabs… | — | — | Shows the sidebar if hidden + archive popover | :301; MainWindowController.swift:3504-3507 | Done | Background menu (Sidebar.tsx:259), Archive.tsx |
| M-56 | Clear History… | — | — | Sheet "Clear all browsing history?" / "The pages you've visited are removed from History. This can't be undone." [Clear History (destructive)] [Cancel] | :302; MainWindowController.swift:3493-3499 | Partial | Only "Clear Browsing Data…" → chrome://settings/clearBrowserData (App.tsx:597) |
| — | separator | | | | :303 | | |
| M-57 | (dynamic) last 15 history entries (title or URL → new tab); else disabled "No history yet" | — | — | | AppDelegate.swift:344-363 | Done | |
| | **Window** | | | | | | |
| M-58 | Minimize | ⌘M | (Win+↓) | | :307 | Done | Title-strip button |
| M-59 | Zoom | — | — | Maximize toggle | :308 | Done | `window.toggleMaximize`, title-strip double-click |
| — | separator | | | | :309 | | |
| M-60 | Show Next Tab | ⌥⌘↓ (shown) | Ctrl+Alt+↓ / Ctrl+PgDn | `selectNextTab` (sidebar order) | :310; Shortcuts.swift:142 | Done | Ctrl+Tab is only the MRU switcher |
| M-61 | Show Previous Tab | ⌥⌘↑ (shown) | Ctrl+Alt+↑ / Ctrl+PgUp | | :311; Shortcuts.swift:143 | Done | |
| — | separator | | | | :312 | | |
| M-62 | Next Space | ⌥⌘→ | Ctrl+Alt+→ | Not private, >1 Space | :313; MenuValidation.swift:29 | Done | Footer click only |
| M-63 | Previous Space | ⌥⌘← | Ctrl+Alt+← | same | :314 | Done | |
| M-64 | Go to Space ▸ Space 1…8, Last Space | ⌃1…⌃9 | Alt+1…9 (proposed) | Not private and count ≥ n (Last: count > 1) | :315-321; MenuValidation.swift:31-32 | Done | |
| — | separator | | | | :322 | | |
| M-65 | Task Manager | (none) | Shift+Esc | Melon task manager window | :323; MainWindowController.swift:3117 | Partial | Chrome's task manager on Shift+Esc only while a page has focus (shell_view.cc:699); bridge `window.taskManager` unused |
| — | separator | | | | :324 | | |
| M-66 | Bring All to Front | — | — | | :325 | N/A | One window, no app-level window list |
| M-67 | Go to Tab ▸ Tab 1…8, Last Tab | ⌘1…⌘9 | Ctrl+1…9 | | AccessibilityCommands.swift:17-24 | Done | shell_view.cc:752, App.tsx:254 |
| M-68 | Move Tab Up | ⌃⌘↑ | Ctrl+Shift+PgUp | `moveTab(active,-1)` | AccessibilityCommands.swift:26-30,7 | Done | Drag only |
| M-69 | Move Tab Down | ⌃⌘↓ | Ctrl+Shift+PgDn | `moveTab(active,+1)` | :28-30,8 | Done | |
| | **Help** | | | | | | |
| M-70 | Keyboard Shortcuts | ⌘? (⇧⌘/) | Ctrl+Shift+/ or F1 | Settings ▸ Shortcuts | :331; MainWindowController.swift:3520 | Done | Pane exists (SettingsPanel.tsx:646); no entry/key |
| — | separator | | | | :332 | | |
| M-71 | Report a Problem… | — | — | Only when `Diagnostics.canSend`; FeedbackWindow (bug) | :333-335,148 | Partial | Help ▸ Report a Problem… opens FeedbackDialog; sending sends via Core `cloud.feedback` (done, tested); live once the Windows build hands the Core its cloud configuration |
| M-72 | Request a Feature… | — | — | same condition; FeedbackWindow (feature) | :335,149 | Partial | same, Request a Feature… |
| M-73 | Show Logs in Finder → "Show Logs in Explorer" | — | — | Reveals the logs folder | :337,150 | Partial | Settings row disabled (SettingsPanel.tsx:773-777) |

Also on macOS: the system window list in Window (`NSApp.windowsMenu`) and the Help search field — both N/A on Windows.

## 3. Context menus

Prefixes: `M/` = `macos/Sources/Melon/`, `E/` = `engine/overlay/melon/embedder/`, `W/` = `apps/shell-ui/src/`,
`D/` = `engine/overlay/melon/desktop_shell/shell/`, `T/` = `apps/browser-chrome/src/`. "sep" = separator.

**Windows today.** The shell UI calls `showMenu` (`W/menu.ts:9`) → `menu.show` → `ShellView::ShowMenu`
(`D/shell_view.cc:487-525`): a flat `ui::SimpleMenuModel` run as a native Views `CONTEXT_MENU`. Bridge `MenuItem` has only
`label`, `disabled`, `separator` — **no submenus, icons, check marks, shortcut hints, destructive styling or disabled info
rows**, so every macOS `Menu ▸` below is flattened or missing. Right-clicks on the shell UI are suppressed except in text
fields (`D/shell_view.cc:198-205`). Web pages are host-`Browser` tabs and get **Chrome's stock `RenderViewContextMenu`**
(nothing customises it).

### C-0 Menu rendering (all menus)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-0.1 | macOS 26 glass `NSMenu` with SF Symbol icons, key-equivalent hints (⌘C, ⌫, Space), submenus, check marks, red destructive items, disabled info rows | all menus | M/UI/SidebarView.swift:86-109 (`nativeContextMenu`); E/melon_engine.mm:408-420 | Done | Flat Windows menus (D/shell_view.cc:487). Add `submenu`, `icon`, `checked`, `accelerator`, `destructive`, `info` to bridge `MenuItem` + `AddSubMenu`/`AddCheckItem`/`SetIcon` — or draw glass menus in the shell UI overlay to match macOS visually |

### C-1 Sidebar background / Space name header
Opened by right-clicking the Space name header (M/UI/SidebarView.swift:445) or empty space under the tab list (:814). Built at :453-478. Windows: `<nav onContextMenu>` W/Sidebar.tsx:249-264.

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-1.1 | New Tab | always | SidebarView.swift:454 | Done | Sidebar.tsx:253 |
| C-1.2 | New Folder | not private | :456 | Done | :254 |
| C-1.3 | New Split View | not private | :457 | Done | :255 (disabled with no active tab) |
| C-1.4 | sep, Edit Space… | active Space | :458-460 | Done | |
| C-1.5 | Rename Space (inline rename of the header) | active Space | :461 | Done | no inline rename |
| C-1.6 | sep, "Disconnect from Server" / "Stop Connecting" / "Connect to Server" | remote Space, by state | :462-470 | Done | |
| C-1.7 | New Space… | not private | :472 | Done | :257 |
| C-1.8 | sep, Archived Tabs… | not private | :473-474 | Done | :259 |
| C-1.9 | sep, Hide Sidebar | always | :476-477 | Done | :261 |
| C-1.10 | (Windows only) Settings… | — | not on macOS | Done | :262 extra item; remove. Separator layout differs |

### C-2 Tab row (Today / Pinned, single tab)
Built at M/UI/SidebarView.swift:2657-2713. Windows: one generic `openMenu` for every tab, W/Sidebar.tsx:164-195.

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-2.1 | Back to Pinned URL | Pinned, has pinned URL, away | :2663 | Partial | no pinned-URL concept in packages/shell-model/src/tabs.ts |
| C-2.2 | Separate From Pinned Tab | as above, not in a split | :2664 | Partial | |
| C-2.3 | Edit Pinned Page ▸ Replace Pinned URL with Current (enabled only when away), Edit… (sheet "Edit Pinned Page": name + URL, :1302-1325) | pinned web tab | :2667-2670 | Done | |
| C-2.4 | Replace Pinned URL with Current | pinned tool tab, away | :2673 | Partial | |
| C-2.5 | sep, Reload, sep | Reload disabled while asleep | :2675-2678 | Done | :175 web only, never disabled, placed after folder items |
| C-2.6 | Rename… (inline) | always | :2679 | Done | no tab rename |
| C-2.7 | Pin / Unpin | by section | :2680 | Done | :169 "Pin Tab"/"Unpin Tab", item 2 |
| C-2.8 | Add to Favorites / Remove from Favorites | — | :2681 | Done | :168 is item 1 |
| C-2.9 | Mute Tab / Unmute Tab | — | :2682 | Done | row sound button only |
| C-2.10 | Show Address Bar / Hide Address Bar | — | :2683 | Done | |
| C-2.11 | Duplicate | — | :2684 | Done | :176 opens URL fresh (no history); web only |
| C-2.12 | Copy Link | shareable link | :2685 | Done | :178 |
| C-2.13 | sep, Move Up | disabled at top | :2686-2687 | Done | |
| C-2.14 | Move Down | disabled at bottom | :2688 | Done | |
| C-2.15 | Move to Folder ▸ New Folder…, sep, folder names (current disabled), sep, Remove from Folder | — | :2689-2699 | Done | :170-173 flattened ("Add to New Folder", "Move to Folder: X", "Remove from Folder") |
| C-2.16 | Move to Space ▸ Space names (only allowed targets; follows the tab) | other Spaces | :2700-2704 | Partial | :182-183 flattened "Move to <name>"; no `canMove` filter; doesn't follow |
| C-2.17 | sep, Unload Tab | Pinned, close = unload | :2705-2707 | Done | |
| C-2.18 | Remove from Sidebar (destructive) | Pinned | :2708 | Done | only "Close Tab" |
| C-2.19 | Archive Tab | Today | :2710 | Done | :184 |
| C-2.20 | Close Tab (asks the page first) | Today | :2711 | Done | :185 always `force: true` (skips beforeunload); also for pinned |
| C-2.21 | Close Other Tabs | always | :2713 | Done | :186-191 |
| C-2.22 | (Windows only) Inspect | — | not on macOS | Done | :177 extra; remove |

### C-3 Multi-selection menu
Right-click a selected row/Favorite/split while several are selected. M/UI/SidebarView.swift:1190-1243. Windows has no multi-selection.

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-3.1 | Pin Tab / "Pin N Tabs" / Unpin … | Unpin if all pinned | :1197 | Missing | |
| C-3.2 | Add Tab to Favorites / "Add N Tabs to Favorites" | — | :1203 | Missing | |
| C-3.3 | Move to Folder ▸ New Folder…, folders, Remove from Folder | — | :1204-1220 | Missing | |
| C-3.4 | Move to Space ▸ Spaces | other Spaces | :1221-1226 | Missing | |
| C-3.5 | Duplicate Tab / "Duplicate N Tabs" | — | :1227 | Missing | |
| C-3.6 | Copy Link / "Copy N Links" | web links | :1229-1232 | Missing | |
| C-3.7 | sep, Archive Tab / "Archive N Tabs" | archivable Today web tabs | :1233-1239 | Missing | |
| C-3.8 | Close Tab / "Close N Tabs" | — | :1240 | Missing | |
| C-3.9 | sep | — | :1241 | Missing | |
| C-3.10 | Deselect All | — | :1242 | Missing | |

### C-4 Favorite tile
M/UI/SidebarView.swift:1247-1293 (tile :3134). Windows reuses the tab menu (W/Sidebar.tsx:292).

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-4.1 | Back to Pinned URL | away | :1252 | Partial | |
| C-4.2 | Separate From Pinned Tab | away | :1253 | Partial | |
| C-4.3 | Edit Pinned Page ▸ Replace Pinned URL with Current, Edit… | web | :1258-1261 | Done | |
| C-4.4 | Replace Pinned URL with Current | tool, away | :1264 | Partial | |
| C-4.5 | sep, Reload (disabled asleep), sep | — | :1266-1269 | Partial | as C-2.5 |
| C-4.6 | Rename… (alert "Rename Tab", "Leave it empty to use the page's title.") | — | :1270-1277 | Partial | |
| C-4.7 | Remove from Favorites | — | :1278 | Done | Sidebar.tsx:168 |
| C-4.8 | Move to Pinned | — | :1279 | Partial | "Pin Tab" (:169) doesn't clear the favorite |
| C-4.9 | Mute Tab / Unmute Tab | — | :1280 | Partial | |
| C-4.10 | Show Address Bar / Hide Address Bar | — | :1281 | Partial | |
| C-4.11 | Duplicate | — | :1282 | Partial | as C-2.11 |
| C-4.12 | Copy Link | link | :1283 | Done | :178 |
| C-4.13 | Move to Space ▸ | other Spaces | :1284-1289 | Partial | flattened |
| C-4.14 | sep, Close Tab | — | :1290-1291 | Partial | force-closes |
| C-4.15 | Remove from Sidebar (destructive) | — | :1292 | Partial | |
| C-4.16 | Close Other Tabs | — | :1293 | Done | :186 |
| C-4.17 | (Windows only) folder items, Inspect | — | — | Partial | needs its own Favorite menu |

### C-5 Folder row
M/UI/SidebarView.swift:2853-2859. Windows W/Sidebar.tsx:141-149 (attached :360).

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-5.1 | New Tab in Folder | — | :2854 | Partial | |
| C-5.2 | New Folder Inside | — | :2855 | Partial | folders not nested |
| C-5.3 | Rename… | — | :2856 | Partial | :144 "Rename Folder", first |
| C-5.4 | sep, Delete Folder | — | :2857-2858 | Done | :147 |
| C-5.5 | (Windows only) New Folder | — | — | Partial | :145 extra |

### C-6 Split group row (whole split)
M/UI/SidebarView.swift:998-1044 (opened :992-994). Windows shows the focused tab's C-2 menu (W/Sidebar.tsx:428,457) and per-chip `paneMenu` (W/SplitGroup.tsx:197-200).

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-6.1 | Separate All Tabs | — | :1002 | Partial | |
| C-6.2 | Add Tab… (adds a pane, opens the command bar) | disabled at grid limit | :1003-1006 | Partial | |
| C-6.3 | Convert to Horizontal Split View / Convert to Vertical Split View | by axis | :1007-1010 | Partial | |
| C-6.4 | sep, "Tab Options" (disabled header) | — | :1011-1012 | Partial | |
| C-6.5 | One submenu per pane (favicon + title) holding C-7 | reading order | :1013-1019 | Partial | needs submenus + icons |
| C-6.6 | sep, Change Icon… | — | :1020-1021 | Missing | |
| C-6.7 | Rename… | — | :1022 | Missing | |
| C-6.8 | sep, Duplicate | — | :1023-1024 | Partial | |
| C-6.9 | Move to ▸ Spaces every pane can go to (disabled if none) | — | :1026-1035 | Partial | |
| C-6.10 | sep, Archive Item | — | :1036-1037 | Partial | |
| C-6.11 | Archive Tabs Below | disabled in Pinned / nothing below | :1038-1039 | Partial | |
| C-6.12 | sep, Close Split (destructive, asks each page) | — | :1040-1042 | Partial | |

### C-7 Split ▸ per-tab submenu (M/UI/SidebarView.swift:1046-1066)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-7.1 | Separate from Split View | — | :1048-1050 | Partial | pane header "Move Out of Split" (W/App.tsx:470) |
| C-7.2 | sep, Share ▸ (system share services; disabled without URL) | http(s) | :1051-1061 | Missing | Windows share sheet |
| C-7.3 | Mute / Unmute | disabled unless audible/muted | :1062-1065 | Partial | |
| C-7.4 | Copy Link | link | :1067 | Partial | via chip's tab menu |
| C-7.5 | Copy Link as Markdown | link | :1068 | Partial | |
| C-7.6 | sep, Archive Item | web, http, not private | :1070-1072 | Partial | via tab menu |

### C-8 Space switcher tile (M/UI/SidebarView.swift:1643-1656; Windows right-click opens the editor, W/Sidebar.tsx:535-538)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-8.1 | Edit Space… | — | :1644 | Done | editor opens with no menu |
| C-8.2 | Rename… | — | :1645 | Done | |
| C-8.3 | sep, Connect / Disconnect | ssh Space | :1646-1653 | Partial | |
| C-8.4 | sep, Archived Tabs… | — | :1654-1655 | Done | |
| C-8.5 | sep, Delete Space (destructive; disabled when only one) | — | :1656-1657 | Done | |

### C-9 New Space "+" button
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-9.1 | Archived Tabs… | — | M/UI/SidebarView.swift:1693 | Done | footer "+" has no menu |

### C-10 Remote connection pill (left-click `showMenu` M/UI/SidebarView.swift:3902-3911; right-click :3995-4002; Windows W/Sidebar.tsx:271-277 toggles)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-10.1 | Click: "Reconnect Now" / "Try Again" / "Retry Now" / "Connect" | by state | :3904 | Partial | click toggles, no menu |
| C-10.2 | Click: "Stop Connecting" / "Disconnect" | not disconnected | :3905 | Missing | |
| C-10.3 | Click: sep, detail text (disabled) | not connected, has detail | :3906-3910 | Partial | tooltip only |
| C-10.4 | Right-click: "Reconnect Now" / "Retry Now" / "Connect" | — | :3996 | Missing | |
| C-10.5 | Right-click: "Stop Connecting" / "Disconnect" | not disconnected | :3997 | Missing | |
| C-10.6 | Right-click: sep, detail text | offline | :3998-4001 | Missing | |

### C-11 Sidebar address field (address bar in the sidebar; M/UI/SidebarView.swift:3724-3728)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-11.1 | Reload | a tab shown | :3725 | Missing | falls through to sidebar menu |
| C-11.2 | Copy Link (with copy-link toast) | web tab with URL | :3726 | Missing | |
| C-11.3 | Separate Tab | in a split | :3727 | Missing | |

### C-12 Back / Forward history menus
Right-click Back/Forward in the pane header (M/UI/ContentTopBar.swift:99-121) and sidebar toolbar (M/UI/SidebarView.swift:3598,3603,3615-3622). Menu: M/UI/HistoryMenu.swift:10-31 — nearest first, favicon + title; click goes there; ⌘/middle-click opens in a background tab and keeps the menu open with a flash; empty: "No back history" / "No forward history".

| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-12.1 | Back history menu | — | HistoryMenu.swift:10-31; ContentTopBar.swift:108 | Partial | toolbar and pane-header Back: right-click / long press (Toolbar.tsx useHistoryMenu), screen-verified (compare/backforward-menu-*.png); middle/Ctrl-click to a new tab needs the engine's menu.picked to carry the click's flags |
| C-12.2 | Forward history menu | — | same | Partial | same as C-12.1 |

### C-13 Pane header "Split options" menu (web M/UI/ContentTopBar.swift:293-311; tool :408-421; directions :336-344; Windows W/App.tsx:465-474)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-13.1 | Split Left | disabled at 4 panes on that axis or 3 levels | :338-339 | Partial | |
| C-13.2 | Split Right | same | :340-341 | Partial | |
| C-13.3 | Split Up | same | :342-343 | Partial | |
| C-13.4 | Split Down | same | :344-345 | Partial | |
| C-13.5 | sep, Separate Tab | — | :298-299 | Partial | "Move Out of Split" (App.tsx:470) |
| C-13.6 | Close Pane (destructive) | — | :300 | Partial | "Close Tab" (App.tsx:472) |

### C-14 "Split View" button on a lone pane (M/UI/ContentTopBar.swift:314-331)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-14.1 | Split Left / Right / Up / Down | — | :319-321 | Partial | W/Sidebar.tsx:332 splits right at once, no menu |

### C-15 Page context menu (web pages; E/melon_engine.mm:1528-1790, Arc's order; Windows = Chrome's stock menu)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-15.1 | Back | plain page | melon_engine.mm:1612 | Done | Chrome (labels Chrome's) |
| C-15.2 | Forward | plain page | :1613 | Done | |
| C-15.3 | Reload | plain page | :1614 | Done | |
| C-15.4 | sep, Save As… | plain page | :1616 | Done | "Save as…" |
| C-15.5 | Print… | plain page | :1617 | Done | |
| C-15.6 | Translate to <Language> (Apple translation) | plain page | :1618-1624 | Missing | needs a translator |
| C-15.7 | Open Link in New Tab | link | :1632 | Done | |
| C-15.8 | Open Link in New Window | link | :1633 | Partial | check a new Chrome window becomes a Melon window |
| C-15.9 | Open Link in Split View | link | :1635 | Missing | custom `RenderViewContextMenu` item/observer |
| C-15.10 | Open Link in Little Melon | link | :1636 | Missing | Shift/Alt-click works (D/little_melon.cc); no menu item |
| C-15.11 | Open Link in Private Window | link | :1637 | Partial | Chrome's incognito item exists; no Melon private window |
| C-15.12 | sep, Save Link As… | link, not `melon:` | :1645 | Done | |
| C-15.13 | Copy Link Address | link, not `melon:` | :1646 | Done | |
| C-15.14 | Hide Save/Copy on `melon://` tool links | `melon:` link | :1641-1643 | Missing | |
| C-15.15 | Open Image in New Tab, Save Image As…, Copy Image, Copy Image Address | image | :1651-1656 | Done | |
| C-15.16 | Up to 5 spelling guesses / "No Guesses Found", Learn Spelling | misspelled word | :1659-1680 | Done | Chrome's ("Add to dictionary") |
| C-15.17 | Look Up "…" | selection | :1694 | N/A | macOS dictionary |
| C-15.18 | Search <engine> for "…" | selection | :1696 | Done | |
| C-15.19 | Copy; Print… | selection, not editable | :1697-1701 | Done | |
| C-15.20 | Emoji & Symbols | editable | :1708 | Done | Chrome "Emoji" → Windows emoji panel |
| C-15.21 | Undo, Redo, sep, Cut, Copy, Paste | editable | :1710-1716 | Done | |
| C-15.22 | Paste and Match Style, Select All | editable | :1717-1718 | Done | "Paste as plain text" |
| C-15.23 | Writing Direction ▸ Default / Left to Right / Right to Left | editable | :1726-1741 | N/A | macOS-only in Chrome too |
| C-15.24 | Extension `chrome.contextMenus` items, above Inspect | per context | :1746-1751, :1416-1520 | Done | Chrome `ContextMenuMatcher` |
| C-15.25 | View Page Source | plain page | :1753-1754 | Done | |
| C-15.26 | Inspect | always | :1756 | Done | docked DevTools (D/devtools_dock.cc) |
| C-15.27 | Speech ▸ Start Speaking / Stop Speaking | selection | :1761-1770 | N/A | macOS speech |
| C-15.28 | AutoFill ▸ Contact… / Passwords… / Credit Card… | editable http/file | :1772-1782 | N/A | macOS AutoFill |
| C-15.29 | (Windows) Chrome-only extras: Cast…, Create QR code, Send to your devices, Search with Lens, Open link as profile, Reading mode… | — | — | Partial | trim so the menu matches macOS (patch or `RenderViewContextMenu` subclass) |
| C-15.30 | No leading/trailing/doubled separators | — | :1785-1800 | Done | |

### C-16 Tool pages (`melon://terminal|files|editor|…`)
macOS builds a tailored menu at E/melon_engine.mm:1572-1606; web-driven native tool menus go through `__MELON_NATIVE_MENU__` (console intercept :4654-4658, shown :436-480; client T/nativeMenu.ts). **Windows has no intercept**: `nativeMenu()` resolves `null` after 8 s, tools show Chrome's page menu.

| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-16.1 | Terminal: Copy ⌘C, Paste ⌘V, Select All ⌘A, sep, Clear ⌘K (`window.__melonTerm`) | terminal | melon_engine.mm:1584-1590 | Partial | Chrome's menu can't copy the xterm selection |
| C-16.2 | Tool text field: Cut, Copy, Paste, sep, Select All | editable | :1591-1596 | Partial | Chrome menu + extras |
| C-16.3 | Tool selection: Copy, Select All | selection | :1597-1599 | Partial | Chrome menu + extras |
| C-16.4 | Empty tool surface: no menu | otherwise | :1600-1601 | Partial | shows Back/Reload/Save as/Inspect |
| C-16.5 | Native tool-menu bridge (`__MELON_NATIVE_MENU__` → native menu → `window.__melonMenu.pick`) | tool origins | :436-480, :4654 | Partial | add to the Windows `Page` (D/shell_view.cc `DidAddMessageToConsole`), reuse `ShowMenu` |
| C-16.6 | Files: entry menu (Open in New Tab / Open in Split / Run / New File Inside / New Folder Inside / Rename / Duplicate / Reveal in Finder / Download… / Quick Look…), background menu (New File / New Folder / Upload Files… / Refresh / Open in Source Control / Reveal in Finder / Download to Folder… / Download as Archive / Copy Path / Copy Relative Path), header/preview menus | — | T/panes/FilesPane.tsx:718,928-960,1023-1036,1072-1076 | Missing | needs C-16.5; "Reveal in Finder" → "Show in Explorer" |
| C-16.7 | Editor: Copy Path / Copy Relative Path | — | T/panes/EditorPane.tsx:632-635 | Missing | C-16.5 |
| C-16.8 | Git: Open in Editor / Discard Changes / Copy Path; commit: Copy Hash / Copy Subject | — | T/panes/GitPane.tsx:430-448 | Missing | C-16.5 |
| C-16.9 | Notes: Rename / Change Icon… / Copy as Markdown / Export Markdown… / Import Markdown…; list: New Note / New Folder / Import Markdown… | — | T/panes/NotesPane.tsx:408-443 | Missing | C-16.5 |
| C-16.10 | Tasks: Mark as to do / in progress / done / Edit / Copy text | — | T/panes/TasksPane.tsx:210-217 | Missing | C-16.5 |
| C-16.11 | Search: Copy path / Copy line | — | T/panes/SearchPane.tsx:233-238 | Missing | C-16.5 |
| C-16.12 | Activity: Open in Agents / Copy working directory | — | T/panes/ActivityPane.tsx:150-153 | Missing | C-16.5 |

### C-17 DevTools menus
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-17.1 | DevTools front-end custom items | in DevTools | E/melon_engine.mm:2200-2215 | Done | Chrome's own |

### C-18 Download row (M/UI/DownloadsPopover.swift:159-201; Open With :233-260; Share :204-222; Windows W/Downloads.tsx has no `onContextMenu`)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-18.1 | Open | file exists | :175 | Done | Downloads.tsx downloadMenu |
| C-18.2 | Open With ▸ <default app> (default), sep, other apps (≤30), sep, Other… | file exists | :176,:233-260 | Missing | engine: no "Open with" action (SHOpenWithDialog) |
| C-18.3 | Show in Finder → "Show in folder" | file exists | :177 | Done | "Show in folder" |
| C-18.4 | Quick Look (Space) | file exists | :178 | N/A | no Quick Look; consider a preview |
| C-18.5 | sep, Share ▸ services, sep, More… | file exists | :179-181,:204-222 | Missing | engine: no download share |
| C-18.6 | sep, Copy ⌘C (the file) | file exists | :182 | Missing | engine: copying the file needs CF_HDROP on the clipboard |
| C-18.7 | Resume / Pause | in progress | :184-185 | Done |  |
| C-18.8 | Cancel, sep | in progress | :186-187 | Done |  |
| C-18.9 | Retry, sep | failed | :189-190 | Done | Retry resumes |
| C-18.10 | Show Folder in Finder, sep | done, file moved | :192-194 | Missing | the engine reports no "file gone" state |
| C-18.11 | Copy Download Link | has URL | :196 | Done | clipboard |
| C-18.12 | Copy Path | file exists | :197 | Done | clipboard |
| C-18.13 | Open Source Page | http(s) source | :198-201 | Missing | the engine reports no source page (DownloadItem::GetTabUrl) |
| C-18.14 | sep, Move to Trash ⌘⌫ → Recycle Bin | file exists | :202-203 | Missing | engine: no move to Recycle Bin |
| C-18.15 | Remove from List ⌫ | not in progress | :204 | Done |  |

### C-19 Extension tile (page-controls grid; M/UI/BrowserControls.swift:486-491)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-19.1 | Pin to Toolbar / Unpin from Toolbar | — | :488 | Missing | |
| C-19.2 | Enabled (check toggle) | — | :489 | Missing | needs check items |
| C-19.3 | Options | has options | :490 | Missing | |
| C-19.4 | Remove (destructive) | — | :491 | Missing | |

### C-20 Pinned extension button in the pane header (M/UI/BrowserControls.swift:550-555)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-20.1 | Unpin from Toolbar | — | :552 | Missing | |
| C-20.2 | Options | has options | :553 | Missing | |
| C-20.3 | Remove | — | :554 | Missing | |

### C-21 Engine extension action button (M/UI/ExtensionsUI.swift:87-94; Windows W/Sidebar.tsx:335-340, no menu)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-21.1 | Open Side Panel / Close Side Panel | has side panel | :88-92 | Missing | |
| C-21.2 | Options | has options | :93 | Missing | |
| C-21.3 | Remove (destructive) | — | :94 | Missing | |

### C-22 Page-controls "⋯" menu (M/UI/BrowserControls.swift:160-166; Windows W/App.tsx:592-598)
| # | Item (verbatim) | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-22.1 | Open Web Store | — | :161 | Done | App.tsx:593 |
| C-22.2 | Load Unpacked Extension… | — | :162 | Missing | |
| C-22.3 | Install from ID / URL… | — | :163 | Missing | |
| C-22.4 | sep, Show History | — | :164-165 | Done | :596 |
| C-22.5 | Clear Browsing History (destructive, immediate) | — | :166 | Partial | :597 opens Chrome's Clear Browsing Data |
| C-22.6 | (Windows only) Manage Extensions | — | — | Partial | :594 extra |

### C-23 Add-extension "+" tile
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-23.1 | Open Web Store / Load Unpacked Extension… / Install from ID / URL… | — | M/UI/BrowserControls.swift:205-209 | Done | the "+" tile opens Open Web Store / Load Unpacked / Install from ID / URL… (App.tsx `addExtension`) |

### C-24 Site-permission value menu
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-24.1 | Allow / Block / Ask (default) | per permission | M/UI/BrowserControls.swift:410-414 | Done | W/PageControls.tsx:119-123 (`<select>` Allowed/Blocked/Ask) |

### C-25 Little Melon "Open in Space" (⌘⇧O)
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-25.1 | Disabled header "Open in Space", then each Space (keys 1–9) | — | M/UI/LittleArc.swift:217-239 | Missing | D/little_melon.cc:52 only "Open as tab" |

### C-26 Task Manager rows
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-26.1 | Show Tab | row has a tab | M/UI/TaskManagerWindow.swift:136-139 | Partial | Chrome's Task Manager: double-click activates, no menu |
| C-26.2 | End Process | can end | :140 | Done | Chrome "End process" |

### C-27 File picker rows
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-27.1 | Open Folder / Open File | — | M/UI/FilePicker.swift:236 | Done | W/FilePicker.tsx rowMenu |
| C-27.2 | Rename… | — | :237 | Done | W/FilePicker.tsx rowMenu |
| C-27.3 | Move… | — | :238 | Done | W/FilePicker.tsx rowMenu |
| C-27.4 | sep, Delete (destructive) | — | :239-240 | Done | W/FilePicker.tsx rowMenu |

### C-28 Settings ▸ Shortcuts row
| # | Item | Condition | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| C-28.1 | Reset Shortcut to Default | customised | M/UI/ShortcutsSettings.swift:119 | Done | W/SettingsPanel.tsx ShortcutsPane row menu |
| C-28.2 | Remove Shortcut | has combo | :120 | Done | same |
| C-28.3 | Remove Conflicting Shortcut | conflicts | :121-123 | Done | same |

### C-29 macOS-only
| # | Item | Condition | Mac ref | Win status | Why |
|---|---|---|---|---|---|
| C-29.1 | LegacyControlsMenu (Back/Forward/Reload, Screenshot…, Share…, Zoom, Developer Tools) | macOS < 15.4 | M/UI/BrowserControls.swift:828-860 | N/A | old-macOS fallback |

On macOS the archive rows, now-playing card, command bar, agents panel and start page have **no** context menus.

## 4. Dialogs, sheets, popovers, panels, cards, banners, HUDs

Paths: Mac relative to `macos/Sources/Melon/`; `App` = `apps/shell-ui/src/App.tsx`, `Sidebar` = `apps/shell-ui/src/Sidebar.tsx`;
engine paths relative to `engine/overlay/melon/`. Every Windows overlay is drawn by the one shell WebUI raised over the
pages (`overlay.set` + backdrop blur); macOS uses child windows/panels with Liquid Glass. Mac test recipe: isolated copy
(see top) plus the flag in the "Mac test" column. Settings panes and Space editor fields are in §5 and §6.

| # | Surface | Contents / fields / buttons | How opened | Mac test flag / steps | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|---|---|
| D-1 | Command bar | Glass panel, search field (muted prompt, no placeholder). Engine chip "Search ‹engine›" + "Tab" (tab-to-search). Sections: tab rows ("Switch to Tab"), history, suggestions, Go/URL row, "Peek ‹q›" (hint "Little Melon"), Ask row (sparkles), commands, tools. Footer "esc Close" | ⌘T / ⌘L / click address; New Tab; current-tab mode | `--melon-debug commandbar`; `--melon-test-cmdbar` (+`MELON_TEST_QUERIES`, `MELON_SHOT_PATH`) | UI/CommandBar.swift:263,343,523,533,607,686 | Partial | glass, rows, sections, hints, tab-to-search hint + chip with Melon's engines (keywordEngines.ts); no history/suggestion rows (needs engine data) |
| D-2 | Tab switcher (⌃Tab MRU) | Floating card of thumbnails + favicon + title; hold ⌃, Tab steps, release commits; click/Esc/arrows | ⌃Tab | `--melon-test-switcher` | UI/TabSwitcher.swift:8,123,157 | Done | App:649 (`page.thumbnail`); `switcher.ps1` |
| D-3 | Downloads popover | In-window panel (width 384, veil 0.58): "Downloads" + "Clear"; rows with thumbnail, progress, pause/resume/cancel/retry, reveal; footer "Show All in Finder"; empty "No downloads yet" / "Files you download appear here."; row menu; drag-out; keyboard | Downloads button | `--melon-test-downloads <dir>` [`-menu <row>`, `-ql <row>`, `-out <file>`] | UI/DownloadsPopover.swift:11,30,56,84,114,209,234,621 | Done | Downloads.tsx: glass panel, Clear, folder, ring badge, keys, empty state, Show All |
| D-4 | Download arrival toast + pulse | Card drops under the downloads button; click opens list; button pulses | Download starts | `--melon-test-downloads` | UI/DownloadArrival.swift:11,98,208; UI/DownloadsPopover.swift:803 | Done | verified in code: DownloadArrival.tsx (fly, card, button .arrived pulse) |
| D-5 | Quick Look preview | QLPreviewPanel | Space on a row | `--melon-test-downloads-ql <row>` | UI/DownloadsPopover.swift:754 | N/A | macOS Quick Look |
| D-6 | Archive popover | "Archive" + "Clear"; "Search archived tabs"; rows reopen | "Archived Tabs…" | age tabs (Settings archive hours) | UI/ArchivePopover.swift:5,15,29,37 | Done | App:611 / Archive.tsx:23 (check title wording "Archived tabs" vs "Archive") |
| D-7 | Page controls popover (web) | Share, Screenshot, Record, Cast… (when available), DevTools; EXTENSIONS strip + "Manage"; Zoom −/%/+, View Source, Print; "Site permissions" (Allow / Block / Ask (default)); "Block ads and trackers"; security line; More menu (C-22) | Sliders button | `--melon-test-perm-list <page>` | UI/BrowserControls.swift:9,68,102,133,161-166,345,427 | Partial | App:564 / PageControls.tsx:41. Record opens the record chooser and turns into a red Stop while recording; Cast… opens Chrome's Cast picker (capture.cast). Missing: Block-ads row, Load Unpacked…/Install from ID |
| D-8 | Tool controls popover | Zoom, record, tool items | Sliders on a tool tab | `--melon-open-tool <kind>` | UI/ContentTopBar.swift:461,492,558 | Partial | Same PageControls with web items disabled; Record works on a tool tab too |
| D-9 | Now-playing card | Last audible off-screen tab: title (jumps), prev / play-pause / next, dismiss | Audio off screen | `--melon-test-batch2` (+`MELON_TEST_PORT`) | UI/NowPlayingCard.swift:6; UI/SidebarView.swift:214; Browser/MediaController.swift:26 | Done | Sidebar:486 (`page.media`); `audio.ps1`. Look differs (W-46) |
| D-10 | Permission request banner | "‹host› wants to ‹label›" + Block / Allow | Page requests a permission | `--melon-test-perm <page>` (+`MELON_TEST_OUT`) | UI/PermissionPrompt.swift:157,227,239-249 | Done | banner on top of page controls, auto-opens (PageControls.tsx, permissions.ts) |
| D-11 | "Notifications are off for Melon" alert | Open System Settings / Not Now | Allowed notifications while OS blocks Melon | — | UI/PermissionPrompt.swift:133-137 | Done | Windows: ToastEnabled check after allowing notifications, "Open Settings" -> ms-settings:notifications (Prompts.tsx, shell_view.cc os.notifications) |
| D-12 | JS alert / confirm / prompt | "“‹host›” says:" + message (+ field); OK / Cancel | `alert()` etc. | `--melon-open <url>` | E: embedder/melon_engine.mm:4120-4180 | Done | Chrome tab-modal dialog; `alert.ps1`. Styling is Chrome's |
| D-13 | HTTP auth (401) | Username/password alert | Auth page | open an auth URL | embedder/melon_engine.mm:5048 | Partial | Chrome's login handler; unverified |
| D-14 | Leave site? / Reload site? | "Changes you made on ‹host› may not be saved." Leave/Reload, Stay. On quit the asking page is brought forward first; POST reload asks | Close/quit with beforeunload; POST reload | `--melon-test-leave-site`; `--melon-test-memory-relief` + `MELON_TEST_POST=1` | embedder/melon_engine.mm:4184-4206; Browser/PageClose.swift | Done | Chrome dialog on tab close; quit sequence missing (`quit.ps1` checks exit only) |
| D-15 | Close-timeout alert | "“‹title›” isn’t responding": Close Anyway / Wait / Cancel | beforeunload times out | `--melon-test-close` | Browser/PageClose.swift:46-51 | Done | page.closeTimeout after 4 s without an answer (dialog showing resets it): Close Anyway / Wait / Cancel (Prompts.tsx, ShellView::WatchClosingPages) |
| D-16 | Page Unresponsive | "“‹title›” isn’t responding" / "This page isn’t responding": Exit Page / Wait | Renderer hang | `--melon-eval 'while(1){}'` | Browser/PageClose.swift:77-80; embedder/melon_engine.mm:4286 | Done | no hung-renderer handling |
| D-17 | Password save/update banner | Key icon, "Save password?"/"Update password?", "‹user› on ‹host›"; Save/Update, Not now, Never; ✕; Esc | Form submit | `--melon-test-pwbanner` | Browser/PasswordSaveBanner.swift:7,38-49 | Done | glass card 8 inside the page's top right (App.tsx `.prompt-card`); screen-verified on Windows (typed per character + Sign in click): "Save password?", user · host, Save / Not now / Never |
| D-18 | Autofill save prompts (PromptCard) | Card save ("Name on card", "Expiry month (MM)", "Expiry year (YYYY)"), IBAN ("Nickname (optional)"), address save/update | Autofill offer | `--melon-test-autofill card`; submit a card form | Browser/AutofillPrompts.swift:8,26-57; Browser/PromptCard.swift:6 | Done | Chrome autofill controllers behind a native card: embedder/melon_autofill_ui_desktop.cc -> autofill.prompt -> Prompts.tsx AutofillCard (needs a live card form to exercise; `--melon-test-prompts=card|iban|address`) |
| D-19 | Translate offer card + opt-in | "Translate this page?" … Translate / Not Now (20 s); first-use "Translate pages with Google Translate?" | Foreign page | `--melon-test-batch2` | Browser/PageTranslator.swift:88,117 | Missing | Windows has no Google Translate pipeline (PageTranslator is Swift); Chrome translate bubble is a stub |
| D-20 | Install web app card | "Install ‹name›?" host, "It will be added to Web Apps in this Space and open in its own tab." Install / Cancel; error "Couldn't install app" | Install Page as App | PWA page | Browser/WebApps.swift:31,43 | Done | verified in code: App.tsx appAsk card (webapp.prompt/decide) |
| D-21 | macOS AutoFill overlay | Invisible native field → macOS AutoFill panel | Focus web field | `--melon-test-autofill password\|code\|card` | Browser/WebAutoFill.swift:234; Browser/AutoFillOverlay.swift:8 | N/A | no Windows system web autofill |
| D-22 | iCloud Passwords alert | "Turn Off iCloud Passwords?" | iCloud ext blocks saving | install the extension | Browser/ICloudPasswordsGuard.swift:53 | N/A | Apple-only |
| D-23 | Extension action button + popup | Toolbar icons; popup in a pinned popover; menu Options / Remove | Click icon | `--melon-loadext <dir>`; `--melon-install <id>` | UI/ExtensionsUI.swift:10,65,93-94; UI/ExtensionPopupWindow.swift:10 | Done | extension_actions.cc:170 bubble; `extension.ps1`. Popup radius/glass not matched |
| D-24 | Extensions manage popover | "Extensions" list; empty "No extensions loaded" + "“Load” an unpacked extension folder (with manifest.json)."; Options / Remove | Manage | `--melon-loadext <dir>` | UI/ExtensionsUI.swift:172-220 | Partial | opens chrome://extensions |
| D-25 | Install from ID / URL prompt | "Install Extension" / "Install from Chrome Web Store" field; Install / Cancel; "Load Unpacked Extension…" folder panel | Controls ▸ More | `--melon-install <id\|url>` | UI/BrowserControls.swift:326-336; UI/ExtensionsUI.swift:233-244 | Done | Install from ID / URL…: Prompts.tsx dialog -> extension.install -> CRX download + CrxInstaller (extension_actions.cc InstallFromWebStore); Load Unpacked existed |
| D-26 | Extension installed review / error | "“‹name›” was added to Melon": Keep / Remove; "Couldn't install extension": OK | After a Web Store install | `--melon-install <id>` | Browser/WebExtensions.swift:52-56,86-102 | Done | Keep / Remove review with permission warnings, and "Couldn't install extension" (Prompts.tsx) |
| D-27 | Extension options window | Standalone window | Options | `--melon-loadext` | Browser/WebExtensions.swift:444 | Done | The Mac opens the options page as a tab too (WebExtensions.swift:262; its ExtensionOptionsWindow is unused); Windows: Options in the button's menu opens chrome-extension://…/options.html as a tab (verified with the test extension) |
| D-28 | Extension side panel | Side-panel window docked over the main window | action / `chrome.sidePanel` | `--melon-test-batch2` | UI/SidePanelWindow.swift:7,28; UI/ExtensionsUI.swift:98 | Done | extension_actions.cc SidePanelView (380 wide, 34 header: name + close, #1a1b1e) docked right under the title strip (the window buttons are on the right here); chrome.sidePanel.open, setPanelBehavior openPanelOnActionClick, the button menu's Open/Close Side Panel; verified with a test extension |
| D-29 | Device chooser panel | Glass chooser for Bluetooth/USB/HID/Serial | `requestDevice` | WebUSB/WebHID page | UI/ChooserPanel.swift:10,64; embedder/melon_device_chooser.mm | Done | shell/device_chooser.cc: Chrome's own ChooserDialogView as a window-modal dialog over the shell window (the bubble needs a Browser's toolbar); WebUSB, WebHID, Serial verified; Bluetooth not testable on the VM (no adapter) |
| D-30 | Share picker | Share sheet for `navigator.share` / Share… | Page share / menu | `navigator.share` page | UI/BrowserControls.swift:848 | Partial | Windows "Share" copies the URL; needs DataTransferManager |
| D-31 | Color picker | Native colour panel | `<input type=color>` | `--melon-test-color` | MainWindowController.swift:1745 | Partial | Chrome's Windows chooser; unverified |
| D-32 | Upload / save file dialog | System open/save panel | file input, Save As | file-input page | embedder/melon_engine.mm:4315 | Partial | Chrome SelectFileDialog; unverified |
| D-33 | Melon file picker (tools) | Floating browser of the Space folder: "Find a file", New Folder, "Open in a Files tab", Rename…/Move…/Delete, "Delete “x”?" | ⌘O / editor open | `--melon-open-tool files` | UI/FilePicker.swift:10,57,131-152,237-240,323 | Done | FilePicker.tsx, compared (compare/agents/03-picker.png); Move…/New Folder/Delete ask in a sheet inside the card (the Mac's alerts) |
| D-34 | Find bar | At the page's corner: "Find on page", count, prev/next, close | ⌘F | `--melon-debug find` | UI/FindController.swift:7,70,87 | Done | App:623 / FindBar.tsx; `find.ps1` |
| D-35 | Little Melon (peek window) | Floating page + side rail: Close (Esc), Open as Tab, Open in Split View, Copy Link (✓ when copied); stays across popovers; closes when another window is chosen | ⇧/⌥-click; pinned cross-site; Peek row | `--melon-test-littlearc <url>`; `--melon-test-peek-keep`; `--melon-test-pinned-link`; `--melon-test-open-blank` | UI/LittleArc.swift:9,39,330,342-346 | Done | little_melon.cc:52-55 ("Open as tab", "Close"); missing Split View, Copy Link, glass rail, focus rules; `peek.ps1` |
| D-36 | Quick Ask panel | Answer window; header: Move to Little Melon, Open in Split View, Expand to Tab, Close (Esc) | Ask row in command bar | type a question in ⌘T | UI/QuickAsk.swift:10,29,251-269 | Done | Ask opens the provider in Little Melon (CommandBar.tsx:77); no header |
| D-37 | Screenshot capture chooser | "Take Screenshot": viewport / full page / region / window | Controls ▸ Screenshot / ⇧⌘S | Controls ▸ Screenshot | UI/CaptureChooserUI.swift:6,13,39; Browser/ScreenshotCapture.swift:35 | Done | Capture.tsx CaptureChooser (Visible · Window · Full Page · Region · Element, 560 wide, 18 % above centre, Esc / click outside); shell/capture.cc takes each mode (viewport CopyFromSurface, full page + element via CDP Page.captureScreenshot, window = the window as on screen); compare/capture/sbs-chooser.png |
| D-38 | Region select overlay | Full-screen crosshair | Chooser ▸ Region | via chooser | UI/CaptureChooserUI.swift:157 | Done | Capture.tsx RegionSelect: window dims 45 %, page 28 %, selection clear with 1.5 white border, size badge, hint pill, 32×32 minimum, Esc; compare/capture/sbs-region-drag.png |
| D-39 | Screenshot Studio | Editor for the shot/clip (crop, annotate, background, export) | After capture | capture from Controls | UI/ScreenshotStudio.swift:9,19,27,45 | Done | melon://screenshot opens in Little Melon with the tab's Space context (Capture::OpenStudio → ShellView::PeekAt); compare/capture/sbs-studio.png |
| D-40 | Record chooser | "Record Screen": sources, "Include camera", Camera / Microphone pickers | Controls ▸ Record | Controls ▸ Record | UI/CaptureChooserUI.swift:67-127 | Done | "Record Screen" (Tab · Window · Full Screen) and "Include camera" (remembered) with the live 58 pt round preview and the Camera / Microphone menus ("No microphone"), as the Mac; compare/capture/sbs-record-camera.png; "Record system audio" switch above the camera row (remembered, `melon.record.systemAudio`; verified at 200 % in `record-audio-probe.ps1`, the switch turns blue) |
| D-41 | Recording HUD | Pulsing red dot, timer, "Stop" | While recording | start a recording | UI/RecordingHUD.swift:10,47,62 | Done | shell/capture_hud.cc: always-on-top pill at the top centre of the screen (black 85 %, pulsing red dot, m:ss, Stop), left out of recordings (WDA_EXCLUDEFROMCAPTURE); Mac truncates its "Stop" label to "…", Windows shows it; compare/capture/sbs-hud.png |
| D-42 | Recording error alert | "Screen Recording" + message, OK | Failure / no permission | deny permission | UI/RecordingController.swift:184-190 | Done | Native warning box "Screen Recording" + message + OK (Capture::ShowError); test with MELON_TEST_RECORD_FAIL=<why>; compare/capture/win-e1-error.png |
| D-43 | Hold-⌘Q-to-quit HUD | "Hold ⌘Q to Quit" | ⌘Q tap (Warn on) | `--melon-test-quithud` | UI/QuitConfirm.swift:7,42,95 | Missing | Windows needs Ctrl+Shift+Q hold |
| D-44 | Onboarding guide | 7 steps: welcome (Get Started) → tour (Continue) → terms ("Agree and Continue", checkbox) → privacy (statistics + crash reports) → importing (Import / Skip / Importing… / Continue) → account ("Continue without syncing") → ready (Start Browsing). Step dots, dithered backdrop | First run | `--melon-onboarding`, `--melon-onboarding-step <welcome\|tour\|terms\|privacy\|importing\|account\|ready>`, `--melon-test-onboarding-import`; `MELON_SKIP_ONBOARDING=1` skips | UI/Onboarding.swift:9,133-160,275-330,415-743 | Done | Onboarding.tsx: all 7 steps; the privacy step ("Help make Melon better": statistics + crash reports switches) and the account step when the build has Melon Cloud, as macOS; `--melon-onboarding-step <step>` read from the launch flags (window.melonLaunch / melon:launch) |
| D-45 | Day-one check-in | "A day with Melon" rating, "WHAT WOULD MAKE MELON BETTER?", "Email (optional, so we can write back)", send → "Thank you" / "Done" | A day after first launch | `--melon-test-checkin` | UI/DayOneCheckIn.swift:8,58,169-265 | Partial | CheckInDialog (Diagnostics.tsx), compared (compare/agents/05-checkin.png); sending sends via Core `cloud.feedback` (done, tested); live once the Windows build hands the Core its cloud configuration. (There is no rating on the Mac.) |
| D-46 | Import sheet | Browser tiles (Arc, Chrome, Safari…), "All N Profiles", step rows, Full Disk Access buttons, Done / Cancel, Arc Spaces | File ▸ Import / Settings / onboarding | `--melon-test-import <source>` [`-profile`, `-kinds`, `-legacy`] (+`MELON_IMPORT_HOME`) | UI/ImportSheet.swift:10,770-937,1031-1055 | Partial | Settings ▸ Import + onboarding; Arc Spaces (Core `spaces.importArc` reads StorableSidebar.json from %LOCALAPPDATA%\Packages\TheBrowserCompany.Arc_*\LocalCache\Local\Arc; shell makes Spaces with icon/colors, Favorites, pinned tabs + nested folders, Today, stable ids); Arc's bookmarks/history/passwords not read (Chrome importer doesn't know Arc); no Arc themes→backgrounds or per-profile Melon profiles |
| D-47 | Settings dialog (container) | Nav tiles: General, Appearance, Spaces, Shortcuts, Account & Sync, Privacy, Import, Connections, Remote Access, Agents, About Melon, Advanced | ⌘, / menu / sidebar | `--melon-open-settings [--melon-settings-pane <pane>]`; `--melon-test-settings-spaces` | UI/SettingsDialog.swift:9,74,92 | Done | App:521 / SettingsPanel.tsx:30-42; no launch flag (`settings.ps1`) |
| D-48 | Space editor (container) | Sheet with live preview; fields in §6; Cancel / Save | New Space…, Edit Space…, Settings ▸ Spaces | `--melon-edit-space [--melon-edit-space-icon <emoji>]`; `--melon-test-line-select` | UI/SpaceEditor.swift:92,98,266 | Partial | SpaceEditor.tsx being rebuilt (uncommitted); `space.ps1` |
| D-49 | Space editor discard confirm | Alert on closing with unsaved changes | Close an edited editor | `--melon-edit-space`, edit, Esc | UI/SpaceEditor.swift:110-117 | Done | Mac nudges the editor on an outside click (SpaceEditor.swift:234-244); Windows does the same (nudgeEditor) |
| D-50 | New Profile prompt | "New Profile" name field; Create / Cancel | Editor ▸ Profile ▸ New Profile… | `--melon-edit-space` | UI/SpaceEditor.swift:493,518-524 | Missing | WIP profile menu has Default / others / Own profile, no New Profile… |
| D-51 | Delete Space dialog | "Delete “‹name›”?": notes deleted, tabs that close, what stays; Delete / Cancel (Esc) | Space menu / Settings | `--melon-test-delete-space` | UI/SpaceDeleteDialog.swift:8,28-45 | Partial | Inline confirm in Settings ▸ Spaces (SettingsPanel.tsx:528); the editor's "Delete Space" deletes without confirming |
| D-52 | Local folder dialog | FolderBrowser: clickable path bar, places, "Go Home", "Choose in Finder…" | Editor ▸ Location ▸ Folder on This Mac… | `--melon-edit-space` → Location | UI/SpaceLocationDialogs.swift:129,295,406,425 | Partial | `LocalFolderDialog` in the WIP editor (SpaceEditor.tsx:904, "Project Folder"); verify against Mac |
| D-53 | Remote server dialog | Host list popover (search focused), "Edit SSH Config…", folder on the server | Editor ▸ Location ▸ Remote Server (SSH)… | `--melon-edit-space` → Location | UI/SpaceLocationDialogs.swift:448,466; UI/SpaceEditor.swift:865-869 | Partial | `RemoteServerDialog` in the WIP editor (SpaceEditor.tsx:957); no SSH host discovery |
| D-54 | Remote host setup flow | Check → trust host key ("Trust and Connect"), password sign-in ("Forget Password"), "Try Again", "Check Again", "Edit SSH Config…" | Adding an SSH server | fake-ssh recipe (remote-ssh-spaces memory) | UI/RemoteHostSetup.swift:15,143-416 | Done | Space editor ▸ Remote Server (SSH)… (RemoteHostSetup.tsx): check → host key fingerprints "Trust and Connect" / changed-key warning, password "Sign In"/"Add Key" (+ "Also add this PC's key"), key-only "Copy This PC's Public Key", "Check Again" / "Forget Password" / "Try Again", "Edit SSH Config…" (notepad). No "Remember in Keychain" (needs a Credential Manager store); the folder browser can't list a Windows SSH host (POSIX `ls`); `remote.ps1` |
| D-55 | SSH password prompt | Secure field + attempt/reason; Sign In / Cancel; remember | Core asks for a password | fake-ssh recipe | UI/SshPasswordPrompt.swift:8,16-32 | Partial | NSAlert-style prompt from `ssh.passwordRequest` (RemoteApprovals.tsx SshPasswordDialog): "Sign in to X" / "That password wasn't accepted" + reason, secure field, Cancel / Sign In; Windows askpass (.cmd → node) in sshAuth.ts. No "remember" (no Credential Manager store yet) |
| D-56 | Connections window | Servers, "Connect over SSH", "Pair", identity, tunnel state; "Pair a device…" invite ("Copy link", "Done"); devices; service Install/Restart/Uninstall; Revoke confirm | Settings ▸ Connections ▸ Open… | `--melon-test-connections` | UI/ConnectionsSettings.swift:9,21-359 | Partial | inline in Settings (Connections.tsx:110-216); see S-82…S-96; `connections.ps1` |
| D-57 | Pairing approval panel | Floating card with matching words, "Approve only if the new device shows these same words." Decline / Approve | Device asks to pair | pair from a second Melon | UI/RemoteApprovals.swift:12,168-211; UI/ConnectionsSettings.swift:339-359 | Done | In-window floating card top-right (ApprovalStack): "X wants to use this PC", words box, Terminal / Agents scopes, "Limited to N Spaces", Decline / Approve, Decide later, expiry |
| D-58 | Space grant approval | Approve/revoke a phone's Space grant | Mobile requests a Space | Melon Mobile recipe | UI/RemoteApprovals.swift:246-255; Cloud/CloudSync.swift:1716 | Missing | the Core has no `/v1/grants` (CLOUD-CORE.md "Not covered"): nothing to approve yet |
| D-59 | Agent approval panels | Floating approval for agent actions | Agent needs approval, tab hidden | agent in "Ask first" | UI/AgentsSettings.swift:220 | Done | MCP client pairing card (agentMcp.pairing): "X wants to manage Melon's agents", access picker, Decline / Allow (ApprovalStack McpCard) |
| D-60 | Remote access prep card | macOS privacy prep before serving | Enabling Remote Access | Settings ▸ Remote Access | UI/MacPrivacy.swift:554-651 | N/A | macOS TCC |
| D-61 | Recovery key dialog | 24 words (copy hidden from clipboard history; save as text); Remind Me Later / Later / Cancel | Key setup / reminder / New Recovery Key… | Settings ▸ Account (local melon-cloud) | UI/VaultViews.swift:10,30,50-107,362 | Partial | words inline (Account.tsx:198); no dialog/save/reminder |
| D-62 | Recovery entry | Words field; "Lost your key too?", Cancel, Continue | New device joins vault | Settings ▸ Account | UI/VaultViews.swift:187-223 | Partial | inline "Or type your recovery words" (Account.tsx:225) |
| D-63 | Reset sync | Warning; Cancel / "Reset Sync" | "Lost your key too?" | from D-62 | UI/VaultViews.swift:250-277 | Done | verified in code: Account.tsx Reset Sync confirm |
| D-64 | Vault waiting card / approval | "Use Recovery Key…" / "Later"; approval panel on the key holder | New device needs key | two-device recipe (sync-e2e-vault memory) | UI/VaultViews.swift:301-333; Cloud/CloudVault.swift:606,896 | Done | verified in code: Account.tsx waiting card / Use Recovery Key / words |
| D-65 | Report a Problem window | Kind, description, screenshot preview, upload bar, copyable report number; Cancel / Send → Done | Help ▸ Report a Problem…; Settings ▸ Privacy "Report…" | `--melon-open-feedback form\|sending\|sent` | Diagnostics/FeedbackWindow.swift:7,22,54,117-331 | Partial | FeedbackDialog (Diagnostics.tsx), compared (compare/agents/04-feedback-*.png); picture = the active tab's thumbnail; sending sends via Core `cloud.feedback` (done, tested); live once the Windows build hands the Core its cloud configuration |
| D-66 | Crash notice row | "Melon quit unexpectedly", "Send Report"/"Sending…", ✕ "Don't send" | Launch after a crash | pending crash in isolated MELON_HOME | UI/SidebarView.swift:1411-1436 | Done | CrashNoticeRow built (compare/agents/w-shot-02-notices.png); needs the native `app.crashed` event |
| D-67 | Task Manager | Tabs/processes with memory/CPU; "Show Tab", "End Process" | Window ▸ Task Manager | `--melon-test-task-manager` | UI/TaskManagerWindow.swift:9,99-149,183 | Partial | Chrome's on Shift+Esc (shell_view.cc:836); no Show Tab |
| D-68 | Chrome WebUI window | Standalone window for chrome:// pages that can't be tabs | some chrome:// pages | open chrome://… | Browser/ChromeWebUIWindow.swift:8 | N/A | chrome:// pages are real tabs on Windows (`chromepages.ps1`) |
| D-69 | Hover tips (glass cards) | Beside sidebar rows/buttons (title + URL, tool names, shortcuts) | Hover | hover during a shot run | UI/HoverTip.swift:19,131,166 | Done | macOS uses system tooltips (.help) everywhere but the connection pill; Windows uses the native title tooltips the same way |
| D-70 | Connection hover card | LAN/tunnel/offline, latency, route | Hover remote pill | `--melon-test-conn-tip lan\|tunnel\|offline` | MainWindowController.swift:1513 | Done | RemotePill ConnectionTip: server, state, route/latency, retry, "Click for options"; glass card under the pill |
| D-71 | Remote status pill + menu | States ("Checking…", "Offline · retry in 5s"…); menu (C-10) | Remote Space | `--melon-test-sidebar-render <png>` | UI/SidebarView.swift:3888-3924 | Partial | Sidebar:273 toggle; no menu, no countdown |
| D-72 | Core status banner | "Starting Core…" when slow; failure row with restart | Core slow/crashed | kill the Core | UI/SidebarView.swift:3807-3818 | Partial | CoreStatusBanner built (compare/agents/w-shot-02/03-notices.png); needs the native `core.status` event + `core.retry` |
| D-73 | Update-ready sidebar row | "New Melon Version Available", help "Restart Melon to install the update" | Update staged | `--melon-test-update-quit`; Settings ▸ About | UI/SidebarView.swift:1385-1405; UI/UpdateSettings.swift:57 | Done | "New Melon Version Available" row with the Mac's help text (Sidebar.tsx update-ready) |
| D-74 | Cloud notice card | Announcements from melon.surf in the sidebar | Cloud message | local melon-cloud with a message | UI/CloudNoticeCard.swift:5; UI/SidebarView.swift:215 | Partial | CloudNoticeCard built (compare/agents/w-shot-02-notices.png); Core `cloud.messages` / `.event` done (signed-envelope check, tested); live once the Windows build hands the Core its cloud configuration and pinned key |
| D-75 | Space name bubble | Bubble with the Space name on switch / hover | Switch Space | `--melon-test-spacerow`; `--melon-test-spaces <n>` | UI/SidebarView.swift:1726 | Done | SpaceSwitcher.tsx sw-bubble (compare/sidebar-*.png) |
| D-76 | Scroll-to-tab arrow | Floating arrow when selected tab is off the list | Selected tab off screen | `--melon-test-sidebar-arrow` | UI/SidebarView.swift:1749 | Done | (compare/sidebar2/20-totab.png) |
| D-77 | Copy-link feedback | Link icon → checkmark + announcement | Copy Link (⇧⌘C, button) | press ⇧⌘C | UI/CopyLinkButton.swift:7,45 | Done | Toolbar.tsx Copy Link feedback |
| D-78 | Window scrim | Dimming veil behind dialogs (fade 0.18/0.12 s); click dismisses | Any dialog | any dialog flag | UI/WindowScrim.swift:7 | Done | `.scrim.dim` 24% for the command bar only, as the Mac; others undimmed click-catchers |
| D-79 | In-window panel | Panel anchored to its button, veil, height animation | Downloads, archive, controls | `--melon-test-downloads` | UI/InWindowPanel.swift:7,20,152 | Done | anchored like InWindowPanel (App.tsx anchorFor), veil glass, 0.14 s drop |
| D-80 | Agents panel/window | Pending agent approvals Allow / Deny; agent list | Window ▸ Agents | `--melon-test-badges` | UI/AgentsPanel.swift:7,142,207 | N/A | The Mac's AgentsWindow.show has no caller (no Window ▸ Agents item): agents open as the melon://agents tool tab on both |
| D-81 | Rename Tab prompt | "Rename Tab": "Leave it empty to use the page's title."; OK / Cancel | Tab menu ▸ Rename | `--melon-test-ctxmenu <out>` | UI/SidebarView.swift:1273,1296-1300 | Done | Inline rename with the focus ring (compare/sidebar2/10-rename.png); empty → page title |
| D-82 | Edit Pinned Page prompt | "Edit Pinned Page": title + URL; Save / Cancel | Pinned menu ▸ Edit | as above | UI/SidebarView.swift:1307-1318 | Done | verified in code: menus/EditPinned.tsx |
| D-83 | Rename Space prompt | "Rename Space" field | Space menu ▸ Rename | as above | UI/SidebarView.swift:1328 | Partial | via the editor only |
| D-84 | Rename Split View / Change Icon | Name field / icon choice | Split menu | `--melon-test-split-dnd` | UI/SidebarView.swift:1091-1103 | Done | verified in code: Sidebar.tsx splitEdit (rename / icon) |
| D-85 | Clear history confirm | "Clear all browsing history?" | History ▸ Clear | History menu | MainWindowController.swift:3494 | Done | goes to chrome://settings/clearBrowserData |
| D-86 | Discard unsaved editor changes | "Discard unsaved changes?" closing an editor tab | Close dirty editor tab | `--melon-open-tool editor`, edit, ⌘W | Browser/TabModel.swift:1002-1006 | Done | page.dirty (window.__melonDirty) -> "Discard unsaved changes?" (store.ts, Prompts.tsx, shell_view.cc) |
| D-87 | macOS privacy panes | Camera, mic, screen, files, automation, local network rows | Settings ▸ Privacy / prompts | Settings ▸ Privacy | UI/MacPrivacy.swift:26-518 | N/A | ms-settings links on Windows |
| D-88 | Web notification toasts | System notifications from sites | Site notification | `--melon-test-batch2` | Notifier.swift | Done | Chrome message center → Windows toast (`notify.ps1`) |

### 4.1 macOS `--melon-*` launch flags and Windows equivalents

Windows has only `--melon-home`, `--melon-core-dir`, `--melon-stock-ui`, `--material`
(core_process.cc:47,80; `engine/overlay/melon/desktop_shell/chrome/melon_desktop_delegate.cc:35,40`). The right column
names the closest `tooling/win/scenarios/*.ps1` (synthetic input, not a flag). Mac refs are MainWindowController.swift
unless noted.

| Flag | Purpose | Mac ref | Windows equivalent |
|---|---|---|---|
| `--melon-shot <png>` | Capture the window after launch | AppDelegate.swift:108 | none (drive.ps1 `Shot`) |
| `--melon-dump-ax` | Accessibility tree to stderr | UI/AccessibilityCommands.swift:46 | none |
| `--melon-open <url>` | Open a URL at launch | :120 | none |
| `--melon-install <id\|url>` | Install a Web Store extension | :139 | none |
| `--melon-eval <js>` / `--melon-eval-out` / `--melon-eval-delay` | Run JS in the active tab | :144-146 | none |
| `--melon-test-paste-plain <out>` | ⌘V vs ⇧⌘V paste | :156 | none |
| `--melon-test-autofill <kind>` | AutoFill picker | :204 | N/A |
| `--melon-test-ctxmenu <out>` + `--melon-test-ctxmenu-points` | Dump page context menus | :214-215 | `menu.ps1` / `page.ps1` |
| `--melon-clearexts` | Remove loaded extensions | :225 | none |
| `--melon-loadext <dir>` | Load an unpacked extension | :232 | none |
| `--melon-test-spacekeys` | Space shortcut keys | :240 | none |
| `--melon-test-sidebar-render <png>` | Remote pill + split drop hints | :244 | none |
| `--melon-test-spacerow` | Fill the Space switcher | :250 | none |
| `--melon-test-reorder` | Tab reorder | :270 | `sidebar.ps1` / `pin.ps1` |
| `--melon-test-folder` | Folder render | :286 | `folders.ps1` |
| `--melon-test-pwbanner` | Password banner | :300 | `password.ps1` |
| `--melon-test-grid` | A B / C B grid | :308 | `split.ps1` |
| `--melon-test-switcher` | ⌃Tab switcher | :347 | `switcher.ps1` |
| `--melon-test-resize` | CPU while resizing | :370 | `windowstate.ps1` (partial) |
| `--melon-test-reveal` | Reveal off-screen/folder/other-Space tab | :420 | none |
| `--melon-test-tool-restore` | Tool tab restore | :459 | none |
| `--melon-test-memory-relief` | Memory relief (+`MELON_TEST_POST`) | :500 | none |
| `--melon-test-csp <folder>` | Mini-app CSP and page context | :534 | `tools.ps1` (partial) |
| `--melon-test-readme <folder> <out>` | README captures | :561 | none |
| `--melon-test-agent-move <folder>` | Agent moved between Spaces | :598 | none |
| `--melon-test-cmdbar` | Command bar queries | :639 | `bar.ps1` |
| `--melon-test-close-asleep` | Close when next tab is asleep | :665 | none |
| `--melon-test-sidebar-arrow` | Scroll-to-tab arrow | :685 | none |
| `--melon-test-close-mru` | MRU tab takes over on close | :710 | none |
| `--melon-test-peek-keep` | Little Melon → tab keeps the live page | :728 | `peek.ps1` (partial) |
| `--melon-test-line-select` | Selection keys in the Space editor | :751 | none |
| `--melon-test-close` | Close flow | :783 | `quit.ps1` (exit only) |
| `--melon-test-batch2` | Links, downloads, notifications, blocking, side panel, PiP, translate | :788 | `download.ps1`, `notify.ps1` (partial) |
| `--melon-test-spaces [n]` | Space switching / n Spaces | :794,1428 | `space.ps1`, `profiles.ps1` |
| `--melon-test-split-dnd` | Split DnD into Pinned/folders | :797 | `dnd.ps1` |
| `--melon-test-multi-select` | Multi-select move | :799 | none |
| `--melon-test-vsplit` | Vertical split spacing | :801 | `split.ps1` |
| `--melon-test-splits` | One split of each kind | :812 | `split.ps1` |
| `--melon-test-littlearc <url>` | Open Little Melon | :834 | `peek.ps1` |
| `--melon-demo` | Demo Space with favorites | :841 | none (compare*.ps1 build their own) |
| `--melon-lab <hex>` | Design-review content | :902 | none |
| `--melon-split [3\|v\|3v]` | Split layouts | :919 | none |
| `--melon-test-tools <list>` | Tools side by side | :931 | `tools.ps1` |
| `--melon-test-lifecycle` | Discard/reload lifecycle | :946 | none |
| `--melon-test-switch` | Switch tabs every 2 s | :948 | none |
| `--melon-test-perm <page>` | Permission banner states | :967 | `page.ps1` |
| `--melon-test-perm-list <page>` | Per-site rows | :994 | none |
| `--melon-test-favicons <urls>` | Favicon fetch | :1018 | `sites.ps1` (partial) |
| `--melon-test-tabcycle` | ⌃Tab cycling | :1045 | `switcher.ps1` |
| `--melon-test-private <url>` | Private window isolation | :1063 | none |
| `--melon-selftest` | Model self-test | :1071 | none |
| `--melon-debug commandbar\|find` | Auto-open an overlay | :1075 | `bar.ps1`, `find.ps1` |
| `--melon-test-downloads <dir>` (+`-menu`, `-ql`, `-out`) | Downloads states | :1276-1285 | `download.ps1` |
| `--melon-open-tool <kind>` | Open a tool | :1290 | `tools.ps1` |
| `--melon-test-term-timing <folder>` | Terminal start timing | :1295 | none |
| `--melon-test-devtools` | Docked DevTools | :1333 | `devtools.ps1` |
| `--melon-test-open-blank` | `window.open` blank → Little Melon | :1353 | none |
| `--melon-test-editor-files <folder>` | Editor → Files in place | :1370 | `editor.ps1` (partial) |
| `--melon-test-badges` | Agent badge states | :1394 | none |
| `--melon-test-open-here` | History row opens here | :1441 | none |
| `--melon-test-new-window` | File ▸ New Window | :1463 | none |
| `--melon-test-history-newtab <a> <b>` | Back with middle-click | :1490 | none |
| `--melon-test-conn-tip <kind>` | Connection hover card | :1513 | none |
| `--melon-test-titlebar-dblclick <pts>` | Title-bar double-click | :1529 | `windowstate.ps1` |
| `--melon-test-synced-bg <a> <b> <x>` | Synced background tab not loaded | :1563 | none |
| `--melon-test-leave-site` | Leave site? on quit | :1589 | none |
| `--melon-test-connections` | Connections window samples | :1623 | `connections.ps1` |
| `--melon-test-settings-spaces` | Settings ▸ Spaces → editor | :1654 | `settings.ps1` |
| `--melon-test-git-repo <f> <repo> <file>` | Git outside the Space | :1671 | none |
| `--melon-test-page-context <folder>` | Tool page context | :1699 | none |
| `--melon-test-pinned-link` | Pinned cross-site link → Little Melon | :1728 | none |
| `--melon-test-color` | Colour input picker | :1745 | none |
| `--melon-test-devtools-pinned` | DevTools survives pinned reload | :1763 | none |
| `--melon-test-task-manager` | Task Manager list | :1785 | none |
| `--melon-test-delete-space` | Delete Space dialog | :1799 | none |
| `--melon-open-settings` [+`--melon-settings-pane <pane>`] | Settings at a pane | :1846-1847 | `settings.ps1` |
| `--melon-open-feedback form\|sending\|sent` | Report a Problem states | :1854 | none (feature missing) |
| `--melon-edit-space` [+`--melon-edit-space-icon <emoji>`] | Space editor | :1859; UI/SpaceEditor.swift:450 | `space.ps1` |
| `--melon-test-peek` | Floating sidebar reveal | :1873 | none |
| `--melon-test-fullscreen` | Full-screen title bar | :1880 | none |
| `--melon-test-video-fullscreen` | Page full screen | :1885 | none |
| `--melon-test-quithud` | Hold-⌘Q HUD | :1889 | none (feature missing) |
| `--melon-test-import <source>` (+`-profile`, `-kinds`, `-legacy`) | Import run | :1892; UI/ImportSheet.swift:41,50,83 | `import.ps1` |
| `--melon-test-out <file>` / `--melon-test-shot <png>` | spacekeys test output | :2466,2508 | none |
| `--melon-onboarding` / `--melon-onboarding-step <step>` | Force guide / start at a step | UI/Onboarding.swift:20,154 | `onboarding.ps1` / `onboarding2.ps1` |
| `--melon-test-onboarding-import` | Press Import in the guide | UI/Onboarding.swift:157 | none |
| `--melon-test-checkin` | Day-one check-in | UI/DayOneCheckIn.swift:25 | none (feature missing) |
| `--melon-test-update-quit` | Quit once an update is staged | Update/Updater.swift:338 | `update.ps1` / `tooling/win/update-e2e.sh` |

Recommendation (part of Batch 0): give Windows the open/show hooks first — `--melon-open <url>`, `--melon-shot`,
`--melon-open-settings`/`--melon-settings-pane`, `--melon-edit-space`, `--melon-debug commandbar|find`,
`--melon-onboarding-step`, `--melon-test-pwbanner`, `--melon-test-downloads`, `--melon-test-switcher`,
`--melon-test-littlearc`, `--melon-open-feedback`, `--melon-test-quithud` — so each surface can be captured without click coordinates.

## 5. Settings

Prefixes: `M/` = `macos/Sources/Melon/`, `W/` = `apps/shell-ui/src/`. Windows settings are kept in localStorage
`melon.shell.settings` (`W/settings.ts:96`); Chromium prefs (Memory Saver, suggestions) go through `prefs.get/set` (settings_prefs.cc).

### 5.0 Dialog frame
| # | Row / control | Options / default / pref key | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-1 | Settings dialog 820×600, r16, 1px white/8% stroke; 210pt nav with app icon (26) + "Settings"; 12 panes with tinted 22pt icon tiles; gaps after Shortcuts and Agents; version line at nav bottom; pane title 17 semibold; round × close (Esc). Pane change 0.18s easeOut; content opacity + y 8, easeOut 0.2 | General, Appearance, Spaces, Shortcuts, Account & Sync, Privacy, Import, Connections, Remote Access, Agents, About Melon, Advanced | M/UI/SettingsDialog.swift:11-160 | Done | W/SettingsPanel.tsx:30-118; settings.css:7-80,175-185 |
| S-2 | Open: Melon ▸ Settings… ⌘, and sidebar menu. Flags `--melon-open-settings [--melon-settings-pane <general\|appearance\|spaces\|shortcuts\|account\|privacy\|importing\|connections\|remoteAccess\|agents\|about\|advanced>]` | — | M/MainWindowController.swift:1845-1851 | Partial | Ctrl+, and sidebar menu (W/App.tsx:226); no launch flag / initial pane |
| S-3 | Double-click a row title resets it | — | M/UI/DialogStyle.swift (`resetsOnDoubleClick`) | Done | W/settingsKit.tsx:273 |

### 5.1 General
| # | Row / control (verbatim) | Options / default / pref key | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-4 | Search ▸ "Search engine" (menu) | Google, Bing, DuckDuckGo, Brave; default Google; `searchEngine` | M/UI/SettingsDialog.swift:193-197 | Done | W/settings.ts ENGINES: Google, Bing, DuckDuckGo, Brave; Google default |
| S-5 | "Search suggestions" (switch), "Suggestions from X as you type. Never in private windows." | on; `searchSuggestions` | :198-202 | Done | :172-179 → Chromium pref |
| S-6 | "Ask questions with" (menu) | ChatGPT, Claude, Perplexity, divider, "Off (always search)"; ChatGPT; `askProvider` | :203-209 | Done | :180-182 |
| S-7 | Search footer "Type five or more words… Quick Ask window…" | — | :191 | Done | Mac wording ("…and Enter asks it…"); a question puts Quick Ask first in the command bar so Enter asks |
| S-8 | New tabs ▸ "Homepage" (field 220 wide, commits on Return/disappear), "melon://start is Melon's start page." | `melon://start`; `homepage` | :212-224 | Done | :185-199 |
| S-9 | Tabs ▸ "Archive tabs after" (menu) | 12 hours, 24 hours, 7 days, 30 days, Never; 168 h; `autoArchiveHours` | :228-232 | Done | :205-207 |
| S-10 | "Memory Saver" (switch, engine pref) | on | :233-238 | Done | :208-212 |
| S-11 | Tabs footer ("Pinned tabs and tabs in folders are never archived… History ▸ Archived Tabs…") | — | :226 | Done | W/SettingsPanel.tsx General ▸ Tabs footer, macOS text |
| S-12 | Browsing ▸ "Open links from other apps in Little Melon", "Off opens them as tabs." | on; `linksInLittleMelon` | :243-246 | Done | :217-219 disabled "Not available on Windows yet" |
| S-13 | "Picture in Picture when you switch tabs" | on; `autoPictureInPicture` | :247-250 | Done | Settings ▸ General (autoPictureInPicture) |
| S-14 | Default browser card: "Melon is your default browser" ✓ or "Make Melon the default browser" + "Make Default" / "Waiting…" | rechecked on activation | :273-303 | Done | :227-280 (`browser.default` / `browser.makeDefault`) |

### 5.2 Appearance
| # | Row / control | Options / default / pref key | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-15 | Layout ▸ "Address bar" (segmented, 310 wide) | Above page / In sidebar; top; `addressPlacement` | M/UI/SettingsDialog.swift:423; ChromeLook.swift:6-10 | Done | W/SettingsPanel.tsx:308-318 |
| S-16 | "In the sidebar" info row | "The field follows the focused pane. In a split, each pane keeps a small label, and a mini map in the field shows which pane it means." | :424-427 | Done | macOS text; the sidebar address field shows the split's mini map with the focused pane lit (Toolbar.tsx SplitFocusGlyph) — not yet screenshot-verified |
| S-17 | "Active tab" (segmented) | Soft / Solid; `tabPillStyle` | :428 | Done | :322-332 |
| S-18 | "Tab rows" (segmented) | Compact / Regular / Comfortable (32/40/46); `tabDensity` | :429; ChromeLook.swift:27-44 | Done | :333-344 (row heights see W-26) |
| S-19 | "Space switcher" (segmented) | Icons / Orbs; `spaceSwitcherStyle` | :430 | Done | :345-355 |
| S-20 | "Page margin" (slider + "N pt") | 3…18, 8; `cardInset` | :431,457-469 | Done | :356-358 |
| S-21 | "Page corners" (slider) | 0…22, 11; `cardRadius` | :432 | Done | :359-361 |
| S-22 | Layout footer "Each Space has its own color and background… Double-click a setting…" | — | :421 | Done | macOS text |
| S-23 | Split tabs: style picker with live previews | Hybrid / Mini-map / Rows / Grid card; `splitTabStyle` | :435-440; ChromeLook.swift:47-66 | Done | W/SplitGroup.tsx SplitStylePicker: previews on the default background (settings.look, the Mac's preview teal #3E9B8F; Glass = the Mac's no-wallpaper gradient), blue selection ring, dark ink on light tones |
| S-24 | Mini apps ▸ "Theme" (segmented) | Match / Dark / Light; `toolTheme` | :441-445 | Done | :372-387 |
| S-25 | "Reset Appearance to Defaults" | `Prefs.resetAppearance` | :446; SettingsWindow.swift:124 | Done | :401-405 |
| S-25a | (Windows only) Window ▸ Material (Acrylic / Mica / Mica Alt / Solid), "Space color" tint %, global "Grain" %; Split tabs ▸ "Show a header above each pane"; `settings.look` fallback (W/App.tsx:96) | — | — | Done | Kept only Appearance ▸ Layout "Glass material" (Acrylic / Mica / Mica Alt / Clear); tint, grain and pane-header rows removed |

### 5.3 Spaces
| # | Row / control | Options | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-26 | "Your Spaces" card: grip, 32pt r8 accent tile, name, "Current" capsule, detail (location · N tabs), 52pt rows; footer "Click a Space to edit…" | — | M/UI/SpacesSettings.swift:21-36,75-118 | Done | W/SettingsPanel.tsx:469-536 |
| S-27 | Drag to reorder live (min 4pt, 53pt step), saves on release | — | :46-70 | Done | W/SettingsPanel.tsx SpacesPane: pointer drag, rows move live (4pt threshold, 53pt step), reorder saved on release |
| S-28 | Move up / Move down | disabled at ends | :102-103 | Done | :543-548 |
| S-29 | "Switch to this Space" | not current | :104 | Done | :549-552 |
| S-30 | "Edit name, icon, colours and location" (pencil; row click) → editor over Settings | — | :105,167-170 | Done | :553-556 |
| S-31 | "Delete this Space" (disabled when one) → SpaceDeleteDialog | — | :106,172-175 | Done | SpaceDeleteDialog.tsx: tabs that close, every note listed with its folder path (Core `spaces.noteTree`/`spaces.removeNotes`), "Files in X stay on this PC", synced-devices line, Cancel / "Delete Space (and Notes)", Esc cancels, Enter doesn't delete |
| S-32 | "New Space…" | — | :37-42 | Done | :580-584 |
| S-33 | Empty "No Spaces yet." | — | :24 | Done | :474 |

### 5.4 Shortcuts
| # | Row / control | Options | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-34 | Search "Search by name or keys (⌘N, cmd shift t)" + clear | title/group/keys | M/UI/ShortcutsSettings.swift:14-26 | Done | W/SettingsPanel.tsx:665-667 (Ctrl syntax) |
| S-35 | "Reset All" | — | :27 | Done | W/SettingsPanel.tsx ShortcutsPane + W/shortcutPrefs.ts |
| S-36 | "Customized" section first | — | :48-50 | Done | customized commands listed first |
| S-37 | Catalogue grouped Tabs / Windows / Spaces / Page / View / Melon / History / Developer (~45 commands + Go to Tab 1–9 + Go to Space 1–9) | per-command defaults | M/Browser/Shortcuts.swift:133-195 | Done | rendered from W/shortcuts.ts (macOS ids, titles, groups, order) |
| S-38 | Click to record ("Press the new keys. Esc cancels, Delete removes the shortcut.") | `shortcuts.v1` | :127-145 | Done | click records (Esc cancels, Delete/Backspace removes); saved in W/shortcutPrefs.ts, re-sent with keys.set (W/menus/useMenus.ts) |
| S-39 | "When a website uses these keys" | Prefer Melon / Prefer Websites / Use Both | :103-110; Shortcuts.swift:13-27 | Done | Prefer Melon / Prefer Websites / Use Both per command |
| S-40 | Row context menu (C-28) | — | :118-124 | Done | native menu via showMenu |
| S-41 | Red conflict mark "Also used by “X”. Click to see both." | — | :95-100 | Done | red mark, click filters to the keys |
| S-42 | Footer explaining priorities | — | :55-58 | Done | macOS text |

### 5.5 Account & Sync
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-43 | "Melon Cloud isn't part of this build" | M/UI/AccountSettings.swift:110-113 | Done | W/Account.tsx:108 |
| S-44 | Intro card "Your Spaces on every device" | :117-133 | Done | :126-135 |
| S-45 | Email "you@example.com" + "Email Me a Code" / "Sending…" | :20-32 | Done | W/Account.tsx AccountSignInForm |
| S-46 | "Enter the 6-digit code sent to X." digits-only (170 wide), auto-verify at 6; "Sign In" | :34-54 | Done | W/Account.tsx AccountSignInForm: digits only, max 6, signs in at 6 |
| S-47 | "Use another email" | :56 | Done | :164-166 |
| S-48 | Header: 38pt avatar, email, status (Syncing… / Synced <relative> / Offline… / Couldn't sync / vault states), "Sync Now" | :141-153,194-213 | Done | W/Account.tsx: macOS status texts (Synced <relative>, Sync is off, locked states) |
| S-49 | "Sync Spaces, tabs, history, extensions and passwords" (switch) | :155-157 | Done | :193-195 |
| S-50 | "End-to-end encrypted" + "New Recovery Key…" | M/UI/VaultViews.swift:360-363 | Done | New Recovery Key… → cloud.vault.newRecoveryKey.prepare/commit, dialog "Use New Key" |
| S-51 | "Save your recovery key" + "Show Key…" → 24-word grid (Remind Me Later / Later / Cancel) | VaultViews.swift:50-110,365-368 | Done | Show Key… → 24-word grid dialog (Copy, Save as Text…, "I saved these words", Remind Me Later / Later / Cancel) |
| S-52 | "<device> wants to sync": Decline / Approve | :371-377 | Done | :233-242 |
| S-53 | "Set up encrypted sync" + "Set Up…" | :380-383 | Done | Set Up… → recovery key dialog, cloud.vault.setup {saved}; checked against the Mac on a local melon-cloud (scenario account-states.ps1) |
| S-54 | Waiting: "Ask Again", "Use Recovery Key…" (24 words, 4-letter prefixes, "Lost your key too?"), "Reset Sync…" (type your email) | :385-397,187-300 | Done | Ask Again, words box, Use Recovery Key… (N of 24 words, Lost your key too?), Reset Sync… (type email); checked against the Mac on a local melon-cloud (scenario account-states.ps1) |
| S-55 | "Sync key" notice + "Dismiss" | :402-405 | Done | Dismiss hides the notice |
| S-56 | "Spaces" section: per-Space sync switch, "Runs on <device>", summary (all / none / N of M), stop mode | AccountSettings.swift:214-253 | Done | Account ▸ Spaces: per-Space switch writes the Space's `sync` ({enabled:false, detachedAt} / {enabled:true, ownerDeviceId, enabledAt, origin:"local"}) as the Mac does; Sync.ts sends `excludedSpaces` so the Core never pushes or takes in that Space and its records leave without tombstones (copies elsewhere kept; core test). "Runs on <device>" for copies; all / none / N of M footer. No /v1/shares bookkeeping (the Windows Core has none) |
| S-57 | Devices: name "(this device)", last seen, "Sign Out" per other device | :165-176 | Done | last seen in days, "Active now"; checked against the Mac on a local melon-cloud (scenario account-states.ps1) |
| S-58 | "Sign Out of Melon" | :179 | Done | :263-265 |
| S-59 | "Delete Account…" → "Delete your Melon account?" + "Delete Account and Synced Data" | :181-187 | Done | confirmation dialog "Delete Account and Synced Data"; checked against the Mac on a local melon-cloud (scenario account-states.ps1) |

### 5.6 Privacy
| # | Row / control | Default / key | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| S-60 | Help improve Melon ▸ "Share anonymous usage statistics" | opt-in | M/UI/SettingsDialog.swift:488-495 | Done | W/SettingsPanel.tsx PrivacyPane, when the build has Melon Cloud; Core `cloud.telemetry.*` (cloud/telemetry.ts) sends `POST /v1/telemetry` as Telemetry.swift (opt-in, random id renewed on re-enable, queue 200 / batch 25 / 30 s) |
| S-61 | "Send crash and error reports automatically" | `Diagnostics.autoSend` | :497-499 | Done | same section; Core keeps `autoSend`; on `app.crashed` the shell sends `cloud.feedback` source "auto" instead of showing the crash row |
| S-62 | "Report a problem" + "Report…" | — | :500-502 | Done | "Report…" opens the Report a Problem card over Settings |
| S-63 | Ads and trackers ▸ "Block ads and trackers" | on; `blockAds` | :507-512 | Partial | Settings switch wired to `content.blocking`; see F-128 |
| S-64 | Safe Browsing ▸ "Block dangerous sites with Melon's list" | on; `localSafeBrowsing` | :514-521 | Partial | Settings switch wired to `safeBrowsing.local` |
| S-65 | "Also check sites with Google Safe Browsing" (build key only) | off; `googleSafeBrowsing` | :522-527 | Done | shown only when the engine reports `safeBrowsing` in prefs.state (absent in the ungoogled build, as macOS hides it without a key); the footer follows |
| S-66 | Google services ▸ "Translate pages with Google Translate" | off; `googleTranslate` | :532-535 | Done | Chrome's translate.enabled ("Use Google Translate") via prefs.set `translate`; default off |
| S-67 | "Offer to translate pages in other languages" | on; `offerTranslation` | :536-539 | Missing | :731 |
| S-68 | "Site icons from Google" | off; `googleFavicons` | :540-544 | Missing | :734-741 |
| S-69 | "Extension updates from the Chrome Web Store" | on; `extensionUpdates` | :545-549 | Missing | :742-749 |
| S-70 | "Cast to TVs and speakers" (+ " Changes when Melon restarts.") | on; `castEnabled` | :550-554 | Done | Chrome's media-router pref via prefs.set `cast`; the restart note appears when it differs from launch |
| S-71 | "Play protected video (Widevine)" (+ restart note) | on; `widevine` | :555-559 | Missing | :753 |
| S-72 | Browsing data ▸ "Clear browsing data" | → chrome://settings/clearBrowserData | :564 | Done | :760 |
| S-73 | "Passwords" | → chrome://password-manager | :565 | Done | :761 |
| S-74 | "Site settings and permissions" | → chrome://settings/content | :566 | Done | :762 (+ Windows-only "Cookies and site data", "Security") |
| S-75 | Legal ▸ Privacy Policy, Terms of Service | — | :569-573 | Done | :767-772 |
| S-76 | Logs ▸ "Melon's logs" "Kept on this device." + "Show in Finder" (→ "Show in Explorer") | — | :575-580 | Done | "Show in Explorer" (app.revealLogs) |

### 5.7 Import
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-77 | Intro "Bring your open tabs, bookmarks, history, passwords, extensions and Arc Spaces…" | M/UI/SettingsDialog.swift:591 | Done | "Bring your bookmarks, history, passwords, search engines, autofill entries and Arc Spaces into Melon. Importing again only adds what's new." (the kinds Windows imports) |
| S-78 | Browser list ("Looking for browsers…", "No other browsers were found.") + "Profile" menu ("All N Profiles" / each) | M/UI/ImportSheet.swift:770-830 | Done | W/ImportPanel.tsx: browser tiles (Arc first when found, then Chrome importer's), profile menu with "All N Profiles" |
| S-79 | Kinds with counts: Tabs, Bookmarks (into pinned "X Bookmarks" folder), History, Passwords, Cookies, Extensions, Arc Spaces | ImportSheet.swift:270-310 | Partial | kind rows with check circles; "Arc Spaces" with counts ("2 Spaces and 8 tabs…"); no Chromium tabs/cookies/extensions or counts for the Chrome importer's kinds |
| S-80 | "Import" button, progress, done | SettingsDialog.swift:594-600 | Done | W/ImportPanel.tsx progress rows + "Import from another browser" |
| S-81 | "macOS kept Melon out of X's data" + "Open Privacy & Security" | ImportSheet.swift:840-848 | N/A | macOS TCC |

### 5.8 Connections (pane + Connections window)
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-82 | "Remote servers & authorized devices" + "Open…" (closes Settings, opens the Connections window) | M/UI/SettingsDialog.swift:612-614; ConnectionsSettings.swift:10-50 | Done | W/SettingsPanel.tsx ConnectionsPane "Open…" swaps the dialog for W/ConnectionsWindow.tsx (760×640 window look) |
| S-83 | "Prepare this Mac for remote access" + "Review…" | :615-619 | Done | :894-896 |
| S-84 | Servers: status dot, name, Connect / Disconnect | ConnectionsSettings.swift:70-90,535-541 | Done | W/ConnectionsWindow.tsx EnvironmentCard |
| S-85 | Server details (Version, System, SSH host, Address source, Identity) + routes "tried in this order" with switches, "in use", latency, "different server — refused" | :615-710 | Done | Details disclosure: Version, System, SSH host, Address, Identity, ordered routes with switches/up/down (remote.setRoutes) |
| S-86 | Server menu: Connection Log…, Update Server Address… (sheet), Remove Server… (confirm) | :538-547,569-571,725-750 | Done | ⋯ menu: Connection Log… (remote.diagnostics sheet), Update Server Address… (remote.updateAddress sheet), Remove Server… (confirm) |
| S-87 | Identity changed panel (paired vs presented fingerprints, "Trust the new identity…" + destructive confirm) | :575-580,660-685 | Done | paired vs presented fingerprints, confirm before remote.acceptIdentity |
| S-88 | Server update "An update is available…" + "Update…" | :605-613 | Done | update row + "Update…" (remote.updateEnvironment) |
| S-89 | "Not used by any Space" section; pending revocations | :80-110 | Done | "Not used by any Space" group + pending revocations card |
| S-90 | Add over SSH: "alias or user@host" + "Connect over SSH" + "Install as a background service…" toggle | :122-130 | Partial | "Install as a background service" checkbox; ~/.ssh/config menu empty until the engine allows the `ssh.` prefix (shell_view.cc kPrefixes) |
| S-91 | Pair with a link "melon://pair?v=2&…" + "Pair" | :132-140 | Done | W/ConnectionsWindow.tsx + waiting-for-approval banner |
| S-92 | This computer: identity; "Reachable through a Cloudflare tunnel" + state; "Direct access (local network, Tailscale, IPv6)"; "Ask the router to forward a port (NAT-PMP / UPnP)" | :150-220 | Done | identity, tunnel status + copy, direct access + note + URLs, port mapping + status |
| S-93 | "Pair a device…": QR, "Copy link", "expires …", "Done", unreachable warning | :229-252 | Done | QR, link, Copy link, expires, Done, unreachable warning |
| S-94 | "X wants to use this Mac": words, Terminal / Agents scope checkboxes, Decline / Approve | :345-362 | Done | words, Terminal / Agents scopes, Decline / Approve |
| S-95 | Authorized devices: scope toggles, "Rename…", "Revoke…" (confirm "Revoke Access") | :55-65,390-410,760-770 | Done | Terminal / Agents / Files scopes (devices.setPermissions), Rename… sheet, Revoke… confirm |
| S-96 | Background service: status, Restart / Uninstall / Install | :285-298 | Done | status, Restart / Start-Stop / Uninstall / Install (remote.service) |

### 5.9 Remote Access
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-97 | Intro + "Grant all" | M/UI/RemoteAccessPane.swift:15-25 | N/A | no TCC; W/SettingsPanel.tsx:954-964 informational |
| S-98 | Full Disk Access (Grant / Open Settings…) | :31-33,61-85 | N/A | :918-925 "Not needed" |
| S-99 | Files and folders rows | :34-38; M/UI/MacPrivacy.swift | N/A | :927-938 |
| S-100 | Other permissions (Automation, Local network, Screen recording, Accessibility…) | :39-42 | N/A | :940-950 |
| S-101 | "Melon Server runs as a background service" | :43-50 | Missing | |
| S-102 | Refusal banners "<device> couldn't open <X>" | :110-118 | N/A | Windows doesn't refuse access |

### 5.10 Agents
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-103 | Intro about MCP | M/UI/AgentsSettings.swift:78 | Done | W/AgentsSettings.tsx:~128 |
| S-104 | "Connect Claude Code or Codex": command rows + Copy / "Copied" | :81-87,118-125 | Done | :121-139 |
| S-105 | MCP clients ("No clients yet", access · last used, "Remove") | :89-97,130-140 | Done | :140-171 |
| S-106 | "Add a client": Name, access menu, "Add", token box ("Token for X", Copy, Done) | :149-190 | Done | :173-198 |
| S-107 | "X wants to manage Melon's agents" dialog (access menu, "If you didn't just start…") | :240-262 | Partial | W/AgentsSettings.tsx inline approval in the pane; no floating dialog |

### 5.11 About Melon
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-108 | 64pt icon, "Melon", version (+ " · dev channel") | M/UI/SettingsDialog.swift:629-637 | Done | W/SettingsPanel.tsx:988-999 (+ Chromium version) |
| S-109 | Updates card: status, Check Now / Download / Restart to Update, release notes (markdown, 8 lines), "Melon X didn't install" | M/UI/UpdateSettings.swift:1-60 | Partial | :1021-1088 no "didn't install"; plain-text notes |
| S-110 | "Download updates automatically" | UpdateSettings.swift:24-26 | Done | :1083-1085 |
| S-111 | Links: melon.surf, Source code on GitHub, @ybouane on X, Privacy Policy, Terms of Service | SettingsDialog.swift:641-649 | Done | W/SettingsPanel.tsx AboutPane: "Melon X · Chromium Y", Updates hidden when unavailable |

### 5.12 Advanced
| # | Row / control | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|
| S-112 | Chromium ▸ Advanced settings, Extensions, Experimental features (close Settings, open page); footer "These open the full Chromium settings. The sections Melon owns are hidden there…" | M/UI/SettingsDialog.swift:659-671 | Done | three rows + "These open the full Chromium settings."; chrome://settings trim/rebrand needs C++ (inject melon_engine.mm kBrandJS on chrome://settings load in the Windows shell) |

## 6. Space editor

**In progress:** `apps/shell-ui/src/SpaceEditor.tsx` is being rebuilt in the uncommitted working tree (~1300 lines,
`space-editor.css`) with Style, Color + wheel, Second color, Grain, See-through, Icon, Location dialogs, Profile menu,
Synchronization and the stop-syncing overlay. Rows the WIP covers are Partial ("WIP") until committed, compared with
macOS screenshots and verified on the VM. Prefixes as in §5.

| # | Field / control | Options / layout | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| E-1 | Floating dialog 500×640, r16 + stroke; hero; scrolling sections (24pt sides, 22pt gaps); footer bar with top hairline | — | M/UI/SpaceEditor.swift:354-430 | Partial | WIP `DialogFrame`/`se-footer`; compare sizes |
| E-2 | Ways to open: sidebar Space menu ▸ Edit Space, Settings ▸ Spaces, New Space (⌃⇧N). Flags `--melon-edit-space [folder\|local\|remote]`, `--melon-edit-space-icon <emoji>` | — | M/MainWindowController.swift:1857-1870; SpaceEditor.swift:388-397,450 | Partial | context menu + Settings (W/App.tsx); no key, no flags |
| E-3 | Hero: 68×68 r20 preview of the real background (style, tone, 2nd colour), icon at 34, shadow | — | :356-364 | Partial | WIP `Surface` preview (SpaceEditor.tsx:691) |
| E-4 | Name field: "Name your space" (new) / "Space name"; centred 19 semibold; focused; existing name selected | — | :363-367,440-447 | Partial | verify prompt variants + select-all |
| E-5 | Empty name saves as "Untitled" | — | :410 | Partial | committed version refuses to save; check WIP |
| E-6 | STYLE: Flat / Glass preview cards (88pt, ring when selected; 0.18s easeInOut) | `background` "flat dark noise=0.50 see=0.50" | :374,802-818; BackgroundPicker.swift:146; ChromeLook.swift:77-133 | Partial | WIP `StyleCard` (:750, Section "Style" :324) |
| E-7 | Tone: Dark (moon) / Light (sun), 28pt | dark | :819-830 | Partial | WIP `se-tones` (:338) |
| E-8 | COLOR: 12 pastel presets (20pt circles, ring 2.5) | F2A6A6…E8B89B | :725-747,260 | Done | |
| E-9 | "Custom ›" → HSB wheel (210) + brightness slider + swatch + "#HEX" + "‹ Presets" (0.18s) | — | :741-764,1006-1120 | Partial | WIP `ColorWheel` + `BrightnessSlider` (:767,836) |
| E-10 | SECOND COLOR (Flat only): ⊘ + 12 presets + picker | `accent2` | :377,779-800 | Partial | WIP (:377-390) uses a native colour well for custom |
| E-11 | GRAIN 0–100% (Flat), double-click reset | 0.5 | :378,834-842 | Partial | WIP (:391) |
| E-12 | SEE-THROUGH 0–100% (Glass) | 0.5 | :380 | Partial | WIP (:396) |
| E-13 | Live preview on the window behind (accent, 2nd colour, background) | — | :432-436,773-776 | Partial | WIP `props.preview(...)` (:172) |
| E-14 | New Space starts as Glass (Settings default tone/amounts) | — | :307-311 | Partial | WIP (:119-121) |
| E-15 | ICON: 20 preset emoji, 10-col grid, 34pt cells, accent ring | 🍉🚀💼🎨🧪📚🛠️🌐🔬🎯⚡️🌙🔥🧠📦🎵🐙🌸💡🏗️ | :683-695,256 | Done | SpaceEditor.tsx:18,402 |
| E-16 | "More Emoji" → Character Palette captured as icon | — | :698,959-1000 | Partial | field "Press Win + . or paste an emoji" (:410-417) — reasonable Windows equivalent; match look |
| E-17 | "Upload Image" → custom image icon ("custom image") | SpaceIcons.store | :699-702,952-955 | Partial | Upload Image pill + 128px PNG kept in local storage (spaceIcons.ts), drawn in the hero/sidebar header/switcher; the file picker (<input type=file>) is not exercised on the VM, and the image does not sync between devices |
| E-18 | Section headers uppercase 10.5 bold, tracking 0.7; double-click resets | — | :671-677 | Partial | WIP `Section` with `reset` (:597); check type metrics |
| E-19 | LOCATION card: symbol tile (square.dashed / laptop / desktop / server), title ("No project folder", "This Mac — X", "<Device> — X", "Remote server — host"), detail, "Choose…"/"Change…" menu | — | :383,845-935 | Partial | WIP Section "Location" (:430-451) with Choose…/Change… menu |
| E-20 | "Folder on This Mac…" → LocalFolderDialog 600×470 (places, recents, breadcrumb, "Go to folder", "Go Home", "Choose in Finder…", "Use “X”") | — | :937-945; SpaceLocationDialogs.swift:119-445 | Partial | WIP `LocalFolderDialog` "Project Folder" (:904) — "this PC"; "Choose in Explorer…" |
| E-21 | "Remote Server (SSH)…" → RemoteServerDialog 600×600 (host discovery, check, trust, key setup, password, path, "Edit SSH Config…", "Use This Server") | — | :947-952; SpaceLocationDialogs.swift:448-477; RemoteHostSetup.swift | Done | RemoteServerDialog 600 tall: host popover (~/.ssh/config + Connected Before + typed user@host:port), staged check/trust/key/password card, folder browser over `ssh.listDir`, "Edit SSH Config…", "Use This Server" |
| E-22 | "Remove Location" | — | :868-870 | Partial | WIP menu item (:447) |
| E-23 | Location on another of the account's devices (online/offline dot, "runs on <device>") | — | :851-858,885-900 | Missing | |
| E-24 | PROFILE menu: Default ✓, named profiles, divider, "Own profile (isolated)", "New Profile…" (existing Spaces too) | `profileId` | :384,478-503 | Done | "New Profile…" + profiles.list (SpaceEditor.tsx), verified on the VM |
| E-25 | Footnote "Spaces on the same profile share cookies, logins, history & extensions." | — | :504 | Done | :475 |
| E-26 | "Import extensions from the Default profile" checkbox | — | :505-511 | Partial | Checkbox shown on a non-Default profile; `extensions.importDefault` loads the Default profile's user extensions from their folders into the target (shell_view.cc); not exercised |
| E-27 | "New Profile" alert (name, Create / Cancel) | — | :519-535 | Done | NewProfileDialog (profiles.create via the `profiles.` Core prefix), verified on the VM |
| E-28 | SYNCHRONIZATION: "Don't sync this Space" | — | :385,545-568 | Partial | WIP (:479-486) |
| E-29 | Sync footnote variants (signed out, device-hosted, stop modes) | — | :605-620 | Partial | WIP; compare text |
| E-30 | "Available on all my devices" (on by default for remote servers) | `sync.accountAccess` | :571-603 | Partial | WIP (:498-501) |
| E-31 | "Stop syncing X?": Keep existing copies / Remove from all devices / Cancel | — | :624-667 | Partial | WIP `se-confirm` (:524-552) |
| E-32 | Footer "Cancel" / "Create Space" or "Save" (Return default, Esc cancel) | — | :401-420 | Done | |
| E-33 | Editor dims (black 0.35, 0.15s) while a location dialog is open | — | :425-426 | Done | `se-dim` 0.35 black, 0.15s (also under the New Profile alert) |
| E-34 | Delete: not in the Mac editor (context menu ▸ Delete Space → SpaceDeleteDialog) | — | M/UI/SpaceDeleteDialog.swift | Done | Footer Delete removed; deletion via the Space menu / Settings with confirmation |

## 7. Animations

Paths as in §1. On macOS every animation is switched off under Reduce Motion (Accessibility.swift:31-36).
"spring(r, d)" = SwiftUI spring with response r seconds and damping fraction d. CSS equivalent of a spring: use a
`linear()` easing generated from the spring, or a JS spring, never a plain ease.

| # | Item | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| A-1 | Space switch: background | Cross-fade 0.42s ease-in-out, only when the colour changes | ChromeLook.swift:407-470; MainWindowController.swift:2698-2700 | Done | 0.42s ease-in-out .bg-fade cross-fade when the colour changes (sidebarMotion.ts) |
| A-2 | Space switch: sidebar | Old content slides out, new slides in, in the direction of travel, spring(.34, .92) | SidebarView.swift:200-212 | Done | Slide + fade in the direction of travel, spring-space-switch token (compare/sidebar-*.png) |
| A-3 | Switcher scrolls to the current Space | 0.38s glide | SidebarView.swift:4380-4398 | Done | 0.38s glide to centre (SpaceSwitcher.tsx) |
| A-4 | Space tile select / hover | spring(.28, .75); hover grow 1.06 over 0.14s | SidebarView.swift:1872-1879 | Done | spring-tile; hover grow 1.06 over 0.14s |
| A-5 | Orb appears | Scale + fade | SidebarView.swift:1906 | Done | 0.28s pop (sidebar-looks.css:278-300) |
| A-6 | "+" slides in on hover | 0.18s, 8pt slide; edge fade 0.15s | SidebarView.swift:1524,1566,1590-1592 | Done | 0.18s, 8pt slide; edge fade |
| A-7 | Space name bubble | Fade + grow from bottom, spring(.22, .86) | SidebarView.swift:1582-1586 | Done | spring-tip fade + grow from bottom |
| A-8 | Space reorder | spring(.32, .85) | SidebarView.swift:1668 | Partial | spring(.32,.85) on reorder; not screenshot-verified |
| A-9 | Active tab pill slides to the new row | spring(.28, .86) | SidebarView.swift:2582-2594 | Done | Pill FLIP, spring-pill (compare/sidebar2/04-pill-mid.png) |
| A-10 | Row hover / selection fill | 0.12s fade | SidebarView.swift:2593-2600 | Done | 0.12s |
| A-11 | Close ✕ fades in | 0.12s | SidebarView.swift:2574 | Done | 0.12s |
| A-12 | Title fade under ✕ | 0.12s | SidebarView.swift:2439 | Done | 0.12s |
| A-13 | Tabs added / removed / reordered | spring(.32, .82) | SidebarView.swift:835 | Done | FLIP + ghost fade, spring-list (compare/sidebar2/14-listmove-mid.png) |
| A-14 | Folder open / close | 0.18s; children fade + slide from top | SidebarView.swift:662,785 | Done | 0.18s fade + slide from top (compare/sidebar2/07-folder-close-mid.png, 09-folder-open-mid.png) |
| A-15 | Pin / favorite / folder moves | spring(.3, .86) | SidebarView.swift:389,616,716,1145-1254,3013,3023 | Done | List spring on moves |
| A-16 | Clear Today | Rows leave over 0.18s | SidebarView.swift:682,693 | Partial | Ghost rows fade 0.18s |
| A-17 | "Clear" appears on divider hover | 0.12s | SidebarView.swift:708 | Done | 0.12s |
| A-18 | Active tab scrolled into view | 0.25s ease-in-out | SidebarView.swift:846-853 | Done | 0.25s ease-in-out |
| A-19 | Scroll-to-tab arrow | Fade + grow 0.18s; scroll to centre 0.3s | SidebarView.swift:883-893 | Done | Fade + grow 0.18s; scroll 0.3s |
| A-20 | Thin scroller | Fade 0.25s; hides 0.8s after scrolling | SidebarView.swift:907,912-918 | Done | Fade 0.25s, hides 0.8s after |
| A-21 | Drop indicators | Bar 0.1s; split hint spring(.22, .9) | SidebarView.swift:2608-2619,2834 | Done | Bar 0.1s; split hint spring-drop-indicator (compare/sidebar2/13-splithint.png) |
| A-22 | Favorites drop outline | 0.12s | SidebarView.swift:373 | Done | 0.12s |
| A-23 | Favorites reorder while dragging | spring(.3, .82), settle spring(.3, .86) | SidebarView.swift:2900,2934,2992 | Partial | Live preview (dragged tile takes each place), spring-session while dragging, spring to settle; Mac reference not capturable by synthetic input |
| A-24 | Favorite tile hover | 0.12s | SidebarView.swift:3105 | Done | 0.12s |
| A-25 | Pinned favicon ↔ ↩ | 0.15s | SidebarView.swift:2464,2645 | Done | 0.15s |
| A-26 | Remote pill expands on hover | spring(.3, .86) | SidebarView.swift:3975-3985 | Done | Label grows out of the dot over spring(.3,.86) on hover (sidebar.css .remote-label) |
| A-27 | Sidebar hide / show | Animated collapse (system timing) | MainWindowController.swift:2317,2340 | Done | Columns animate 250ms ease-in-out, sidebar slides out under its column; window drag rects re-reported when it ends |
| A-28 | Floating sidebar | In 0.18s, out 0.15s | MainWindowController.swift:2381-2397 | Done | In 0.18s, out 0.15s (compare/sidebar2/23-float-mid.png) |
| A-29 | Toolbar button press / hover | Press shrink 0.1s; hover plate 0.12s | ChromeLook.swift:297-326 | Done | Toolbar (toolbar worker) + the sidebar toggles: hover plate 0.12s, press shrink 0.1s |
| A-30 | Address hover | 0.12s | ContentTopBar.swift:175; SidebarView.swift:3722 | Done | 0.12 s |
| A-31 | Address loading fill | Progress 0.3s; show 0.15s, hide 0.45s | ContentTopBar.swift:600-601 | Partial | 0.3/0.15/0.45 s in CSS; needs engine progress |
| A-32 | "Copied" confirmation | 0.16s fade + grow | CopyLinkButton.swift:80-86 | Done | chrome.css copied-in |
| A-33 | Download flies to the button | File icon arcs to Downloads over 0.58s, grows then shrinks, fades at the ends | DownloadArrival.swift:66-90 | Done | DownloadArrival.tsx: 0.58 s arc from the window middle, scale 0.6→1.15→0.38, fades at the ends |
| A-34 | Download arrival card | In 0.18s, out 0.22s | DownloadArrival.swift:146-192 | Done | DownloadArrival.tsx: card under the button, in 0.18 s, out 0.22 s, 3 s (1.2 s after hover), click opens the list |
| A-35 | Downloads button pop + ring | Pops to 1.3× and back; accent ring spreads and fades over 0.65s | DownloadsPopover.swift:800-840 | Done | pop 1.3× + 0.65 s ring |
| A-36 | Download progress bar | 0.25s | DownloadsPopover.swift:381 | Done | 0.25 s |
| A-37 | Download row hover | 0.12s | DownloadsPopover.swift:359 | Done | styles.css:2745 |
| A-38 | Downloads "Clear" | 0.18s | DownloadsPopover.swift:84 | Done | rows fade 0.18 s (Downloads.tsx) |
| A-39 | Popovers appear | Fade in with 5pt drop, 0.14s | InWindowPanel.swift:97-106 | Done | panel-in 0.14 s, 5 px drop |
| A-40 | Dimming behind overlays | Window dims, fade in 0.18s / out 0.12s; command bar dims 24% (no fade) | WindowScrim.swift:15-38; CommandBar.swift:297; LittleArc.swift:87; ScreenshotStudio.swift:63 | Done | command bar dims 24% without fade; panels do not dim (as WindowScrim callers) |
| A-41 | Command bar opens | No animation | CommandBar.swift:290-300 | Done | |
| A-42 | Tab-to-search engine chip | Pops in 0.18s | CommandBar.swift:518-543 | Done | CommandBar.tsx `.engine-chip`: 0.18 s pop from 85 % |
| A-43 | ⌃Tab switcher appears | No animation | TabSwitcher.swift | Done | no animation |
| A-44 | Little Melon opens / closes | Dim 0.18s; fade in 0.18s growing from 96.5% over 0.22s; close 0.12s | LittleArc.swift:120-131,254-256,474-485 | Done | Little Melon is an engine window (page.peek); its motion needs C++ |
| A-45 | Quick Ask panel | Fade 0.16s, rise 8pt over 0.2s; close 0.12s | QuickAsk.swift:94-100,232-237,436-443 | Done | Quick Ask opens in the same engine window as Little Melon; needs C++ |
| A-46 | Hover card | In 0.16s, out 0.12s | HoverTip.swift:44-68 | Done | Connection card (RemotePill ConnectionTip): in 0.16 s after 0.45 s, out 0.12 s (.conn-tip.leaving); moving between tips is immediate |
| A-47 | Dialogs appear | 0.18s fade | DialogStyle.swift:300-306 | Partial | prompt cards + Settings fade 0.18 s; other dialogs not mine |
| A-48 | Settings pane switch | Fade + 8pt rise, 0.2s | SettingsDialog.swift:84-121 | Done | settings.css:175-187 |
| A-49 | Segmented control | spring(.3, .85) | DialogStyle.swift:227 | Done | settings.css:378 |
| A-50 | Double-click reset flash | Fades over 0.45s | DialogStyle.swift:183-186 | Done | settings.css:282-287 |
| A-51 | Space editor | Sub-dialog dim 0.15s; colour picker + style/tone changes 0.18s | SpaceEditor.swift:429-430,742-750,807-820 | Partial | WIP editor; verify timings |
| A-52 | Background picker | Select 0.15s, hover 0.12s | BackgroundPicker.swift:171,185 | Partial | WIP, not compared |
| A-53 | Split tabs picker | Select 0.15s, hover 0.12s | SplitTabs.swift:76,124 | Done | sidebar-looks.css:331,345 |
| A-54 | Settings ▸ Spaces reorder | 0.12s / 0.15s | SpacesSettings.swift:61-69,159 | Partial | rows don't animate (SettingsPanel.tsx:492) |
| A-55 | Onboarding window | In 0.45s, out 0.35s | Onboarding.swift:36-57 | Done | fade in 0.45s; out 0.35s before the browser returns (Onboarding.tsx finish, styles.css .ob-scrim.closing) |
| A-56 | Onboarding step change | Old slides out, new slides in (±60pt), spring(.5, .86) | Onboarding.swift:177-218 | Done | old step slides out while the new slides in, ±60, spring token --m-motion-spring-onboarding-step-* |
| A-57 | Onboarding step dots | spring(.45, .8) | Onboarding.swift:351 | Done | styles.css:1243-1252 |
| A-58 | Onboarding backdrop | 0.7s | Onboarding.swift:379 | Done | styles.css:1195-1200 |
| A-59 | Onboarding items rise in | spring(.6, .85), staggered, 14pt | Onboarding.swift:388-391 | Done | styles.css:1746-1764 |
| A-60 | Onboarding hero glow | spring(.9, .65) | Onboarding.swift:420-428 | Done | styles.css:1344-1350 |
| A-61 | Onboarding logo motion | Continuous | Onboarding.swift:468 | Done | styles.css:1363-1367 |
| A-62 | Onboarding button press | Shrink 0.96 | Onboarding.swift:330-334 | Done | styles.css:1656 |
| A-63 | Onboarding account / finish | Staggered pops + burst | Onboarding.swift:700-768 | Done | styles.css:1368-1377 |
| A-64 | Browser fades in after onboarding | 0.4s | AppDelegate.swift:118-128 | Missing | |
| A-65 | Import sheet | Phase cross-fades and springs | ImportSheet.swift:790-1024 | Partial | simpler flow |
| A-66 | Account settings | Phase changes slide, spring(.35, .85) | AccountSettings.swift:33-70 | Missing | static |
| A-67 | Report a Problem window | Sent confirmation, progress, shimmer | FeedbackWindow.swift:108-375 | Partial | Upload bar + sweep, spring thank-you (diagnostics.css); not seen live until `cloud.feedback` exists |
| A-68 | Day-one check-in | 0.2s and spring(.4, .85) | DayOneCheckIn.swift:110-145 | Done | 0.2 s default-tile flip, spring thank-you (diagnostics.css) |
| A-69 | Cloud notice card | Slides up from bottom; dismiss 0.18s | CloudNoticeCard.swift:16,48 | Done | Slides up from the bottom; dismiss 0.18 s ease-out (diagnostics.css cn-in/cn-out) |
| A-70 | Now Playing card | Hover 0.16s, fades | NowPlayingCard.swift:35,59 | Missing | |
| A-71 | Recording HUD dot | Pulses every 0.8s | RecordingHUD.swift:80-96 | Done | dot opacity 1 → 0.35 eased, 0.8 s each way; steady under reduced motion (capture_hud.cc Pulse) |
| A-72 | Quit confirmation | Fades out 0.25s | QuitConfirm.swift:113-115 | Missing | |
| A-73 | Remote approvals panel | Fades in 0.2s | RemoteApprovals.swift:53-55 | Missing | |
| A-74 | Badge spinner | Spins every 0.9s | SidebarView.swift:2050-2060 | Done | 0.9 s clockwise spin (agent-badges.css) |
| A-75 | Controls popover "Show all" | 0.16s | BrowserControls.swift:365,389 | Done | styles.css:2388 |
| A-76 | Remote host setup field | 0.18s | RemoteHostSetup.swift:44-52 | Missing | |
| A-77 | File picker keyboard scroll | 0.08s | FilePicker.swift:202 | N/A | until the file picker (D-33) exists; then port |
| A-78 | Reduce Motion | Turns every animation off | Accessibility.swift:31-36 | Done | `prefers-reduced-motion` zeroes all chrome animation (chrome.css) |

## 8. Features

Paths: Mac relative to `macos/Sources/Melon/`; Windows `*.tsx`/`*.ts` without a folder are in `apps/shell-ui/src/`;
`tabs.ts`, `panes.ts`, `links.ts` are in `packages/shell-model/src/`. "Unverified" = relies on Chrome behaviour not
confirmed in code or on the VM.

### 8.0 Keyboard shortcuts (full list)

Sources: command table Browser/Shortcuts.swift:137-195 (ids, groups, default web priority); dispatcher
MainWindowController.swift:2791-2900 (⌃Tab switcher first, then Shortcuts with Arc's web-priority rule, then
`handleUnhandledKey`). Windows today: `ShellView::OnPageKey` (shell_view.cc:671-760) while a page has focus, App.tsx:259-288
while the UI has focus; only Ctrl+T/K/L/W/R/F/Tab/1-9/, Ctrl+Shift+T, zoom, F12/Ctrl+Shift+I and Shift+Esc are handled.
Ctrl+K (command bar) exists only on Windows. Windows keys marked "proposed" need an owner decision.

| # | Command (group) | Mac | Windows | Action / notes | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|---|---|
| K-1 | New Tab (Tabs) | ⌘T | Ctrl+T | Command bar, new-tab mode | Shortcuts.swift:138 | Done | shell_view.cc:727 |
| K-2 | Reopen Closed Tab | ⇧⌘T | Ctrl+Shift+T | | :139 | Done | |
| K-3 | Close Tab | ⌘W | Ctrl+W | | :140 | Done | terminal keeps Ctrl+W (shell_view.cc:707) |
| K-4 | Pin or Unpin Tab | ⌘D (Websites) | Ctrl+D | | :141 | Done | |
| K-5 | Next Tab (sidebar order) | ⌥⌘↓ | Ctrl+Alt+↓ / Ctrl+PgDn | | :142 | Done | |
| K-6 | Previous Tab | ⌥⌘↑ | Ctrl+Alt+↑ / Ctrl+PgUp | | :143 | Done | |
| K-7 | Next Tab (Alternate) | ⇧⌘] | Ctrl+Shift+] | `selectNextTab` | :144; MainWindowController.swift:2903 | Done | |
| K-8 | Previous Tab (Alternate) | ⇧⌘[ | Ctrl+Shift+[ | | :145 | Done | |
| K-9 | Move Tab Up | ⌃⌘↑ | Ctrl+Shift+PgUp | | :146; MainWindowController.swift:2887 | Done | |
| K-10 | Move Tab Down | ⌃⌘↓ | Ctrl+Shift+PgDn | | :147 | Done | |
| K-11 | Open Location | ⌘L | Ctrl+L (+Alt+D, F6) | | :148 | Done | Alt+D/F6 missing |
| K-12 | Open Clipboard URL or Search | ⌥⌘V | Ctrl+Alt+V | Opens clipboard URL, else searches it | :149; MainWindowController.swift:3475 | Done | |
| K-13 | Copy URL | ⇧⌘C | Ctrl+Shift+C (proposed; collides with Chrome's Inspect) | Copies the URL cleaned by LinkCleaner | :150; MainWindowController.swift:3439 | Done | only tab menu "Copy Link" (Sidebar.tsx:180), uncleaned |
| K-14 | New Window (Windows) | ⌘N | Ctrl+N | | :151 | Done | |
| K-15 | New Private Window | ⇧⌘N | Ctrl+Shift+N | | :152 | Done | |
| K-16 | New Blank Window | ⌃⌘N | Ctrl+Alt+Shift+N (proposed) | | :153; MainWindowController.swift:3465 | Partial | |
| K-17 | Task Manager | (none) | Shift+Esc | | :154 | Partial | only with page focus (shell_view.cc:699) |
| K-18 | Close Window | ⇧⌘W | Ctrl+Shift+W | | :155 | Done | |
| K-19 | Minimize | ⌘M | — | | :156 | N/A | system Win+↓ |
| K-20 | Enter Full Screen | ⌃⌘F | F11 | | :157 | Partial | |
| K-21 | New Space (Spaces) | ⌃⇧N | Ctrl+Alt+N (proposed) | refused in private window | :158; MainWindowController.swift:2893 | Done | |
| K-22 | Next Space | ⌥⌘→ | Ctrl+Alt+→ | | :159 | Done | |
| K-23 | Previous Space | ⌥⌘← | Ctrl+Alt+← | | :160 | Done | |
| K-24 | Go to Space 1–8 / Last Space | ⌃1…⌃9 | Alt+1…9 (proposed) | `selectSpace(number:)` | :193-195 | Done | |
| K-25 | Back (Page) | ⌘[ (Websites) | Alt+← | | :161 | Done | toolbar only |
| K-26 | Forward | ⌘] (Websites) | Alt+→ | | :162 | Done | |
| K-27 | Back (Alternate) | ⌘← (Websites) | Ctrl+[ (proposed) | skipped while a Melon text field has focus | :163; MainWindowController.swift:2833-2835 | Done | |
| K-28 | Forward (Alternate) | ⌘→ (Websites) | Ctrl+] | same rule | :164 | Done | |
| K-29 | Reload Page | ⌘R | Ctrl+R / F5 | | :165 | Done | F5 missing |
| K-30 | Force Reload | ⇧⌘R | Ctrl+Shift+R / Ctrl+F5 | | :166 | Done | does a normal reload |
| K-31 | Stop | ⌘. (Websites) | Esc | | :167 | Done | |
| K-32 | Find… | ⌘F (Websites) | Ctrl+F | | :168 | Done | |
| K-33 | Find Next | ⌘G (Websites) | Ctrl+G / F3 | | :169 | Done | Enter in the bar only |
| K-34 | Find Previous | ⇧⌘G (Websites) | Ctrl+Shift+G / Shift+F3 | | :170 | Done | Shift+Enter in the bar only |
| K-35 | Print… | ⌘P (Websites) | Ctrl+P | | :171 | Done | popover button only |
| K-36 | Save | ⌘S | Ctrl+S | editor save, else page | :172 | Partial | reaches the page unrouted |
| K-37 | Open File… | ⌘O (Websites) | Ctrl+O | | :173 | Done | Ctrl+O → picker or system dialog |
| K-38 | Actual Size | ⌘0 (Websites) | Ctrl+0 | | :174 | Done | |
| K-39 | Zoom In | ⌘= / ⌘+ (Websites) | Ctrl+= / Ctrl++ | | :175,224-227 | Done | |
| K-40 | Zoom Out | ⌘- (Websites) | Ctrl+- | | :176 | Done | |
| K-41 | Reader Mode | ⌥⌘R | Ctrl+Alt+R | | :177 | Done | Ctrl+Alt+R runs page.reader (shell_view.cc); enabled on real sites (menus/commands.ts) |
| K-42 | Translate Page | ⌥⌘T | Ctrl+Alt+T | | :178 | Missing | No translation backend on Windows (ungoogled strips Chromium Translate); row stays greyed out, as intended until a backend exists |
| K-43 | Toggle Sidebar (View) | ⌘/ (Use Both) | Ctrl+/ | | :179 | Done | |
| K-44 | Toggle Split View | ⌘\ (Websites) | Ctrl+\ | | :180 | Done | |
| K-45 | Add Split View | ⌃⇧= | Ctrl+Alt+= (proposed) | `browser.addPane()` | :181; MainWindowController.swift:2896 | Done | |
| K-46 | Take Screenshot | ⇧⌘S | Ctrl+Shift+S | | :182 | Done | Ctrl+Shift+S opens the "Take Screenshot" chooser (verified on the VM) |
| K-47 | Settings… (Melon) | ⌘, | Ctrl+, | | :183 | Done | |
| K-48 | Quit Melon | ⌘Q (hold 1 s if Warn) | Ctrl+Shift+Q | | :184; UI/QuitConfirm.swift:10-30 | Partial | |
| K-49 | Home (History) | ⇧⌘H | Alt+Home | | :185 | Done | |
| K-50 | Show All History | ⌘Y | Ctrl+H | | :186 | Done | |
| K-51 | Toggle Developer Tools | ⌥⌘I | F12 / Ctrl+Shift+I | | :187 | Done | shell_view.cc:695 |
| K-52 | View Source | ⌥⌘U | Ctrl+U | | :188 | Done | |
| K-53 | Go to Tab 1–8 / Last Tab | ⌘1…⌘9 | Ctrl+1…9 | | :190-192 | Done | |
| K-54 | Keyboard Shortcuts (help) | ⌘? | Ctrl+Shift+/ / F1 | Settings ▸ Shortcuts | AppDelegate.swift:331 | Done | |
| K-55 | Customisation: record, remove (Delete), Esc stops, reset one, Reset All, conflict flag, per-command priority (Prefer Melon / Prefer Websites / Use Both — second press within 0.45 s) | — | — | UserDefaults `shortcuts.v1` | Shortcuts.swift:4-29,221-310; UI/ShortcutsSettings.swift:150-170 | Partial | read-only list (SettingsPanel.tsx:665,684) |
| K-56 | Web-priority routing: Prefer-Websites keys go to the page first and run only if not `preventDefault`ed; Use Both needs a second press | — | — | | MainWindowController.swift:2836-2856 | Done | OnPageKey always consumes Melon keys first |
| K-57 | Customised keys shown in the menus | — | — | `applyToMenu` | Shortcuts.swift:276-296 | Partial | needs M-0 |
| K-58 | Extension `chrome.commands` (action command opens the popup at the card's top-right) | per ext | per ext | | MainWindowController.swift:2665-2690 | Done | FireExtensionCommand (extension_actions.cc): named commands dispatch commands.onCommand, the action command opens the popup from the card's top-right; keys are taken in OnPageKey and the shell UI's PreHandleKeyboardEvent; verified (Ctrl+Shift+Y/U/K) |
| K-59 | Edit keys reach web views and tools; unhandled ones re-dispatched | ⌘… | Ctrl+… | | AppDelegate.swift:411-421; MainWindowController.swift:2858-2880 | Done | Chromium native |
| K-60 | ⌃Tab / ⌃⇧Tab MRU switcher; releasing ⌃ commits | ⌃Tab | Ctrl+Tab | | MainWindowController.swift:2795-2799,2821-2825; UI/TabSwitcher.swift | Done | App.tsx:229-252,645-662; shell_view.cc:676 |
| K-61 | Switcher open: Esc cancels, Return commits, ←/→ step | | | | MainWindowController.swift:2809-2819 | Done | Esc only from UI focus; Return/arrows missing |
| K-62 | Command bar: ↑/↓ and ⌃N/⌃P move the highlight | | | | UI/CommandBar.swift:493-503 | Partial | arrows only (CommandBar.tsx:153) |
| K-63 | Command bar: Tab/⇧Tab move; Tab on a keyword starts tab-to-search; ⌫ on empty leaves engine mode; "keyword + space" picks engine | | | | UI/CommandBar.swift:429-484 | Done | CommandBar.tsx: Tab/Shift+Tab, Tab-to-search, Backspace leaves, keyword+space; Shift+Enter / Ctrl+Alt+Enter looks at an address in Little Melon |
| K-64 | Command bar Return: plain; ⌥⏎ split; ⌘⏎ new tab (foreground); ⌘⌥⏎ or ⇧⏎ Little Melon; tab rows: ⌥ split with it, ⌘ new tab, ⌘⌥ peek | | | | MainWindowController.swift:3075-3083,2950-2962; CommandBar.swift:455-466 | Partial | Alt+Enter split; Ctrl+Enter opens in background (Mac: foreground); peek keys missing; tab rows ignore modifiers (CommandBar.tsx:135-147) |
| K-65 | Command bar Esc: leaves engine mode first, then closes | | | | CommandBar.swift:485 | Partial | closes only |
| K-66 | ⌘-click / middle-click link → background tab | ⌘-click | Ctrl-click | | MainWindowController.swift:2190-2192; E/melon_engine.mm:4704 | Done | Chrome disposition (shell_view.cc:654) |
| K-67 | ⌘⇧-click → foreground tab | ⌘⇧-click | Ctrl+Shift-click | | same | Done | |
| K-68 | ⌥-click → open in a split | ⌥-click | Alt-click | engine kSaveToDisk → `opensplit` | MainWindowController.swift:2205; E/melon_engine.mm:4696-4772 | Partial | Alt-click opens in a split (page.open split); VM harness could not confirm |
| K-69 | ⇧-click → Little Melon | ⇧-click | Shift-click | | MainWindowController.swift:2197 | Done | shell_view.cc:247 |
| K-70 | ⌘⌥-click → Little Melon | ⌘⌥-click | Ctrl+Alt-click | | E/melon_engine.mm:4768-4772 | Partial | Shift-click and Ctrl+Alt-click open Little Melon (shell_view.cc click script); Shift-click verified on the VM, synthetic Ctrl+Alt/Alt clicks did not register in the VM harness |
| K-71 | Cross-site link from a Pinned/Favorite tab → Little Melon | click | click | CrossSiteLinkThrottle; `--melon-test-pinned-link` | E/melon_blocklist.cc | Partial | Built: page.home flag from the UI + SetCrossSiteLinkHook -> ShellView::PeekCrossSiteLink (peek, tab keeps its page); not yet verified on the VM |
| K-72 | Little Melon: ⌘O opens as a tab | ⌘O | Ctrl+O | | UI/LittleArc.swift:196-211 | Done | little_melon.cc HandleKey; also routed through ShellView::OnPageKey |
| K-73 | Little Melon: ⌘⇧O "Open in Space" menu, keys 1–9 | ⌘⇧O | Ctrl+Shift+O | | LittleArc.swift:204,214-237 | Partial | Ctrl+Shift+O -> native "Open in Space" menu (ShellView::ChoosePeekSpace, peek.spaces/peek.toSpace); digits 1-9 not selectable; menu not yet seen on the VM |
| K-74 | Little Melon: ⌘W closes the peek | ⌘W | Ctrl+W | | LittleArc.swift:205 | Done | Ctrl+W closes the peek (HandleKey) |
| K-75 | Little Melon: ⇧⌘C copies the peek's link | ⇧⌘C | Ctrl+Shift+C | | LittleArc.swift:207-210 | Done | Ctrl+Shift+C copies the link (HandleKey) |
| K-76 | Little Melon: Esc closes unless the page used it, it's a repeat, or full screen | Esc | Esc | | LittleArc.swift:293-320,404-407 | Done | Esc is the page's first; it closes the peek only when the page lets it go (OnUnhandledPageKey); verified on the VM |
| K-77 | Little Melon: ⌘S saves a dirty peeked editor | ⌘S | Ctrl+S | | LittleArc.swift:175-178 | Partial | The page (editor) keeps Ctrl+S inside the peek; no dirty Save button |
| K-78 | Find bar: Return next, Esc closes | | | | UI/FindController.swift:89-103 | Done | FindBar.tsx:27-35 |
| K-79 | Downloads: ↑/↓ select, Space Quick Look, Return opens (reveals if missing) | | | | UI/DownloadsPopover.swift:122-140 | Done | ↑/↓ choose a row, Return opens it (shows it in its folder when not finished), Delete removes it; the list takes the keyboard when it opens. Space (Quick Look) N/A on Windows |
| K-80 | Esc closes panels, chooser, capture chooser, studio, extension popup, Quick Ask; password banner Esc = "Not now" | Esc | Esc | | InWindowPanel.swift:93; ChooserPanel.swift:67-69; CaptureChooserUI.swift:181,221; ScreenshotStudio.swift:101-103; ExtensionPopupWindow.swift:156; QuickAsk.swift:85; PasswordSaveBanner.swift:19 | Partial | "dismiss" closes bar, switcher, downloads, archive, settings — UI focus only; not page controls, permission or password cards |
| K-81 | Rename fields (Space, tab, folder): Return commits, Esc cancels | | | | SidebarView.swift:424,2530,2796 | Partial | folder only (Sidebar.tsx:389-391) |
| K-82 | Dialogs: Return = default, Esc = Cancel | | | | FeedbackWindow.swift:251-256; SpaceEditor.swift:420,645; ImportSheet.swift:1053-1058; ConnectionsSettings.swift:361,741-768; Onboarding.swift:320; RemoteApprovals.swift:131; SettingsDialog.swift:109; DayOneCheckIn.swift:243-266; SpaceLocationDialogs.swift:429,471 | Partial | Space editor only |
| K-83 | Keyboard navigation: focus ring (thicker under Increase Contrast), Return/Space activate sidebar rows, Space icons, New Tab, folders, address pill, style/background tiles; ↑/↓ between tab rows | | | | UI/Accessibility.swift:56-130; SidebarView.swift:1642,1692,2624,2824,3124; ContentTopBar.swift:185; SplitTabs.swift:79; BackgroundPicker.swift:191 | Partial | mini-map only (SplitGroup.tsx:150) |
| K-84 | Split divider focusable: arrows resize 16px (⇧ 64px); VoiceOver "Move divider …" | | | | Browser/TabHostView.swift:590-610 | Done | App.tsx divider: tabIndex, role=separator, arrows resize 16 px (Shift 64) |
| K-85 | Space editor blocks browser shortcuts (and ⌃Tab) while open | | | | UI/SpaceEditor.swift:210-219 | Done | menus/useMenus.ts blocks browser shortcuts (and Ctrl+Tab) while the Space editor (.se) is open, allowing caret/edit keys |
| K-86 | File picker: ↑/↓, Delete, Esc, rename with Esc cancel | | | | UI/FilePicker.swift:97,161-217 | Done | ↑/↓, Return, Backspace up a folder, Esc; rename Return/Esc (FilePicker.tsx) |
| K-87 | Task Manager: Delete ends the process | Delete | Delete | | UI/TaskManagerWindow.swift:151 | N/A | Chrome's Task Manager used |
| K-88 | macOS AutoFill overlay keys | | | | Browser/AutoFillOverlay.swift:162-163; WebAutoFill.swift:546 | N/A | macOS AutoFill only |
| K-89 | Esc leaves page (HTML) full screen | Esc | Esc | | MainWindowController.swift:2176-2183,2201-2202 | Done | unverified (no shell full-screen handling) |
| K-90 | Remote host picker: ↑/↓ through hosts | | | | UI/RemoteHostSetup.swift:509-510 | Done | ↑/↓/Enter/Esc in the host popover (RemoteHostSetup.tsx) |

### 8.1 Tabs & Spaces model

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-1 | New tab | Opens the command bar; empty tab = start page | Browser/TabModel.swift:686 | Done | App.tsx:208,286 |
| F-2 | Close tab, pick successor | Neighbour or split peer | Browser/TabModel.swift:1026,1032 | Done | tabs.ts:120 |
| F-3 | Reopen closed tab | Restores URL + back/forward history | Browser/TabModel.swift:2889 | Done | store.ts:42-54 URL only, in memory |
| F-4 | Session save/restore | Tabs, Spaces, splits, per-tab navigation history | Browser/TabModel.swift:2538,2624,223 | Done | store.ts:15,87 (localStorage); history lost |
| F-5 | Lazy restore | Restored tabs sleep until opened | Browser/TabModel.swift:2654 | Done | store.ts:94-105 |
| F-6 | MRU order + ⌃Tab thumbnails | Debounced thumbnail cache | Browser/TabModel.swift:864,885; UI/TabSwitcher.swift | Done | App.tsx:195,225-243,644; shell_view.cc:898 |
| F-7 | Hibernate / unload a tab | Pinned sleep on close; manual unload | Browser/TabModel.swift:1129,1148 | Partial | pinned sleep (tabs.ts:125-136); no manual unload |
| F-8 | Memory Saver, freezing, in-place discard, memory-pressure relief | | Browser/MemoryRelief.swift:13-85; Browser/TabModel.swift:433 | Partial | settings_prefs.cc:17-85 toggles the pref only; discarded-WebContents swap unhandled (unverified) |
| F-9 | One profile per Space | `profileId` partition | Browser/EngineWebTab.swift:26-33 | Done | store.ts:104 |
| F-10 | Move tab to another Space | Recreated in that profile; optional follow + announce | Browser/TabModel.swift:2735,2813,2834 | Partial | tabs.ts:180, store.ts:46; no follow/announce |
| F-11 | Duplicate tab | URL + history | Browser/TabModel.swift:738 | Done | URL only (Sidebar.tsx:178) |
| F-12 | Rename tab (custom title) | Inline | Browser/TabModel.swift:660 | Done | Inline rename; Tab.name synced as customTitle (as macOS) |
| F-13 | Copy link (cleaned) / as Markdown | LinkCleaner strips trackers | Browser/TabModel.swift:749,2260,3222; Browser/LinkCleaner.swift:35 | Partial | raw URL (Sidebar.tsx:180); `cleanLink` (links.ts:50) unused |
| F-14 | Close other tabs | | Browser/TabModel.swift:753 | Done | Sidebar.tsx:190 |
| F-15 | Multi-select rows + bulk move/close/archive | | Browser/SidebarSelection.swift:9-77; Browser/TabModel.swift:1503,1552,1596,1617 | Partial | Select + drag as a group; bulk menu is the menu worker's |
| F-16 | Select tab N | | Browser/TabModel.swift:1203 | Done | App.tsx:244 |
| F-17 | Move tab up/down (keyboard) | | Browser/TabModel.swift:1280,1302; UI/AccessibilityCommands.swift:7-8 | Done | moveTabUp/Down (Ctrl+Shift+PgUp/PgDn) via moveTabAction; menu rows |
| F-18 | Middle-click closes a tab row | | UI/SidebarView.swift:65-90 | Done | Middle-click closes (auxclick) |
| F-19 | Audio indicator and mute | | Browser/TabModel.swift:974-979 | Done | Sidebar.tsx `sound()`; `page.mute` |
| F-20 | Pinned tab: typed address leaving the pinned site opens a new tab | | Browser/TabModel.swift:2284,2291 | Done | App.tsx keepsHome (pinned, favorite or in a folder): typed address leaving the page opens a new tab |
| F-21 | Multiple windows | | MainWindowController.swift:3481 | Done | one ShellView |
| F-22 | Private window | | MainWindowController.swift:3211,3254 | Done | |
| F-23 | Popups / window.open adopted as tabs (opener kept) | | Browser/TabModel.swift:811,832 | Done | shell_view.cc:645-662; store.ts:122 |

### 8.2 Pinned tabs, Favorites, Folders, Archive

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-24 | Favorites tiles (stay when closed), reorder | | Browser/TabModel.swift:1242; Browser/FavoritesOrder.swift; UI/SidebarView.swift:342,2954 | Done | Sidebar.tsx:290 |
| F-25 | Pinned section; sleeps and returns to its pinned URL | | Browser/TabModel.swift:1211-1231,2407 | Done | tabs.ts:14-19,125-136 (`home`) |
| F-26 | Back to / replace / edit the pinned URL | | Browser/TabModel.swift:2441,2495,2517 | Done | ↩ Back to pinned URL; replace/edit in the menu |
| F-27 | Separate a pinned tab that wandered | | Browser/TabModel.swift:2461 | Done | Separate From Pinned Tab |
| F-28 | Folders: new, inline rename, collapse, delete (keep or delete contents) | | Browser/TabModel.swift:1318,1648,1653,1661 | Partial | Sidebar.tsx:136-148,386; tabs.ts:211-237; delete always keeps tabs |
| F-29 | Nested folders | | Browser/TabModel.swift:1318,1352,1392 | Done | Folder.parent nesting, synced as parentId (as macOS) |
| F-30 | Drag a folder to reorder / nest | | UI/SidebarView.swift:2836-2852 | Done | Drag folders to reorder / nest |
| F-31 | "Clear" archives unpinned tabs | | UI/SidebarView.swift:677,1195 | Done | Sidebar.tsx |
| F-32 | Archive a tab manually | | Browser/TabModel.swift:2846 | Done | Sidebar.tsx:186 |
| F-33 | Auto-archive after N hours (7 days) | | Browser/TabModel.swift:2862-2880; Browser/ArchiveStore.swift:56 | Done | store.ts:62-69; settings.ts:105 |
| F-34 | Archive popover per Space | | UI/ArchivePopover.swift:12-82; Browser/ArchiveStore.swift:34-51; Browser/TabModel.swift:2855 | Partial | archive is global; `archive.clear` (tabs.ts:279) clears all Spaces |

### 8.3 Splits / pane grid

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-35 | Recursive 2-D pane tree, 4 per axis / depth 3, flattened | | Browser/PaneLayout.swift:23-37,160 | Done | panes.ts:22-53 |
| F-36 | Split layout persisted | splits.json | Browser/TabModel.swift:1851,1862 | Done | localStorage, same form |
| F-37 | Divider drag + keyboard nudge + resize cursor | | Browser/TabHostView.swift:559-617 | Partial | pointer only (App.tsx:308) |
| F-38 | Drag a sidebar row to a page edge to split | | Browser/TabHostView.swift:57,139-170; Browser/TabModel.swift:1921 | Done | App.tsx:477-505 |
| F-39 | Drag a pane header to rearrange / pull out | | Browser/TabHostView.swift:1098-1114; Browser/TabModel.swift:1945 | Missing | App.tsx:439 |
| F-40 | Hide/show header per pane | | Browser/TabModel.swift:678 | Partial | global setting only (SettingsPanel.tsx:367) |
| F-41 | Split group actions (name, icon, transpose, duplicate, move to Space, archive, add tab, separate) | | Browser/TabModel.swift:2029-2254 | Partial | Move Out of Split / Close Tab only (App.tsx:465-468) |
| F-42 | New split / add pane / set axis | | Browser/TabModel.swift:1754,1775,1837 | Partial | `splitWithPrevious` right edge only (App.tsx:322) |
| F-43 | Open a link in a split | | Browser/TabModel.swift:1978 | Partial | command bar only (App.tsx:290) |
| F-44 | Split groups kept together in the sidebar | | Browser/TabModel.swift:1693-1752 | Done | SplitGroup.tsx |

### 8.4 Drag & drop (every source and target)

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-45 | Tab row → reorder in Today | | UI/SidebarView.swift:2649-2656,2132 | Done | Sidebar.tsx:102-131 |
| F-46 | Tab row → Favorites grid, insertion indicator | | UI/SidebarView.swift:342,2866-3033 | Done | Sidebar.tsx |
| F-47 | Tab row → Pinned, folder, folder row, divider, list end | | UI/SidebarView.swift:375,700,821,2852 | Done | Sidebar.tsx:361-371 |
| F-48 | Tab row → Space switcher icon (move) with hover spring-switch | | UI/SidebarView.swift:1664,1789-1850 | Partial | Move + 1s hold spring-switch |
| F-49 | Tab row → New Tab button | | UI/SidebarView.swift:1354 | Done | Drop on New Tab → top of Today |
| F-50 | Drag a whole split group | | UI/SidebarView.swift:973-988,1125 | Partial | Sidebar.tsx: dragging a split row takes every pane in order (`tabs` drag); not exercised on the VM |
| F-51 | Pane favicon chip drag from a split row | | UI/SidebarView.swift:3165-3180 | Done | SplitGroup.tsx:163,299 |
| F-52 | Reorder Spaces in the switcher | | UI/SidebarView.swift:1661-1677 | Partial | Drag tiles in the switcher; Settings ▸ Spaces too |
| F-53 | Drag a multi-selection | | Browser/TabHostView.swift:159 | Done | A multi-selection drags as one |
| F-54 | External links/files/images/text onto the sidebar (spring-open rows) or New Tab | | UI/SidebarView.swift:2141-2144 | Partial | Sidebar.tsx: file/link/text/image drags rest 1 s on a tab row to show that tab (spring-load); Space tiles already did; not exercised on the VM |
| F-55 | Files/links dropped onto a page | Chromium | engine | Partial | unverified |
| F-56 | Download row dragged out as the file | | UI/DownloadsPopover.swift:621-690 | Partial | finished rows are draggable with DownloadURL + text/uri-list (Downloads.tsx); not verified, synthetic drags on the VM don't start an OLE drag |
| F-57 | Tab dragged between windows | | UI/SidebarView.swift:7-43 | Partial | single window |

### 8.5 Sync & account

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-58 | Sign in by emailed code, sign out, delete account | | UI/AccountSettings.swift; Cloud/CloudAccount.swift | Done | Account.tsx:142-272 |
| F-59 | E2E vault: setup, recovery key, recover, approve/decline, reset | | Cloud/CloudVault.swift:107-140; UI/VaultViews.swift:10-187 | Partial | Account.tsx:199-239; a joining device also shows as an approval card (RemoteApprovals.tsx VaultCard); no sheets, reset |
| F-60 | Devices list / remove | | UI/AccountSettings.swift | Done | Account.tsx:253 |
| F-61 | Sync of Spaces, folders, tabs, pinned, favorites, order | | Cloud/CloudSync.swift:501 | Done | Sync.ts:22-60 |
| F-62 | Sync of tool tabs and splits | | Cloud/CloudSync.swift:501 | Done | Sync.ts:30-46 |
| F-63 | Sync now / pause / status | | Cloud/CloudSync.swift:159-165 | Done | Account.tsx:189-194 |
| F-64 | Sync of history, extensions, passwords, prefs | | Cloud/SyncExtras.swift:19-207 | Done (see Batch 24) | Core `cloud/extras.ts` + `sync.ts` (same record formats, opaque ids, merge rules as the Mac); shell `syncExtras.ts`; engine `shell/sync_data.cc`. The Mac syncs no bookmarks collection (Favorites are tabs) and no general preferences: `prefs` is only the device directory, so nothing else is synced here either. |
| F-65 | Space location across devices / sharing | | Cloud/SpaceLocation.swift:11-171; UI/SpaceLocationDialogs.swift | Partial (see Batch 24) | Core carries `location` + legacy fields through this host's snapshots (cloud/sync.ts); an incoming newer location rebinds the Space here (spaceLocation.ts); an editor location change publishes a new one (v+1, setBy this device). A Space created with a folder publishes its location too (App.tsx). The device directory is published and read (`prefs` records, Core `cloud.sync.directory`); the Space editor's location menu offers "Folder on <device>…" (a typed path, no folder browser) and publishes a `device` location for it. Missing: move-off-host warning, folder browsing on the other device |
| F-66 | Cloud messages and notices | | UI/CloudNoticeCard.swift:5; Browser/StartPage.swift:157 | Partial | Sidebar card built; start-page and dialog placements not; Core `cloud.messages` done; needs the cloud configuration on Windows |

### 8.6 Remote servers / connections / SSH

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-67 | Servers: connect/disconnect, update, remove, accept changed key | | UI/ConnectionsSettings.swift:21; UI/ConnectionsModel.swift | Done | Connections.tsx:115-141 |
| F-68 | Add SSH host with `~/.ssh/config` discovery + runtime install | | UI/RemoteHostSetup.swift:15; UI/SidebarView.swift:3849 | Done | ~/.ssh/config discovery + staged setup (see D-54/E-21); Windows host detection (`cmd /c echo %OS%`), key setup without ssh-copy-id |
| F-69 | SSH password (askpass) prompt | | UI/SshPasswordPrompt.swift:16-57 | Done | `ssh.passwordRequest` over core.event → prompt (see D-55); pending ones fetched at launch |
| F-70 | Pair by link / QR invite | | UI/ConnectionsModel.swift:351,498 | Done | Connections.tsx:165-195 |
| F-71 | Pairing approval pop-up with words | | UI/RemoteApprovals.swift:87,168-175 | Done | pop-up card with words (see D-57); in-window, not a screen-level panel |
| F-72 | Tunnel/direct toggles, routes, latency | | UI/ConnectionsSettings.swift | Done | Connections.tsx:115,176-180 |
| F-73 | Sidebar connection status: pill, hover card, latency chip, ring on Space icon | | UI/SidebarView.swift:436,1919-1941,3890,4011-4153 | Done | pill with host name/countdown, hover card (route, latency chip, address, retry), amber/red ring + network badge on the Space tile (SpaceSwitcher) |
| F-74 | Core status banner | | UI/SidebarView.swift:3807 | Partial | Banner built; needs native `core.status` |
| F-75 | Remote Access (macOS privacy grants) | | UI/RemoteAccessPane.swift:7 | N/A | no TCC |
| F-76 | Server self-update offer | | UI/ConnectionsSettings.swift | Done | Connections.tsx:134 |
| F-77 | Space on a server, tools run remotely, connect on open | | UI/ConnectionsModel.swift | Done | App.tsx:96-112 |

### 8.7 Screenshot & screen recording

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-78 | Screenshot: area / viewport / full page / window chooser | | Browser/ScreenshotCapture.swift:14-31; UI/CaptureChooserUI.swift:6 | Done | all five modes verified on the VM (viewport, window, full page, region, element) |
| F-79 | Screenshot Studio (annotate/edit tool) | | UI/ScreenshotStudio.swift:19 | Done | the web Screenshot Studio tool, fed from the Core /shot stash |
| F-80 | Screen recording (tab/window/region/screen), HUD, stop/save | | Browser/ScreenRecorder.swift:19-248; UI/RecordingController.swift:18-102; UI/RecordingHUD.swift:10; UI/CaptureChooserUI.swift:67,157 | Done | tab / window / full screen; GDI screen read at 30 fps on its own thread, H.264 .mp4 via Media Foundation (Mac: H.264 .mp4) in Videos as "Melon Recording <date> at <time>.mp4"; tab corners squared while recording; Stop from the HUD or the page controls; verified on the VM; **system audio** (2026-12-09, VM at 200 %): WASAPI loopback of the default output for Full Screen, Windows' process loopback (`AUDIOCLIENT_ACTIVATION_PARAMS`, include-process-tree) for Tab and Window so only Melon's own sound is in the clip, AAC 192 kbit/s in the same mp4 on the video clock (audio PTS from sample counts, silence filled because loopback delivers nothing while silent). Checked with an 880 Hz tone from outside Melon (SoundPlayer) and a 440 Hz tone in a page: Full Screen holds both at their own level (rms 9.4 k = sqrt(6.4 k^2 + 6.9 k^2), no clipping), Tab holds only 440 Hz (880 Hz about 95 dB down), clip `/Volumes/ExternalSSD/tmp/recev/win/display-audio3.mp4` and `tab-audio.mp4`; **click highlight**: the yellow ring is drawn into display, window and tab frames and catches clicks shorter than a frame (`GetAsyncKeyState` pressed-since-last-call; seen at 2026,692 and fading in `recev/win/sheet5.png`); the **pointer itself** could not be checked here: in this VM Windows reports the cursor as suppressed (`CURSORINFO.flags` = 2, no cursor handle) for injected input, so nothing is drawn; the code draws it whenever `CURSOR_SHOWING` is set |
| F-81 | Camera bubble + mic + matte | | Browser/CameraRecorder.swift:12-236; Browser/CameraMatte.swift:14 | Partial | capture_camera.cc: the 150 pt mirrored bubble (3 pt white ring, shadow) at the window's bottom-left + 24, floating, never focused, dragged by its body, left out of the capture; the camera + microphone recorded by Chrome's own media stack (getUserMedia + MediaRecorder, H.264/AAC MP4) to its own clip, opened with cam/camOffset/camAt like the Mac. No Cutout matte (Vision has no Windows counterpart; the editor offers no Cutout). Verified on the VM with Chrome's fake camera; compare/capture/win-camera-bubble.png, win-camera-studio.png |
| F-82 | Glass recording backdrop | | Browser/GlassRecordingBackdrop.swift:10-66 | Done | A Glass window (system backdrop on) records with its transparency, as startGlass: Chrome's own frames of the window (alpha where the backdrop shows) written stacked (colour over alpha) with the acrylic's tone as tint (alpha=stacked&tint=); the Video Studio lays it over the blurred background; compare/capture/win-glass-studio.png |
| F-83 | Video Studio tool | | UI/ScreenshotStudio.swift:27 | Done | melon://videostudio opens in Little Melon after Stop (clip served from its file by the Core /clip); compare/capture/sbs-video-studio.png |

### 8.8 Little Melon & Quick Ask

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-84 | Shift/Alt-click opens Little Melon | (Mac: ⇧ and ⌘⌥; ⌥ = split, see K-68) | UI/LittleArc.swift:39 | Done | shell_view.cc:249-283,513; little_melon.cc |
| F-85 | "Open as tab" keeps the live page | | UI/LittleArc.swift:182 | Partial | reopens the URL (shell_view.cc:549); state lost |
| F-86 | Esc closes, closes on resign, entrance animation, focus rules | | UI/LittleArc.swift:241-316,474 | Partial | unverified in little_melon.cc |
| F-87 | Open links from other apps in Little Melon | | UI/LittleArc.swift; Prefs | Done | SettingsPanel.tsx:217 disabled |
| F-88 | Quick Ask window (header, provider switch, follow-ups) | | UI/QuickAsk.swift:29-436 | Done | opens provider in Little Melon (CommandBar.tsx:75-77) |
| F-89 | Little Melon for tools | | MainWindowController.swift:3178 | Missing | |

### 8.9 Downloads

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-90 | Silent save; panel with progress, speed, pause/resume/cancel/retry/open/show/clear | | Browser/DownloadsManager.swift:44-174; UI/DownloadsPopover.swift:24 | Done | downloads.cc; Downloads.tsx |
| F-91 | Row context menu | | UI/DownloadsPopover.swift:159-274 | Done | Downloads.tsx downloadMenu (no Share/Quick Look: no Windows equivalent) |
| F-92 | Arrival animation / toast | | UI/DownloadArrival.swift:11-187 | Done | DownloadArrival.tsx |
| F-93 | File thumbnails | | UI/DownloadsPopover.swift:554 | Missing | generic tile with the kind drawn on it; real thumbnails need the engine (e.g. a download.thumbnail event from the shell icon/thumbnail cache) |
| F-94 | Keyboard navigation | | UI/DownloadsPopover.swift:122 | Done | same as K-79 |

### 8.10 Find

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-95 | Find bar: count, next/prev, Esc | | UI/FindController.swift:14-62 | Done | FindBar.tsx; shell_view.cc:1004-1015 |
| F-96 | Find next/previous with the bar closed | | UI/FindController.swift:49 | Done | App.tsx find(): next/previous repeat the last search with the bar closed; nothing when none made |

### 8.11 Permissions & page lifecycle

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-97 | Permission prompt card (queue, Allow/Block, cancel) | | UI/PermissionPrompt.swift:15-276 | Done | permissions.cc; App.tsx:678-697 (look: D-10) |
| F-98 | Per-site permission controls | | UI/PermissionPrompt.swift | Done | PageControls.tsx |
| F-99 | OS notifications denied check | | UI/PermissionPrompt.swift:124 | N/A | macOS-specific (see D-11 for a Windows equivalent) |
| F-100 | Device choosers, share picker | | UI/ChooserPanel.swift:10-64 | Partial | |
| F-101 | Page Unresponsive dialog | | Browser/PageClose.swift:63-67 | Done | |
| F-102 | beforeunload on tab close | | Browser/PageClose.swift:17 | Done | host_browser.h:53 (but sidebar Close Tab forces, C-2.20) |
| F-103 | beforeunload on window close / quit | | Browser/PageClose.swift:17 | Done | CloseAll doesn't ask (host_browser.h:55) |
| F-104 | JS alert/confirm/prompt | | engine | Done | alert.ps1 |

### 8.12 Passwords & autofill

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-105 | Chrome password engine save/update card | | Browser/PasswordEngine.swift:7; Browser/PasswordSaveBanner.swift:7-87 | Done | shell_view.cc:569-617; App.tsx:663-677 (look: D-17) |
| F-106 | Password manager page | | Browser/MelonScheme.swift | Done | tools.ts:29 |
| F-107 | Card / IBAN / address save bubbles | | Browser/AutofillPrompts.swift:8-13 | Done | same as D-18 |
| F-108 | Autofill suggestion dropdown | Chrome | engine | Partial | unverified on the hidden host Browser |
| F-109 | macOS AutoFill | | Browser/WebAutoFill.swift:13-557; Browser/AutoFillOverlay.swift | N/A | no Windows API |
| F-110 | iCloud Passwords guard | | Browser/ICloudPasswordsGuard.swift:11 | N/A | Apple only |
| F-111 | Migration from the old native store | | Browser/PasswordEngine.swift:43 | N/A | never existed on Windows |

### 8.13 Extensions

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-112 | Toolbar buttons per profile + popup | | UI/ExtensionsUI.swift:10; UI/ExtensionPopupWindow.swift:37 | Done | extension_actions.cc |
| F-113 | Pin/unpin, manage popover | | Browser/WebExtensions.swift:113-114; UI/ExtensionsUI.swift:172 | Partial | no pin; Manage → chrome://extensions |
| F-114 | Side panel | | UI/SidePanelWindow.swift:7-100 | Done | see D-28 |
| F-115 | Install permission dialog, options page | | UI/ExtensionsUI.swift | Partial | unverified |
| F-116 | Keyboard commands | | engine | Done | see K-58 |
| F-117 | Inspect popup (pinned open) | | UI/ExtensionPopupWindow.swift:26-34 | Done | right-click in the popup: Reload / Inspect; Inspect pins the popup (no close on focus loss) and opens its developer tools in a window of its own; closing them unpins |

### 8.14 Page features & Google services

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-118 | Reader Mode | | MainWindowController.swift:3301 | Done | |
| F-119 | Apple translation | | Browser/PageTranslator.swift:13-79 | N/A | Apple framework (Windows needs F-120) |
| F-120 | Google Translate option | | Browser/GoogleServices.swift | Missing | as D-19 |
| F-121 | Picture in Picture (command, user activation) | | engine; MainWindowController | Done | page's own PiP only (unverified) |
| F-122 | Auto PiP on tab switch | | Browser/TabModel.swift:301 | Done | |
| F-123 | Now Playing card | | UI/NowPlayingCard.swift:6; Browser/MediaController.swift:26-150 | Done | Sidebar.tsx:483-509 |
| F-124 | Cast tab | | Browser/TabModel.swift:981-982 | Partial | capture.cast opens Chrome's Cast dialog (capture.cc); canCast not reported |
| F-125 | Zoom | | Browser/TabModel.swift:2919-2927 | Done | `page.zoom` |
| F-126 | Print, view source | | MainWindowController | Done | App.tsx:570-577 |
| F-127 | Site security info | | Browser/TabModel.swift:980 | Done | PageControls.tsx |
| F-128 | Ad/tracker blocking + per-site exceptions | | Browser/ContentBlocker.swift:8-51 | Partial | content_blocker.cc: hidden DNR extension per profile fed by blocklist/ads.txt; Settings switch + per-site row in the controls popover (contentBlocker.ts); the Core now gets MELON_ADBLOCK_FILE; blocking not yet exercised on the VM |
| F-129 | Safe Browsing | | Browser/GoogleServices.swift:13-36 | Partial | Melon's local list: MELON_BLOCKLIST_FILE is set for the Core and the engine, Settings switch sends `safeBrowsing.local`; Google Safe Browsing stays hidden without a key |
| F-130 | Google services switches (favicons, extension updates, Cast, Widevine) | | Browser/GoogleServices.swift:36 | Missing | |
| F-131 | Install site as web app | | Browser/WebApps.swift:7-50 | Partial | |
| F-132 | Website key priority (Arc-style shortcuts) | | Browser/Shortcuts.swift:12-216 | Partial | read-only (see K-55/K-56) |
| F-133 | Docked DevTools | | engine | Done | devtools_dock.cc |
| F-134 | Melon Task Manager window | | UI/TaskManagerWindow.swift:9-183 | Partial | Chrome's (shell_view.cc:836) |

### 8.15 Tools & agents

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-135 | Tool tabs: terminal, agents, editor, files, git, search, notes, tasks | | Browser/TabModel.swift:590-636 | Done | tools.ts:5-14 |
| F-136 | Tools: activity, screenshot, videostudio, preview, docs, logs | | Browser/TabModel.swift:591-592 | Done | activity, screenshot, videostudio, preview, docs, logs in tools.ts (names/icons as ContentTopBar.swift); a typed melon://<tool>/ opens its tab. Not restoring screenshot/videostudio tabs after a restart is left to the capture work |
| F-137 | Capability gating per `melon://<tool>` origin | | engine | Done | shell_view.cc:1033; core_process.cc |
| F-138 | Tool page context (Space, theme) | | Browser/TabModel.swift:1116 | Done | store.ts:101-104 |
| F-139 | Agents panel window | | UI/AgentsPanel.swift:7-211 | N/A | Unreachable on the Mac (see D-80) |
| F-140 | Agent badges on tab rows and Space icons | | UI/SidebarView.swift:1968,3351,3445 | Done | agentBadges.tsx: tab icons, split card, Space tiles; fed by activity.snapshot + agent.updated/activity.updated (compare/agents/01-badges.png) |
| F-141 | Dock/taskbar agent badge | | UI/DockBadge.swift:8-14 | Done | UI sends `app.badge` (DockBadge rules, 250 ms debounce, first window); `taskbar_win.cc` SetOverlayIcon on a COM STA runner. Batch 25 adds download progress on the taskbar button (ITaskbarList3 `SetProgressState/Value`, UI `app.progress`) and the Jump List tasks "New Window" / "New Private Window" (`ICustomDestinationList`; a running Melon opens the window, `--melon-new-window`). A tray icon is not planned: the Mac has no menu-bar item or Dock menu. Seen on the VM (`tooling/win/scenarios/taskbar.ps1` with `fixtures/slowdl.ps1`): the green "3" overlay and a blue progress line under the button while a slow download runs; the Jump List's `CustomDestinations` file is written for the app id (the list itself was not opened in a picture) |
| F-142 | Agent notifications | | Notifier.swift:9-17 | Partial | UI sends `app.notify` ("Agent needs you" / "Agent finished" and Core `notify`, first window); needs a native toast |
| F-143 | Agents settings (MCP clients) | | UI/AgentsSettings.swift | Done | AgentsSettings.tsx |

### 8.16 App-level

| # | Feature | Mac behaviour | Mac ref | Win status | Win ref / what's missing |
|---|---|---|---|---|---|
| F-144 | Web notifications | | engine | Done | Chrome message center (not re-verified) |
| F-145 | Import from other browsers (Chrome, Arc, Dia, Brave, Edge, Vivaldi, Opera, Chromium, Firefox, Safari; tabs, Spaces, bookmarks, history, passwords, sign-ins, extensions) | | Browser/ProfileImport.swift:17-125; UI/ImportSheet.swift:10-113 | Partial | Chrome importer (legacy Edge/Firefox/IE/file): bookmarks/history/passwords/search/autofill; Arc: Spaces, pinned tabs/folders, open tabs, Favorites (arcImport.ts). Batch 25: Chrome, Edge (Chromium), Brave, Vivaldi, Opera and Chromium are read by the Core (`chromiumImport.ts`: `%LOCALAPPDATA%`/`%APPDATA%` folders, profiles from `Local State`) and written by the engine (`import.write` through `ProfileWriter`): bookmarks with folders, history, passwords. Passwords written by Chrome/Edge 127+ with app-bound encryption (`v20`) cannot be read by another program and are counted and reported ("export them from the browser and import the file"); older `v10` logins decrypt (DPAPI-wrapped key + AES-GCM, unit-tested with a synthetic key, not with a real Windows profile). Firefox: an open Firefox is reported ("Close it, then import again") and an import with no progress for 90 s ends as failed. Cookies are not imported (the Mac does not either). Unit-tested and compiled, not driven in the UI on the VM |
| F-146 | Onboarding: welcome, tour, terms, privacy, importing, account, ready | | UI/Onboarding.swift:134 | Done | all 7 steps; privacy and account steps when the build has Melon Cloud |
| F-147 | Day-one check-in | | UI/DayOneCheckIn.swift:8-132 | Partial | See D-45 |
| F-148 | Check / make default browser | | UI/DayOneCheckIn.swift:105 | Done | SettingsPanel.tsx:230; shell_view.cc:820 |
| F-149 | Open links from other apps / second launch | | AppDelegate.swift:20-39 | Done | melon_desktop_delegate.cc:133 sets kNoStartupWindow; URL args not routed to a shell tab — breaks default-browser use |
| F-150 | Updates: check, download, Restart to Update | | Update/Updater.swift:77-229 | Partial | Updates.tsx; Core `appupdate` (signed feed, swap on restart); official feed not wired. The same module now serves Linux (tarball; `managed` hint for .deb) |
| F-151 | Crash capture + crash notice + send | | Diagnostics/Diagnostics.swift:11-256; UI/SidebarView.swift:1411 | Done | engine emits `app.crashed`; row shown, or sent automatically when Settings ▸ Privacy says so |
| F-152 | Hang watchdog | | Diagnostics/HangWatchdog.swift:13-134 | Partial (Batch 25: UI-thread hang seen; page and renderer paths not driven) | `hang_watchdog.cc` (a thread pings the UI thread; a stall of 0.4 s or more is sampled with SuspendThread + RtlVirtualUnwind and reported as `app.hang` with the dominant `module+0xoffset` stack; Diagnostics sends it when auto-send is on); the shell UI's renderer hung is given one more period, then ended and reloaded; a Core silent to `core.ping` for 30 s is ended and the supervisor restarts it; web pages use Chrome's "Page Unresponsive" dialog. Seen on the VM: `--melon-test-hang=4` logs `the UI thread did not answer for 3.97 s`. The Core ping uses the same code as Linux (verified there). Hooks `--melon-test-hang=<s>`. Not the Mac's "recover state" flow |
| F-153 | Report a Problem / Request a Feature | | Diagnostics/FeedbackWindow.swift:7-96; AppDelegate.swift:148-149 | Partial | See D-65 |
| F-154 | Show logs | | AppDelegate.swift:150 | Done | Help ▸ Show Logs in Explorer (`app.revealLogs`) |
| F-155 | Opt-in telemetry | | Cloud/Telemetry.swift:20-97 | Done | Core cloud/telemetry.ts + shell telemetry.ts; every macOS event with its params except page_translate (translation is Chrome's own UI here, no shell hook) |
| F-156 | Start page: date, greeting, search, recent sites, cloud messages | | Browser/StartPage.swift:7-261 | Partial | recents from tabs/archive, not history; no messages |
| F-157 | melon://history and bookmarks (Melon's own HTML) | | Browser/MelonScheme.swift:25-138 | Partial | mapped to chrome:// pages (tools.ts:27-32) |
| F-158 | melon://settings opens Settings | | Browser/MelonScheme.swift | Done | App.tsx:739 |
| F-159 | Quit confirm (hold to quit, Warn Before Quitting) | | UI/QuitConfirm.swift:7-111; AppDelegate.swift:153-154 | Done | Ctrl+Shift+Q hold + HUD + Warn Before Quitting (menus/useMenus.ts) |
| F-160 | Accessibility: labels, keyboard row nav, Reduce Motion, accessibility menu | | UI/Accessibility.swift:7-56; UI/AccessibilityCommands.swift:6-53 | Partial | aria-labels + partial reduced-motion; no row nav; not tested with Narrator |

## 9. Totals (2026-12-07)

| Section | Done | Partial | Missing | N/A | Items |
|---|---|---|---|---|---|
| 1 Window & chrome (W) | 8 | 49 | 25 | 2 | 84 |
| 2 Main menu (M) | 25 | 22 | 23 | 4 | 74 |
| 3 Context menus (C) | 37 | 35 | 116 | 6 | 194 |
| 4 Dialogs, panels, cards (D) | 8 | 33 | 41 | 6 | 88 |
| 5 Settings (S) | 48 | 34 | 25 | 6 | 113 |
| 6 Space editor (E) | 4 | 25 | 5 | 0 | 34 |
| 7 Animations (A) | 16 | 12 | 49 | 1 | 78 |
| 8.0 Keyboard shortcuts (K) | 17 | 18 | 52 | 3 | 90 |
| 8 Features (F) | 54 | 38 | 62 | 6 | 160 |
| **Total** | **217** | **266** | **398** | **34** | **915** |

Recount with a script over rows whose first cell is an ID (`X-n`) when updating this file.

## 10. Prioritised batches (Missing + Partial)

Order: P0 batches unblock others or are visible every second; P1 are core interactions; P2 are whole features. Within
a batch, items are listed by ID; port each against its Mac ref and capture a Mac/Windows screenshot pair
(`tooling/win/scenarios/compare*.ps1`) before marking it Done. Engine C++ changes in a batch should be grouped so one
relink covers them.

### P0

**Batch 0 — Foundations (unblock most other rows)**
- Rich menu model: bridge `MenuItem` gains `submenu`, `checked`, `accelerator`, `icon`, `destructive`, `info`; decide
  native Views menus vs glass menus drawn in the shell UI to match macOS (C-0.1, W-14).
- Burger menu with the full §2 tree, dynamic History tail / Web Apps / Go to Space / Go to Tab, enable rules (M-0, M-57, K-57).
- Shortcut command table in the shell (ids, groups, defaults = §8.0 Windows column) replacing the hard-wired
  `OnPageKey` switch, with Prefer Melon / Prefer Websites / Use Both routing (K-55, K-56). Every K row then becomes wiring.
- Core→UI push channel (events, not polling) for askpass, approvals, Core status (needed by F-69, F-71, F-74, D-55, D-57…D-59, D-64, D-72).
- Native tool-menu bridge `__MELON_NATIVE_MENU__` on Windows pages (C-16.5) → C-16.1…C-16.12.
- Windows launch flags matching the Mac hooks (§4.1 recommendation), so every later batch can be screenshot-verified.

**Batch 1 — Space look (finish the WIP)**
- Commit and verify the Space background + editor work: W-6…W-11, E-1…E-14, E-16, E-18…E-22, E-24, E-28…E-31, A-51, A-52.
- Then: E-17 (image icon), E-23 (device locations), E-26/E-27 + D-50 (named profiles, New Profile…), E-33 (dim), E-34/D-51
  (remove the editor's unconfirmed Delete; use the Delete Space dialog), D-49 (discard confirm), E-2 (Ctrl+Alt+N + flags).
- W-12 (reduced transparency/contrast), W-84 (default colour #6B7280), W-10 (Gaussian grain on the window), A-1/A-2 (Space switch cross-fade + sidebar slide).

**Batch 2 — Sidebar fidelity**
- Metrics and look: W-16 (section order), W-17, W-19, W-20, W-21, W-26…W-32, W-34, W-37, W-38, W-41, W-79, W-80.
- Behaviour: W-15 (resizable width), W-18 (hover reveal), W-24/W-25 (Clear on divider hover, New Tab drop), W-29 (✕ on hover only),
  W-30 (title fade), W-33 (camera/mic indicator), W-35/F-15/F-53/C-3 (multi-select), W-36/F-26/F-27/C-2.1…C-2.4/D-82 (pinned away state),
  W-40/D-84 (named split header, rename/icon), W-42/W-43/D-76 (thin scroller, scroll-to-tab), F-12/D-81 (rename tab), F-18 (middle-click close),
  F-29/F-30/C-5.1/C-5.2 (nested, draggable folders), F-49 (New Tab drop), F-54 (external drops).
- Space switcher: W-47, W-48, W-50, W-51/D-75, W-52, W-53/F-52, F-48 (spring-switch on drag).

**Batch 3 — Toolbar, pane headers, page card**
- W-54 (header per pane), W-55, W-56, W-57/D-77, W-58, W-59/C-12, W-60, W-61/C-13/C-14, W-62/F-113/C-19/C-20, W-64, W-65,
  W-66…W-69/C-11, W-71…W-74, W-77, F-39 (pane header drag), F-40 (per-pane header hide), F-42/F-43.
- W-2 (min size 740×500), W-75/W-76/K-20/M-45/K-89 (page and window full screen), W-4 (Snap Layouts on maximize).

**Batch 4 — Keyboard + main menu wiring** (after Batch 0's table)
- All Missing/Partial M and K rows: K-4…K-10, K-12, K-13 (+F-13 cleaned copy, Markdown), K-16…K-18, K-21…K-31, K-33…K-37,
  K-41…K-46, K-48…K-50, K-52, K-54, M-13…M-16, M-20, M-22, M-24, M-33…M-37, M-43, M-44, M-46, M-48…M-54, M-56, M-60…M-65,
  M-68…M-70, F-17, F-96.
- Command bar keys K-61…K-65; link modifiers K-68 (Alt-click = split), K-70, K-71; dialog/rename/Esc keys K-80…K-82, K-85;
  keyboard accessibility K-83, K-84, F-37, F-160.

### P1

**Batch 5 — Context menu content** (needs Batch 0 menus)
- C-1.4…C-1.6, C-1.10; C-2 (all Partial/Missing); C-4 (own Favorite menu); C-5.3, C-5.5; C-6 + C-7 + F-41 (split group actions);
  C-8, C-9, C-10/D-71; C-22.2, C-22.3, C-22.5, C-22.6, C-23/D-25; C-21/C-19/C-20; C-25; C-26.1.
- Close Tab must ask the page (C-2.20, C-4.14). Remove Windows-only extras (C-1.10, C-2.22, C-5.5, C-22.6).
- Page menu: C-15.9, C-15.10, C-15.14 additions; trim Chrome-only extras (C-15.29); check C-15.8, C-15.11.

**Batch 6 — Command bar, Little Melon, Quick Ask**
- D-1 (engine chip / tab-to-search, OmniRanking history, suggestions, Peek row, footer), K-63, A-42.
- D-35, F-85 (keep the live page), F-86, F-89, K-72…K-77, C-25, A-44.
- D-36/F-88 (Quick Ask panel with header actions), A-45.

**Batch 7 — Overlays and motion**
- A-40/D-78 (window dimming), A-39, A-43 (remove fade), A-46/D-69/D-70/W-83 (glass hover cards), A-47 (dialog fades),
  A-9…A-29 (sidebar motion), A-30…A-35, A-38, D-4/F-92 (download arrival), A-54…A-56, A-64, A-78 (Reduce Motion everywhere).

**Batch 8 — Page prompts and lifecycle**
- D-13 (verify auth), D-14/F-103 (quit asks pages in turn), D-15, D-16/F-101, D-17 (✕, order, glass), D-10 (banner layout),
  D-11, D-18/F-107, D-29/D-30/F-100 (choosers, share), D-31/D-32 (verify), D-86, F-108 (verify autofill dropdown).
- Extensions: D-24, D-26, D-27, D-28/F-114/C-21.1, F-115, F-116/K-58, F-117.

**Batch 9 — Windows, links and session**
- F-21/M-11/K-14/K-16 (multiple windows), F-22/M-12/K-15/W-13 (private window), F-57 (tab between windows).
- F-149 (links from other apps / second instance) + F-87/S-12 (Little Melon for external links).
- F-3/F-4 (restore back/forward history; persist reopen list), F-7/F-8 (unload, discard handling), F-10, F-11, F-20.
- M-8/M-9/F-159/D-43/K-48/A-72 (Ctrl+Shift+Q hold-to-quit + Warn Before Quitting).

**Batch 10 — Downloads**
- D-3 (Clear, wording, thumbnails), C-18/F-91 (row menu, Open with, share, Recycle Bin), F-56 (drag-out), F-93, F-94/K-79, A-38.

### P2

**Batch 11 — Privacy, page features, Google services**
- F-128/S-63 (ad blocking + per-site exceptions), F-129/S-64/S-65 (Safe Browsing), F-130/S-68…S-71 (favicons, extension
  updates, Cast, Widevine), F-120/S-66/S-67/D-19/M-42/K-42/C-15.6 (translation), F-118/M-41/K-41 (Reader Mode),
  F-121/F-122/S-13 (PiP, auto-PiP), F-124 (Cast tab), F-131/D-20/M-18/M-19 (web apps), M-49/M-50, D-85/M-56 (Clear History dialog).

**Batch 12 — Diagnostics, onboarding, notices**
- F-151/D-66/W-44 (crash capture + row), F-152 (hang watchdog), F-153/D-65/M-71/M-72/S-62/A-67 (Report a Problem),
  F-154/S-76/M-73 (logs → Explorer), F-155/S-60/S-61 (telemetry, crash auto-send), F-146/D-44 (privacy + account
  onboarding steps), F-147/D-45/A-68 (day-one check-in), F-66/D-74/W-45/A-69 (cloud notices), F-74/D-72 (Core status banner),
  D-73/F-150 (update row wording, official feed), S-109.

**Batch 13 — Remote, sync, account**
- F-68/D-54/E-21/K-90 (SSH host discovery + staged setup), F-69/D-55, F-71/D-57/S-94, D-58, D-59, F-73/W-22/A-26.
- Connections: S-82, S-85…S-87, S-89, S-90, S-92, S-93, S-95, S-96, S-101, D-56.
- Vault/account: F-59, D-61…D-64, S-46, S-50, S-51, S-53…S-57, S-59, A-66; F-64 (history/extensions/passwords/prefs sync),
  F-65 (Space location across devices / sharing).

**Batch 14 — Remaining Settings**
- Shortcuts pane S-35…S-42/C-28 (with Batch 0/4); General S-4 (engine list/default), S-7, S-11; Appearance S-16, S-22,
  S-25a (decide on Windows-only extras); Spaces S-27, S-31; Import S-77…S-79/D-46/F-145 (Arc + all profiles, tabs,
  extensions, counts); Agents S-107; Advanced S-112 (trim chrome://settings on Windows); S-2 (launch flag).

**Batch 15 — Capture**
- D-37/F-78 (chooser: viewport, full page, region, window), D-38, D-39/F-79 (Screenshot Studio tool), D-40/D-41/D-42/F-80
  (recording + HUD + errors, A-71), F-81 (camera bubble), F-82 (glass backdrop), F-83 (Video Studio), M-46/K-46, D-7/D-8 (Record, Cast).

**Batch 16 — Agents and tools**
- F-136 (activity, screenshot, videostudio, preview, docs, logs tools), F-139/D-80 (Agents panel), F-140/W-52/A-74 (badges),
  F-141 (taskbar overlay badge), F-142 (agent notifications), D-33/C-27/K-86/M-15/K-37 (Melon file picker, Open File…).

**Batch 17 — Shared with Linux (2026-12-08)**
- Glass legibility: `glassTint` raises the tint floor (82% -> 98-92% of the Space colour) whenever the desktop is not blurred;
  on Windows that is material `none` (Clear) and the acrylic-unavailable case, which already flattens (`transparency === false`).
  The first-run guide card is legible over a busy wallpaper with glass on (checked on the VM, 200% display).
- Flat when maximized or fullscreen (tiled is Linux only): Done and seen on the VM (maximize and restore, glass returns).
- DevTools dock (bottom, left, right, own window; remembered): Done. Docked-right with the dock menu and maximize/restore
  checked on the VM (`tooling/win/scenarios/dock-max.ps1`); left, bottom and undocked share the Linux-verified layout code.
- Window buttons: unchanged (Windows caption buttons); only Linux switches to GNOME-style.
- Regression of the shared capture edits (Linux recording and the Window screenshot are `#if BUILDFLAG(IS_LINUX)`): re-run
  on the VM at 200% (192 dpi) on a profile past the guide. `capture-record.ps1`: the Record chooser opens, Tab recording
  starts and writes MP4 files to `Videos` (`Melon Recording ... .mp4`, 1.6-3 MB, one per run; the stop HUD is excluded from screen
  captures by design, so it is not in the pictures). `capture-modes.ps1`: Full Page opens the Screenshot Studio with its presets
  (`engine/build/out/win-run/chrome/20261208-181321-3077/shot-m1-fullpage.png`). No regression found; the scenario's own
  clicks for the Video Studio and the Window picker still assume a 100% layout and need re-measuring.

**Batch 18 - Audit (2026-12-08)**
- Quit: closing the last window left the program running (one `chrome.exe` for minutes). The shell's supervisor thread waits for
  the Core with `WaitForExit` and the Core only leaves when its parent does, so the thread pool's shutdown waited forever.
  `StopCore` now terminates the Core; `quit.ps1` shows the program gone within 5 s. Fixed on Windows and Linux (shared).
- The VM display is now 2854x1910 at 200%: `tooling/win/drive.ps1` multiplies scenario coordinates (physical px at 100%) by the
  window's DPI scale (`Zoom`), so the existing scenarios work at either scale; scenarios that compute from `Rect` divide by `Zoom`.
- Agents API-key note said "Stored in your Keychain" on every platform; it now says "Stored encrypted on this computer" off the Mac.
- Checked unchanged and matching the Mac (shared with Linux, `docs/LINUX-PARITY.md`): start page, command bar, Settings
  General, Space editor (buttons aligned), private window opening on the command bar, tab context menu, permission prompt, alerts,
  downloads, tab switcher, find, files/terminal/editor/git/agent tools. Not re-verified this round on Windows: extensions,
  split grid, drag and drop, autofill banners (covered by earlier batches).

**Batch 19 - Audit, second pass (2026-12-09)**
- DevTools in every dock position on the VM at 200 %: right (default), left, bottom and undocked (own "Developer Tools" window with the Melon icon), chosen from the front-end's own dock menu (`tooling/win/scenarios/dock-all.ps1`, 100 % coordinates; `dock-max.ps1` still uses 200 % physical coordinates and no longer lines up). Layouts follow the reserved bounds each time (`engine/build/out/win-run/chrome/20261208-195507-32088` left, `-195555-41628` bottom, `-195643-51120` undocked).
- Save-password banner (`-195849-75927/shot-e01-save-banner.png`), a second window (`shot-e06-new-window-later.png`; the translucent page shows what is behind it, as acrylic does) and the split menu checked unchanged.
- Fixed (shared): the Controls "+" tile opened chrome://extensions instead of the three-item menu; Install from ID / Load Unpacked were hidden behind the Controls popover; Settings > Advanced footer now has the Mac's full sentence (the Chromium settings trim exists on the desktop shell); a narrow split pane's address prompt no longer runs under its magnifier.
- Core: switching the route in use off (Settings > Connections) now moves the open session to another enabled route; a remote `pty.kill` now reaches this device's views as `pty.exited` (`core/test/ssh.test.ts`). The tunnel row says why it is not up (download failed, Cloudflare unreachable after 25 s).
- Not re-verified this pass on Windows: Little Melon, extension popup/side panel, file/link drag, light theme, Delete/Rename Space, SSH prompts, downloads UI, Shortcuts pane (shared code; Linux covered the shared ones listed in LINUX-PARITY.md).

**Batch 20 - Little Melon, alerts, downloads, permissions (2026-12-08)**
- Little Melon on the VM (Shift+Alt click on a link; `tooling/win/scenarios/peek3.ps1`, `peek4.ps1`): it opens over the window with the Mac's card, rail (close, expand, split, copy link) and title; Esc, Ctrl+W and the rail's close button close it; the rail's expand button turns it into a tab titled and addressed like the page (`engine/build/out/win-run/chrome/20261208-221233-61974`, `20261208-223126-73965`). Shared with Linux, where the Wayland bugs below were fixed (key shortcuts, rail clicks, title kept when expanded, menus above the peek).
- Corrected (Batch 21): the rail's expand button did NOT work on Windows either (the peek closed and the browser stopped answering); the earlier "works without trouble" was wrong. Ctrl+O and Expand shared one cause, fixed in Batch 21.
- Fixed (shared): page alerts and the Delete Space dialog in a light Space used the dark palette; the downloads popover's file icon rules hit every svg in the row; the permission prompt's Allow button and tint use the Mac's neutral accent (`Theme.accent(nil)`) instead of the Space colour.
- Fixed (shared): Translate Page is no longer in the Page menu or Shortcuts (the translation service is stripped from this engine, so it never did anything). The page menu's "Open in reading mode" is gone too (patch `0015`; it needs a side panel the host Browser has not got): `ctxmenu.ps1`, `20261208-225258-20824/shot-c01-page-menu.png`.
- Checked unchanged: Find in page, tab and Space menus, notification and clipboard prompts, view source, print, error and certificate pages (see LINUX-PARITY.md for the pictures; shared code).
- Not re-verified on Windows this pass: extension install/popup/side panel, file and link drag, split drag, SSH prompts (shared code; Linux covered the shared ones).

**Batch 21 - Windows chrome, peek hand-off, window shot, tab recording (2026-12-09)**
- Caption buttons: 36x28 (was larger), flush at the top-right corner with no padding or gap, close keeps the window's 8 px corner (`apps/shell-ui/src/styles.css`, `.window-buttons:not(.gnome)`); the toolbar reserves `WINDOW_BUTTONS = 3*36+8`. `tooling/win/scenarios/chrome-states.ps1`, `chrome-states2.ps1` at 200 %.
- Peek hand-off (Expand on the screenshot editor's peek, Ctrl+O "keep as a tab", any peek): root cause was `LittleMelon::Destroy()` dropping the Widget, whose destructor calls the deferred native `Close()`; on Windows `DesktopWindowTreeHostWin::Close()` waits for the hide animation, so the full-size transparent peek HWND stayed on top and swallowed every pointer event (it also left the blank glass page area). `Destroy()` now calls `CloseNow()`. Verified with real clicks afterwards (`peek-expand.ps1`, `peek-ctrl-o.ps1`; `peek-link-hwnd.ps1` dumps the HWND tree to show no leftover top-level).
- Window screenshot: the PNG now has real transparent rounded corners (antialiased, premultiplied) instead of a filled corner, and the Studio gets the radius, as on the Mac (`window-shot.ps1`).
- Tab recording: Windows records the tab's own frames (`RenderWidgetHostView::CopyFromSurface` at 30 fps, `IncrementCapturerCount` keeps a hidden tab rendering) through `ScreenRecorder::StartFrames/PushTabFrame`, not a cropped screen rectangle. It records only the tab it started on: switching tabs, hiding it or minimising does not change the output (repeats the last frame when no surface), and the pointer is drawn only while the tab is visible. `record_tab_` is shared, so Linux uses the same capture hook (its frame sink is separate). `tab-record.ps1` at 200 %: tab A stayed in the file after switching to example.com (1904x1408, 21 s, Studio opened). Window move/resize during a recording was not driven (the scenario's title-bar drag does not move the VM window); resizes change only the source size, which is rescaled to the fixed output.
- Note: the recording chooser's Tab option still says "Follows the active tab" (Mac copy); the behaviour is now "this tab".
- Recording re-review at 200 % (2026-12-09): the chooser, HUD (Stop at the top centre of the display, left out of screenshots by design), Stop and the Video Studio all work on the 200 % VM; scenario coordinates now follow the window (`drive.ps1` finds the browser window past the launch console and the HUD, `Clear-Overlays` minimises that console; before, a click could land on the console). Tab recording while the window moves and resizes, with real input (`record-tab-move.ps1`): the title-band drag moved the window (rect 0,146 to 150,266) and Win+Left snapped it (2030x1520 to 1480x1814); injected drags on the window edges do not resize in this VM, so the keyboard snap stands in for the resize. The tab clip kept showing only the tab with its counter running through the move and the snap (`recev/win/tab-move.mp4`, `sheet-move.png`); after the snap the picture is stretched to the fixed output size, as noted above. The Studio opens on the clip (`shot-m5-stopped.png`).
- Glass when maximized: Windows keeps the glass; `FLAT_WHEN_MAXIMIZED_WINDOWS` in `apps/shell-ui/src/App.tsx` is `false`, set it to `true` to restore the flat look. Linux, fullscreen and tiled are unchanged.
- Floating (unpinned) sidebar: has its own menu and show-sidebar buttons inside the panel (with its own copy of the toolbar when the address bar lives in the sidebar), the fixed top-bar buttons stay put and are hidden while it floats, like `MainWindowController.swift` 2283-2398. The overlap of the hidden sidebar's toggle with the back chevron came from two conflicting `.shell.collapsed .titlebar` padding rules (menus.css and styles.css); one is removed and the padding is 66 px (+ the caption buttons on Linux). Checked at several widths on the VM (`chrome-states.ps1`).
- Not done this batch: the Batch 20 leftovers (extension install/popup/side panel, file/link/split/tab drag, SSH prompts, Rename/Delete Space, downloads, Shortcuts pane) were not re-driven on Windows.

**Batch 22 - official Windows build (2026-12-09)**
- `MELON_OFFICIAL=1` with `MELON_CLOUD_URL`, `MELON_CLOUD_PUBKEY` and `MELON_CLOUD_BUILD_KEY` in the environment makes `build.sh` + `stage.sh` + `package.sh` produce the official build, as `tooling/build-app.sh` does on the Mac: the watermelon mark (exe icon, which the taskbar, Start menu shortcut and title use; shell `appicon.png`; chrome:// product logos, `tooling/desktop-brand.sh`), `cloud.json` (`tooling/cloud-json.sh`, which also checks the `<chromium>-<MAJOR.MINOR.PATCH>` version) and `update.json` (the self-updater's feed), so Settings shows Account & Sync sign-in, Help improve Melon, the Updates card, and the Core talks to the cloud. A self-build has none of these (titanium icon, "Melon Cloud isn't part of this build", no Updates card).
- Packaging: still the zip with `install.ps1` (per-user copy to `%LOCALAPPDATA%\Programs\Melon` plus a Start menu shortcut whose icon is the exe's); no MSI/MSIX/NSIS. `MELON_PACKAGE_OUT` picks the folder, `MELON_STAGE_NAME` the stage folder, and an official build staged without `cloud.json` is refused. The program is not code-signed (no Authenticode certificate or signing step in the tooling), so SmartScreen warns on a downloaded zip.
- Rebuilt 2026-12-09 from main (0.9.48) and installed from the real zip with `install.ps1` on the VM (arm64): watermelon icon on the taskbar, guide with the import, telemetry and sign-in steps, About version and the Updates card (feed reachable, "up to date"), record chooser with "Record system audio" (a tab recording and a full-screen one with sound), a download's progress on the taskbar button, Space editor with the sync switch, DevTools dock, Little Melon. The first start after an install can take over a minute (Defender scanning the new files). Still unsigned; x64 not rebuilt.
- Test note: files freshly copied to the VM load very slowly on first launch (Defender scans each of the ~580 DLLs as it is loaded; 10+ minutes), so a first run after a deploy shows no window for a long time; later runs are fast.
- The Core packaging no longer carries stale `.pack-*` folders from `core/dist` into the runtime (`tooling/package-core.mjs`).

**Batch 22 - Empty sidebar, page backing, popover animation, Space icons, downloads, muted text (2026-12-09, shared with Linux)**
- Empty sidebar after hide / show (owner screenshot): root cause in `Sidebar.tsx`. The floating sidebar slides out with a script animation that keeps its end frame (`fill: forwards`, translateX(-100%)); once the pointer had left and the sidebar was then shown again, that held frame still applied to the docked sidebar, so it sat off-screen and empty while the page kept its 240 px offset. A layout effect now cancels held script animations whenever the sidebar is docked. Reproduced on both platforms with real input before the fix (Windows `win-run/chrome/20261209-015719-63588/shot-b-shown-again.png`) and clean after it: three hide, float, leave, show cycles by click on Windows (`.../20261209-020618-57531/shot-b-shown-again.png`, `tooling/win/scenarios/overlays-sidebar.ps1`), and by Ctrl+/ and click on Linux. The window was not resized by the drag in `downloads-resized.ps1` (the corner drag missed), and Ctrl+/ through SendKeys did not reach the shell on Windows, so those two combinations were only driven on Linux.
- Pages with a first frame still to come (a restored tab that is loading, a page created just before it is shown) were a hole to the desktop: the shell UI cuts the page's place out of its own background and the page's native layer is transparent until it has a frame. This is also the "tabs look blank under a dialog" case: a Space editor or Settings opened over such a tab showed the wallpaper where the page should be (Linux, `/tmp/w1/l14.png`). Fix: each page's `WebView` paints a rounded Space-toned backing (`layout.set` frames now carry `color`, `pageBackdropColor` in `spaceBackground.ts`: the card's near-black or paper with 16 % / 20 % of the Space colour) in `ShellView::SetFrames`. A page that has painted covers it. Windows cold starts, 3 runs x 14 shots (`win-run/chrome/20261209-0207xx`, `tooling/win/scenarios/cold-hole.ps1`): the page area is the backing colour, then the page, never the desktop (the very first frame, before the shell UI has painted, is still the blurred wallpaper over the whole window). Overlays over a painted page were checked as well (Settings, command bar, screenshot chooser, downloads on Windows; Settings, Space editor, command bar on Linux): the page shows under them, dimmed by the dim where the Mac dims it, so no snapshot of the page is needed. The Space editor and panels do not dim the page, as on the Mac.
- Screenshot chooser (and the Record chooser) glided in from the lower right: `.panel-glass` animates `panel-in`, whose from-frame set `translate: 0 -5px`, replacing the chooser's own `translate: -50% -50%` centring for the length of the animation. `panel-in` now uses `transform: translateY(-5px)`, so nothing that centres itself with `translate` is affected. Measured on Linux (position per frame: x fixed at 320, y 159 -> 164).
- Space icons looked larger: the point sizes already matched the Mac's (switcher 21.3, title 16, editor 34, grid 18), the system emoji fonts draw wider glyphs than Apple Color Emoji. Measured with a watermelon: Mac 21.5 x 17 pt, Noto Color Emoji 23.5 x 20 px, Segoe UI Emoji 20.5 x 20.7 px at the same font size. `styles.css` defines `Melon Emoji Linux` (Noto, size-adjust 91 %) and `Melon Emoji Win` (Segoe UI Emoji, 93 %) from the local fonts, applied to the Space icon classes only (switcher, title, editor hero and grid, Settings and Account lists, split heads): Linux now 21.5 wide as the Mac, Windows 19 x 19. The glyph shapes differ per font, so the match is by size, not pixels.
- Downloads popover: the header's second `div` (the Clear and folder buttons) also matched `header > div { flex: 1 }`, so the buttons sat in the middle; only the title block grows now and the buttons are centred and pinned right, as the Mac's (`win-run/chrome/20261209-021433-44036/shot-a-downloads.png`, Linux `/tmp/w1/l11.png`).
- Muted and faint text on Windows and Linux are translucent ink instead of grey hexes (`chrome.css`, `--m-color-text-muted` 70 % white / 62 % black, `--m-color-text-faint` 48 % / 44 %), so they take the surface's tint on glass, flat, light and dark Spaces; Increase Contrast keeps the token values. `design/tokens.json` and the Mac values are untouched. Checked on a dark Space, a light Space (Linux `/tmp/w1/l17.png`) and the Windows glass popover. Other panels use the same tokens, so they follow; hard-coded greys were not found in the stylesheets.
- Not done: no real Windows hardware for the blur (VM), the hole fix on Linux was not re-driven after the fix (compile and display checked; the restore state needs a loading tab active at quit and did not come back), the Space editor and other dialogs were not re-measured against fresh Mac shots one by one.

**Batch 23 - cloud sync and remote connections between a Windows and a Linux machine (2026-12-09, shared with Linux)**
Both official builds (ARM64 VMs, the dev test account, isolated profiles) were driven through their real shells: sign-in, vault, sync both ways, Melon Server, pairing, tunnel, LAN, SSH.
- Passed. Sign-in by emailed code (Windows through the first-run guide, Linux through Settings), vault set-up with the recovery words on the first device, approval of the second (three-word comparison) from the other device's Settings pane and from the new pop-up card; sign-out and sign-in again as a new device. Sync of Spaces, tabs, Favorites, pinned tabs, folders, moves between Spaces, tab and Space renames, tab and Space deletion, in both directions within a few seconds; conflict (the same tab renamed on both while one device had Sync switched off: the later edit wins on both after resume); about five minutes idle (with Settings and Connections open) left the sync state unchanged (cursor, clock, outbox) on both, so no push-back loop; a restart of either shell kept the account, the vault and the tabs.
- Passed, Windows as server and Linux as client (account access through the cloud server list, no pairing): the Space shows up with the server's pill, Linux connects through the Quick Tunnel (74 ms in the header, 496 ms probe in the route list), Terminal (a PowerShell in the Space folder), Files (listing, a 100 MB upload through the chunked uploader, SHA-256 identical), Editor (saved a file), Agent (status "Claude isn't installed"), Git (says Git isn't installed: the VM has none), Connections window (route list, "in use", latency), Authorized devices (the Linux machine, scopes), Revoke (Linux shows "access was revoked" and backs off), pairing by link (Pair a device ... link pasted on Linux, approval card on Windows with the same words, connected again), killing the tunnel (new tunnel name picked up through the lease in about 20 s), killing and restarting the whole server shell (reconnected in about 10 s).
- Passed, Linux as server and Windows as client: the Space (created with a folder) binds on Windows to the Linux server, Terminal (bash in the folder), Files (100 MB upload, SHA-256 identical), Git (branch and log), Agent status, and, over SSH, the host-key check, the password prompt, the runtime install on the Linux host (about 20 s), the remote folder browser and a Space on it with a Terminal. The Linux VM cannot reach github.com or port 7844, so a Quick Tunnel cannot start there (the card says why).
- The two VMs sit on separate vmnet bridges with the same 192.168.65.0/24 subnet and cannot see each other, so the LAN route was verified through a relay: the Mac's own SSH login to the Windows VM carried the Windows VM's loopback port to the Linux VM (nothing listens on the Mac's network). The address was entered with Connections ▸ server ▸ Update Server Address (the sheet accepts a `ws://` address); the route then shows "direct, healthy, 5 ms". The direct LAN address from the lease stays "unhealthy: no answer", as it should.
- Bugs found and fixed: (1) the Quick Tunnel never started on Windows ARM64: Cloudflare ships no ARM64 build and `tunnel.ts` had no asset for `win32-arm64`; it now uses the x64 build, which Windows runs under emulation (tunnel up on the VM). (2) A Space created with a folder never published its location, so other devices got it with no folder and no server; creation now does what an edit does (`locationForEdit`, App.tsx). (3) Deleting a Space left its tabs and folders in the session, the dialog said "N tabs close" and the sync kept them in the account (a new device would restore tabs of a Space that does not exist); the shell now closes them (`store.ts`), which also removes the records elsewhere. (4) Connections ▸ Add a server ▸ Connect over SSH answered a first-time host with the banner "xslinux is not in known_hosts. Verify its fingerprint, then trust it explicitly." and nothing to act on; it now shows the host key fingerprints and a "Trust and Connect" confirmation (`ssh.check`/`ssh.hostKeys`/`ssh.trust`, as the Space editor does). (5) `ssh.hostKeys` returned nothing when `ssh-keyscan` fails: Windows' OpenSSH cannot negotiate the hybrid key exchange of current servers (`choose_kex: unsupported KEX method`), and it ignores ProxyJump; it now falls back to letting `ssh` learn the key into a scratch known_hosts file. (6) A device asking to join the encrypted sync only appeared inside Settings ▸ Account & Sync; it now also shows as an approval card (F-59 pop-up). (7) The Account pane said "Sync Spaces, tabs, history, extensions and passwords"; this shell syncs Spaces, folders, tabs, tool tabs and splits only, so it says "Sync Spaces, folders and tabs".
- Still missing then (history, passwords, extensions and the device directory are Batch 24): a new Space on a server is not available to other devices until "Available on all my devices" is switched on (the editor default is off for a local folder, as on the Mac). A first-run guide that ends on "Sync is on" while the vault is still to be set up (the guide does not offer the recovery key). Each new device's default empty "Melon" Space is synced as a second Space (two empty Melon Spaces after joining); the Mac behaves the same. The Core has no Git on the Windows VM, so a Windows server's Git tool was only seen reporting that.
- Checked but not driven: Linux as client of a Windows server over SSH (the Windows VM's sshd would need its own relay), Quick Tunnel from Linux (blocked by the VM's network), the direct route with a real LAN between two machines, the phone.

**Batch 24 - sync of history, extensions, passwords and the device directory (2026-12-09, shared with Linux)**
Closes F-64 and most of F-65 on Windows and Linux. The record formats, opaque ids, sealing and merge rules are the Mac's (`SyncExtras.swift`, `VaultLogic`); nothing in the wire format changed. The Mac syncs no bookmarks collection (Favorites are tabs) and no general preferences, so the only `prefs` record is the device directory, and there is nothing more to sync for them here.
- Core (`cloud/extras.ts`, `cloud/sync.ts`, `cloud/host.ts`): `history` (500 newest visits of 30 days, one record per URL, a visit is written only when newer, never deleted), `extensions` (`<profile>:<id>`), `passwords` (`profile\norigin\nusername`, E2E sealed with the vault; the sync state on disk keeps a digest, never the password; a remote password waits sealed on disk), `prefs` (this computer: name, serverId, home, platform). Deletions: an extension or password is deleted only by a device that had it in this run; a profile whose Spaces don't sync (Settings > Account sync) leaves quietly; a collection the shell has not read yet is never read as deleted; the device record is removed only by its own device. A change taken in from another device is not pushed back (idle rounds leave cursor, clock and outbox unchanged).
- Shell (`apps/shell-ui/src/syncExtras.ts`) reads each synced Space's profile about once a minute (Chrome's stores have no change feed) and writes remote changes into the profile of the Space the record names; a private window never reads or writes. Engine (`desktop_shell/shell/sync_data.cc`, bridge `sync.*`): history through `HistoryService`, passwords through Chrome's `PasswordStoreInterface`, extensions through the registry and the Web Store install with the Keep/Remove review. The Space editor lists the account's other computers ("Folder on <name>...", a typed path) and publishes a `device` location.
- Tests: `core/test/cloud-extras.test.ts` (two Core devices on a local melon-cloud: everything sealed on the service, nothing in the clear on disk, history/extension/password/device record both ways, deletions, unread collection and opted-out profile never deleted, idle rounds change nothing, an extension removed and put back), the Mac fixtures `core/test/fixtures/sync-extras-vectors.json` (ids, canonical text, password digest and a Mac-sealed record that opens here) also checked by the Swift tests (`VaultTests.testSyncExtrasVectors`, `VaultSyncTests.testPasswordDigestMatchesTheCore`; not run on this Mac session).
- Driven on the official Linux build, two instances on a local melon-cloud (the dev account has a vault whose reset was not allowed, so a throw-away account on a local service was used; the prod dev account was not touched): history both ways; a password and a "never save" entry; a changed password; a deleted password (tombstone); the same password on Windows with a non-ASCII character; an extension installed by ID on the other device with the Keep/Remove review, and its removal following; a Space switched off for sync leaves the account's records alone; a private window gets no data from the engine; 5 idle minutes with both running changed nothing; a restart changed nothing and kept syncing. The device directory lists both computers. The official Windows build (arm64, fresh) joined the same account (vault approved from Linux) and was driven both ways: Linux's history and passwords arrived, Windows' history, password and extension reached Linux.
- Bugs found and fixed: (1) the guard against a change bouncing back outlived the copy it guarded, so an extension removed by another device and then installed again by hand was never published again (`keptAfterApply` is dropped once the host no longer holds the copy; unit-tested). (2) Test set-up traps, not code bugs: a profile id is per computer (the "Default" profile is a random id on each machine), so passwords and extensions of Spaces on the shared Default profile only meet where both computers use the same profile id, which is the case for a Space with its own profile (the Mac has the same rule); the Space editor's profile menu is how to get there.
- Not done / not seen: the Mac side was not driven (no isolated Mac copy was run; the Mac fixtures and the shared record rules are the evidence); the Windows run could not be repeated after the fix because other workers needed the VM (the fix itself is Core-only and unit-tested); one unexplained observation on Windows: an extension record was deleted by the Windows device about 45 s after it installed the extension, while the review card was still open (the extension stayed installed), and the Linux device then removed its copy; not reproduced in the unit tests; the "Folder on <name>..." menu is built and its data (device directory) verified, but the menu was not clicked through; sync of the Default profile's passwords between computers with different default profile ids (a design question shared with the Mac).

**Batch 25 - platform gaps: taskbar, other-browser import, hang watchdog, Linux updater and blur (2026-12-09, shared with Linux)**
- Added (compiled for Windows ARM64 and Linux ARM64, unit-tested where there is a Core part): taskbar download progress and Jump List (Windows), Unity LauncherEntry badge/progress and `.desktop` actions (Linux), Chrome/Edge/Brave/Vivaldi/Opera/Chromium import, the hang watchdog with Core ping and shell-UI renderer recovery, the Linux crash notice, the Linux self-updater (Core `appupdate`, tarball + `.deb` hint), KWin blur detection.
- Verified on the VMs: see the rows above and docs/LINUX-PARITY.md (Linux: badge signal, download progress, new-window action, Chrome-family import with Firefox lock, hang, Core restart, crash note, self-update end to end; Windows: overlay badge, taskbar progress, Jump List file, hang). Not driven: the Windows import UI (Core reader unit-tested only), the Windows Core ping, a hung web page and shell-UI renderer, Page Unresponsive.
- Not possible / not done: NSS (Firefox) passwords beyond Chrome's own importer (needs a profile made by Firefox; the VM has none); `v20` app-bound Chrome/Edge passwords; KDE Wayland blur (needs an Ozone protocol patch); a tray icon (the Mac has none).
