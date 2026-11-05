# AGENTS.md

Entry point for coding agents (Claude Code, Codex, Cursor, …) and human contributors working on Melon.
Read this first, then the guide page for the layer you are changing.

## What Melon is

Melon is an open-source, AI-first, project-centric browser built on **real Chromium** (ungoogled-chromium),
with a native shell. Work is organized into **Spaces** (a Space is usually a project folder, local or over SSH).
Each Space has normal web tabs plus built-in **tools** (terminal, coding agent, editor, files, git, notes,
tasks, search, …) that open as tabs. The shell is Swift/AppKit on macOS today; other platforms are planned.

The repo directory may be named `commander` on some machines. The product is Melon.

## Repo map

| Path | What lives there |
|---|---|
| `macos/` | Native shell: Swift/AppKit + SwiftUI (SwiftPM package, `macos/Sources/Melon`). Windows, sidebar, tabs, command bar, Spaces, settings. |
| `engine/` | Chromium engine: build scripts (`engine/build/`), Melon patches (`engine/patches/`), added C++/ObjC++ sources (`engine/overlay/`, core of it in `engine/overlay/melon/embedder/melon_engine.mm`). Produces `Melon.framework`. |
| `core/` | The Core: Node/TypeScript backend launched by the shell. One module per feature (`core/src/modules/`), RPC server (`core/src/sync/server.ts`), capability gating (`core/src/capabilities.ts`). |
| `apps/browser-chrome/` | The web tools (React + Vite). Each tool is one pane (`src/panes/*Pane.tsx`) served on its own `melon://<tool>/` origin. |
| `packages/` | Shared TS packages: `types` (domain types), `rpc-protocol` (typed RPC methods + events), `client` (browser RPC client + React hooks), `layout` (pane kinds), `ui` (design tokens + CSS), `agent-adapters` (Claude/Codex/… agent drivers). |
| `connect/` | Melon Connect worker (Cloudflare Workers). Optional; see `docs/MELON-REMOTE.md`. |
| `tooling/` | App assembly + signing (`build-app.sh`), run/screenshot/smoke/audit scripts. |
| `docs/` | Design and status docs. Contributor guide in `docs/guide/`. |
| `PLAN.md` | Original product and technical design (long; some parts predate the current code). |
| `.claude/skills/updating-chromium/` | Step-by-step procedure for bumping the Chromium base. Useful to any agent, not only Claude. |

## Architecture in brief

Four layers (details: [docs/guide/architecture.md](docs/guide/architecture.md)):

1. **Swift shell** owns all window chrome. It loads `Melon.framework` at runtime and talks to it through the
   `MelonEngineProtocol` bridge (`macos/Sources/Melon/Browser/EngineBridge.swift`).
2. **Engine** is Chromium embedded in "Mode B": bare `WebContents` hosted in NSViews, no Chrome `Browser` window.
   It serves the `melon://` scheme by relaying each request to the Core over a unix socket (no TCP port).
3. **Core** (Node) does everything that touches the OS: files, git, PTYs, agents, LSP, secrets, search.
   Typed RPC methods are dispatched by `core/src/router.ts`.
4. **Web tools** are React panes that call the Core with `fetch` (`POST /__melon/rpc`) from their own origin.

## Build and run

Quick path (details and costs: [docs/guide/building.md](docs/guide/building.md)):

```bash
corepack enable && pnpm install
pnpm build                                   # packages -> core -> apps
./tooling/build-app.sh                       # swift build + embed engine (if built) + sign -> dist/Melon.app
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon
```

The engine (`engine/build/*.sh`) is a multi-hour, tens-of-GB build. Without it, `build-app.sh` still produces an
app that renders through a WKWebView fallback, which is fine for UI work but is not the product.

Per layer:

```bash
pnpm build:packages && pnpm build:core       # Core (or: cd core && npm run build)
pnpm --filter @melon/browser-chrome build    # web tools (or: cd apps/browser-chrome && npm run build)
(cd macos && swift build)                    # shell only (compile check)
engine/build/35-build-framework.sh --check   # engine overlay compile check (fast, no link) - run FIRST
engine/build/35-build-framework.sh           # full framework relink (long)
```

## Test

Details: [docs/guide/testing-and-debugging.md](docs/guide/testing-and-debugging.md).

