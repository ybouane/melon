# Web tools

Tools are Melon's built-in apps: terminal, agents, editor, files, git, notes, tasks, search, activity, screenshot,
videostudio (recording editor), plus the lighter preview, docs and logs panes. Each opens as a normal tab in the
shell, but its content is a web page served by the Core.

## One app, many origins

All tools live in one React + Vite app, `apps/browser-chrome/`:

| File | Role |
|---|---|
| `src/main.tsx` | Entry. Applies the theme, wraps everything in `ClientProvider` (RPC client) and `AppProvider` (Space state), then renders `SinglePane` for a tool URL or `App` (the full dev-host layout) otherwise. |
| `src/SinglePane.tsx` | Renders one tool full-bleed. Reads the tool kind and query params, sets `document.title` and the Space accent (`--accent`). |
| `src/toolUrl.ts` | `TOOL_KINDS`, `toolURL(kind, params)`, `currentTool()`. |
| `src/panes/index.tsx` | `PANE_COMPONENTS`: tool kind to React component. |
| `src/panes/*Pane.tsx` | The tools. Shared helpers in `panes/util.ts`, `panes/WebPanes.tsx` (empty/error/skeleton components), `nativeMenu.ts`. |
| `src/store.tsx` | `useApp()`: Spaces, active Space, `openTab`. |
| `packages/layout/src/model.ts` | `PANE`, the list of pane kinds (the type `PaneKind`). |
| `packages/ui/src/tokens.css`, `controls.css` | Design tokens and shared classes (`.mln-bar`, `.mln-listrow`, `.mln-pop`, …). |

In the packaged app a tool URL looks like `melon://notes/?spaceId=<id>&theme=dark`. The **host is the tool kind**.
Because every tool has its own origin:

- the engine relays that origin to the Core, and `core/src/capabilities.ts` limits which RPC methods the tool may call;
- tools share no `localStorage`, cookies or IndexedDB with each other (use the Core for anything shared).

In the Vite dev host there is a single `http://` origin, so the kind falls back to a `?tool=<kind>` query.
`toolURL()` and `currentTool()` handle both forms.

## How a tool is served

1. The shell opens a tool tab with `BrowserModel.newToolTab(kind, params:)` (`macos/Sources/Melon/Browser/TabModel.swift`).
   It adds `theme` and `spaceId` (and a session id `sid` for terminals) and loads `melon://<kind>/?…` in an engine view.
2. The engine's `MelonURLLoaderFactory` sends the request to the Core over the unix socket.
3. The Core's sync server (`core/src/sync/server.ts`, `serveStatic`) serves files from `apps/browser-chrome/dist`
   (or `MELON_WEBAPP_DIR`), falling back to `index.html`. `index.html` is sent `no-cache`.
4. The page calls the Core at `/__melon/rpc` on its own origin, which goes back through the same relay.

Consequence for development: after `pnpm --filter @melon/browser-chrome build`, reloading the tool tab picks up the
new build. You don't need to rebuild the app or the engine for web-tool changes.

If the Core is not up yet when a tool tab loads (cold start), the shell reloads tool tabs when the Core reports ready
(`CoreProcess.onReady` → `notifyCoreReady()`).

## Talking to the Core

Use the typed client from `@melon/client`:

```tsx
import { useClient, useCoreEvent } from "@melon/client";
import { paneParams } from "./util.js";

export function MyPane(props: IDockviewPanelProps) {
  const client = useClient();
  const { spaceId } = paneParams(props);
  const [items, setItems] = useState<Task[] | null>(null);

  useEffect(() => {
    if (spaceId) void client.call("tasks.list", { spaceId }).then(setItems);
  }, [client, spaceId]);

  useCoreEvent("task.updated", (e) => { /* apply the change */ });
  // …
}
```

- `client.call(method, params)` is typed from `packages/rpc-protocol/src/methods.ts`. Errors come back as rejected
  promises; `permission_denied` means the tool's capability list doesn't include the method.
- `useCoreEvent(name, handler)` subscribes to events from `packages/rpc-protocol/src/events.ts`. Every open tool
  receives every event, so filter by `spaceId`.
- Streams (terminal bytes, agent output) use `client.onStream`, `client.sendStream` and `client.onStreamClose`.

Pane params come from the URL query. `SinglePane.tsx` copies only the keys in `PARAM_KEYS`, and `paneParams()`
(`panes/util.ts`) validates them. A new param must be added in both places.

## Shell integrations available to tools

- **Open another tool or file**: `useApp().openTab(…)` or `window.open(toolURL(kind, params), "_blank")`. The engine
  turns `window.open` into a new native tab.
- **Context menus**: `nativeMenu(items, x, y)` from `src/nativeMenu.ts` shows a real NSMenu (engine only; it resolves to
  `null` elsewhere, so keep a fallback).
- **Theme**: the shell passes `?theme=light|dark` and later calls `window.__melonSetTheme(t)`. Third-party views
  (xterm, Monaco) should listen for the `melon-theme` window event.
- **Space accent**: `SinglePane` sets `--accent` from the Space color. Never hard-code a brand color.
- **Title**: the native tab shows `document.title`.

## Design rules

All tools follow [docs/TOOLS-DESIGN.md](../TOOLS-DESIGN.md). In short: tokens from `packages/ui/src/tokens.css` only, the
Space accent, light theme support, 4pt spacing, line SVG icons (no emoji), visible hover/press/focus states, keyboard
navigation for lists, and designed loading, empty and error states. The shell already draws the tab title, split and
close controls, so a tool never repeats them.

## Running tools outside the app

For fast iteration on layout and styling you can run the tools in any Chromium browser:

```bash
pnpm build:packages && pnpm build:core
pnpm dev:core      # Core on http://127.0.0.1:8787 (no socket, so TCP is used)
pnpm dev:host      # Vite on http://localhost:5173
# open http://localhost:5173/?tool=tasks&spaceId=<id>
```

Native integrations (context menus, `window.open` into tabs, origin-based capabilities) only work inside the engine,
so verify the final result in `dist/Melon.app` with `MELON_FORCE_ENGINE=1`. `tooling/dev.sh` starts both servers for
you. Note that `pnpm dev:core` uses your real `~/Library/Application Support/Melon` unless you set `MELON_HOME`.
