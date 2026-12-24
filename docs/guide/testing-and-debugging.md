# Testing and debugging

## Automated tests

| Scope | Command | Notes |
|---|---|---|
| Whole TS workspace | `pnpm test` | Runs `test` in every package that has one. |
| Core | `pnpm --filter @melon/core test` | `node --test` over `core/test/*.test.ts`. Boots real Cores on test ports; needs `git` on PATH. `agents-live.test.ts` drives real Claude/Codex only with `MELON_LIVE_AGENTS=1` (uses your subscriptions). |
| Web tools | `pnpm --filter @melon/browser-chrome test` | `vitest run`; model tests live next to the panes (`*Model.test.ts`). |
| Agent adapters | `pnpm --filter @melon/agent-adapters test` | `node --test`. |
| Melon Connect worker | `pnpm --filter @melon/connect test` | Only if you touch `connect/`. |
| Types | `pnpm typecheck` | `tsc --noEmit` in every package. |
| Lint / format | `pnpm lint`, `pnpm format:check` (`pnpm lint:fix`, `pnpm format` to fix) | ESLint 9 + Prettier over `core`, `apps`, `packages`. |
| Swift shell | `(cd macos && swift build)`, `(cd macos && swift test)` | Tests in `macos/Tests/MelonTests` (archive store, cloud, profile import). |
| Engine overlay | `engine/build/35-build-framework.sh --check` | Compile check. |

CI (`.github/workflows/`): `ci.yml` runs lint, format check, package + Core build, Core tests, web build and web tests on
Ubuntu and macOS; `swift.yml` runs `swift build`; `engine-check.yml` runs the patch and header checks on a
self-hosted engine runner; `melon-service.yml` packages standalone Core runtimes.

## Running the real app in isolation

Never test against your own profile. Point every data root at a temp folder, the way `tooling/smoke.sh` does:

```bash
W=$(mktemp -d)
open -n dist/Melon.app --stderr "$W/melon.log" \
  --env MELON_FORCE_ENGINE=1 --env MELON_USER_DATA_DIR="$W/ud" --env MELON_APP_SUPPORT="$W/support" \
  --env MELON_HOME="$W/home" --env MELON_SECRET_KEY=test-key --env MELON_MOCK_KEYCHAIN=1 \
  --args --melon-open https://example.com
```

- `MELON_USER_DATA_DIR`: Chromium profile. `MELON_APP_SUPPORT`: shell files. `MELON_HOME`: Core data.
- `MELON_SECRET_KEY` and `MELON_MOCK_KEYCHAIN=1` avoid Keychain prompts, which otherwise block a fresh build at launch.
- Chromium allows one browser process per user-data dir. A second instance on the same dir hands off to the first and
  exits, so quit other Melon instances or use a separate `MELON_USER_DATA_DIR`.

## Smoke suite

```bash
tooling/smoke.sh                 # all checks
tooling/smoke.sh boot settings   # some checks: boot settings flags password migration
```

Needs a built `dist/Melon.app` (with the engine), `python3` and `sqlite3`. It launches isolated instances, drives them
with `--melon-eval`, and fails on a crash, a blank page or a known regression. No Accessibility permission needed.

`tooling/stress-teardown.sh [iterations]` repeatedly opens and closes DevTools, tabs and an extension popup and fails if
Melon dies (needs Accessibility permission for System Events).

## Screenshots

| Method | Use |
|---|---|
| `--melon-shot <path>` | Capture the window about 4 s after launch at 1440x900. Deterministic; good for CI-style checks. |
| `kill -USR1 <pid>` | Capture now, to `$MELON_SHOT_PATH` (default `/tmp/melon-shot.png`). Set the variable at launch. |
| `tooling/screenshot.sh [out.png]` | Capture the live window with `screencapture -l` (needs Screen Recording permission for your terminal). |
| `tooling/shot.sh [out.png] [url]` | Rebuild the app, relaunch it on `url`, capture. Uses your normal profile. |

The in-app captures (`Capture.swift`) draw the main window's content view with `cacheDisplay` and composite each engine
pane from a Chromium compositor read-back, so they need no Screen Recording permission. They don't include separate
windows such as popovers or menus; use `screencapture -l` for those.

## Driving a running app

- `--melon-eval "<js>"` runs JS in the active tab and writes the result to a file (see [building.md](building.md#launch-flags)).
  The result is JSON-encoded by the engine: return an object, not `JSON.stringify(...)`.
- `--melon-dump-ax` or `kill -USR2 <pid>` prints the native accessibility tree to stderr, which is the easiest way for
  an agent to see what's on screen without a screenshot.
- `--melon-test-*` flags build specific UI states (splits, grids, tool panes, the tab switcher). See
  [building.md](building.md#launch-flags).

## Logs

- **Shell**: `NSLog` lines prefixed `[Melon]`. Visible when you run `dist/Melon.app/Contents/MacOS/Melon` from a terminal,
  or in the file given to `open --stderr <file>`.
- **Engine**: lines prefixed `[MelonEngine]` plus Chromium's own logging, on the same stderr. Success marker:
  `engine live`. `MELON_EXT_VMODULE=1` turns on extension logging.
- **Core**: its stdout/stderr is forwarded to the shell's stderr with a `[core]` prefix. Module warnings look like
  `[melon-service:<tag>] …`. Set `MELON_DEBUG=1` for errors that are normally ignored.
- Grep for trouble: `grep -iE "FATAL|Check failed|SIGSEGV|undefined symbol" melon.log`.

Common failures:

| Symptom | Likely cause |
|---|---|
| Log says `engine framework not loaded — using WKWebView fallback` | `engine/build/out/Melon.framework` missing when `build-app.sh` ran, or `MELON_NO_ENGINE=1`. |
| Window never appears after a rebuild | A Keychain prompt is waiting. Approve it, or launch with `MELON_SECRET_KEY`. |
| `Core not found — build it with pnpm build:core` | `core/dist/index.js` missing, or the app isn't inside a checkout. Set `MELON_CORE_ENTRY`. |
| `Core protocol mismatch` | Shell and Core disagree on `CORE_PROTOCOL`; rebuild both. |
| Tool tab shows `Melon web workspace not built` | Run `pnpm --filter @melon/browser-chrome build`. |
| A tool's call fails with `permission_denied` | The method isn't in that tool's `TOOL_CAPS` (`core/src/capabilities.ts`). |
| Terminal or durable state silently missing | Core's native addons were built for a different Node ABI. Rebuild the Core with the Node that runs it (`core/dist/.node`, `MELON_NODE`). |

Engine-specific notes (crash causes, how the embedding works) are in [engine/EMBEDDING_STATUS.md](../../engine/EMBEDDING_STATUS.md).

## Checks in a real browser

These need Chrome (or `CHROME=/path/to/a/chromium`) and run in CI:

| Command | What it checks |
|---|---|
| `node tooling/test-sanitize.mjs` | Untrusted Markdown, diagrams and SVG |
| `node tooling/test-content-rules.mjs` | The ad and tracker blocker's rules, link cleaning, Global Privacy Control |
| `node tooling/check-speed.mjs` | The Core's start and memory, and the code each tool loads, against `tooling/speed-budgets.json` |

`node tooling/check-phishing.mjs` says how many of the newest phishing sites Melon's list blocks. Run it when the lists change.