```bash
pnpm lint && pnpm format:check
pnpm --filter @melon/core test               # node --test, boots a real Core
pnpm --filter @melon/browser-chrome test     # vitest
pnpm typecheck
(cd macos && swift test)
tooling/smoke.sh                             # engine app smoke suite (needs dist/Melon.app)
```

Verify UI changes with a screenshot: launch with `--melon-shot /tmp/shot.png`, or send `kill -USR1 <pid>`
(writes to `$MELON_SHOT_PATH`, default `/tmp/melon-shot.png`).

## Rules for changes

These are technical rules that apply to every contributor:

- **Test with the Chromium engine.** Run with `MELON_FORCE_ENGINE=1` and check the log for `engine live`.
  Never treat the WKWebView fallback as proof that something works.
- **Reuse Chromium for anything that renders inside a `WebContents`.** `chrome://` pages (settings, flags,
  password manager, extensions) and per-WebContents components (autofill, password engine) come from Chrome.
  Melon owns only the window chrome and the bubbles that would otherwise need a Chrome `Browser`. Re-skin with
  string/CSS overrides, not page forks. Custom reimplementations are a last resort.
- **Mode B has no `Browser`.** Chrome UI anchored to a toolbar (save bubbles, autofill popups) can't be reused
  as-is; render it natively in the shell or attach the per-WebContents component behind a thin client.
  Chrome code that assumes a `BrowserView` can crash; see `engine/patches/melon/README.md`.
- **Per-tool origins.** Every tool loads from `melon://<tool>/` (host = tool kind). The engine relays the
  requesting page's origin to the Core as `x-melon-origin`, and `core/src/capabilities.ts` gates RPC on it.
  Tool URLs must never render as regular web tabs. New tools need a capability entry.
- **Internal pages** (`melon://start|history|bookmarks|settings`) are generated HTML from
  `macos/Sources/Melon/Browser/MelonScheme.swift`. Tool hosts go through the engine-to-Core relay.
- **`evaluateJS` / `runJavaScript` JSON-encodes its result.** Injected scripts must return an object, not a
  pre-stringified JSON string, or the result is double-encoded.
- **Engine C++ changes:** run `engine/build/35-build-framework.sh --check` first, then the relink. Batch engine
  changes: each relink is long and heavy. The relink is incremental after a `--check`.
- **Don't touch `BUILD.gn` casually** (including `engine/overlay/melon/embedder/BUILD.gn`). A gn regen can switch
  the SDK and force a full Chromium rebuild. Prefer adding code to existing overlay files. If you add an overlay
  source file, also add it to the `--check` list in `engine/build/35-build-framework.sh`.
- **Don't run system installs unprompted** (brew, pip, system Python). Print the command for the user instead.
- **Review before claiming done:** grep every call site of what you changed (tool kinds, for example, are
  listed in several layers), check edge transitions (last tab closed, Core not ready yet, private window),
  and verify with a screenshot.
- **Tools follow [docs/TOOLS-DESIGN.md](docs/TOOLS-DESIGN.md):** tokens only, Space accent, light theme
  support, designed loading/empty/error states.
- **Isolate test runs from real user data:** set `MELON_APP_SUPPORT`, `MELON_HOME`, `MELON_USER_DATA_DIR`
  (and usually `MELON_MOCK_KEYCHAIN=1`, `MELON_SECRET_KEY=…`) as `tooling/smoke.sh` does.

## Where to read next

| Topic | Doc |
|---|---|
| Building every layer, env vars, launch flags | [docs/guide/building.md](docs/guide/building.md) |
| How the layers talk, state on disk | [docs/guide/architecture.md](docs/guide/architecture.md) |
| How web tools are built and served | [docs/guide/web-tools.md](docs/guide/web-tools.md) |
| Recipes: new tool, RPC method, setting, engine call | [docs/guide/extending.md](docs/guide/extending.md) |
| Tests, screenshots, logs | [docs/guide/testing-and-debugging.md](docs/guide/testing-and-debugging.md) |
| Bumping Chromium | [docs/guide/updating-chromium.md](docs/guide/updating-chromium.md) |
| Current feature state and known gaps | [docs/FEATURES-AND-ARCHITECTURE.md](docs/FEATURES-AND-ARCHITECTURE.md), [docs/BROWSER-ANALYSIS.md](docs/BROWSER-ANALYSIS.md) |
| Engine embedding history and status | [engine/EMBEDDING_STATUS.md](engine/EMBEDDING_STATUS.md) |
| Security model of the RPC surface | [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) |
