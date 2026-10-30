# Melon

An AI‑first, project‑centric, Arc‑style browser built on **real Chromium** (ungoogled), with a native
macOS shell. The repo dir is historically named `commander`; the product is **Melon**.

## Vision & philosophy

- **A real browser, not a wrapper.** Melon embeds genuine Chromium (full web platform, MV3 extensions),
  not WKWebView. The native shell owns the *window chrome*; Chromium owns the *web*.
- **Project‑centric & AI‑first.** Work is organized into **Spaces** (a Space = a folder/repo, local or
  remote‑SSH). Each Space has web tabs **and** native web‑app "tools" (terminal, agent, editor, files,
  git, screenshot…). Agents (Claude/Codex/…) run per‑Space with the cwd pre‑set.
- **Reuse Chromium; brand on top.** Strategic rule: **reuse Chrome for everything that renders inside a
  `WebContents`** — `chrome://` WebUI pages (settings, flags, password‑manager, extensions), and the
  per‑`WebContents` content components (autofill, password engine). **Own only the window chrome and the
  bubbles that would otherwise need a `Browser`.** Custom reimplementations are a last resort: they don't
  get Chrome's updates and drift from the web. Re‑skin via string/CSS overrides, not page forks.
- **Premium, native feel.** Match Arc/Chrome polish; no compromise on quality.

## Tech stack

- **Shell** — Swift / AppKit + SwiftUI (`macos/`). Owns the window, sidebar, tab strip, omnibox, Spaces.
  **Do not switch to Electron.**
- **Engine** — Chromium embedded as `Melon.framework`, **Mode B**: bare `WebContents`, *no* `Browser`/
  `BrowserView`. Engine overlay (C++/ObjC++) lives in `engine/overlay/melon/embedder/`
  (`melon_engine.mm` is the core). Built on `ungoogled-chromium-macos`.
- **Core** — Node/TypeScript backend (`core/`), launched as a child of the shell. Serves the web tools +
  the RPC bridge over a **portless unix socket** (`melon://` transport).
- **Web tools** — React/TypeScript (`apps/browser-chrome/`, shared `packages/`). Each tool renders as a
  native web‑view tab from its **own origin** `melon://<tool>/` (unforgeable identity for capability
  gating). Built with Vite.
- Agents: `@ybouane/dash-p` (Claude, default) + `@openai/codex-sdk` (Codex). Secrets in the macOS Keychain.

## Architecture (4 layers)

1. **Swift shell** — windows/tabs/Spaces/omnibox; loads `Melon.framework` via `NSClassFromString` and
   talks to it through the `MelonEngineProtocol` bridge (`EngineBridge.swift`).
2. **Engine** — Mode‑B Chromium. Renders web pages; serves the `melon://` scheme via an in‑process
   `MelonURLLoaderFactory` that **relays to the Core over a unix socket** (no TCP port). Registers
   `melon://` as a standard/secure/CORS scheme.
3. **Core** — modules for spaces, pty/terminal, agents, fs, git, lsp, secrets, search, activity; a
   framing server on the unix socket + the RPC dispatcher (`core/src/sync/server.ts`).
4. **Web tools** — single‑pane React apps; one per `melon://<tool>` origin; connect back to the Core RPC.

Design source of truth: `PLAN.md`. Engine status: `engine/EMBEDDING_STATUS.md`.

## Key conventions

- **Per‑tool origins.** Tools load from `melon://terminal`, `melon://editor`, … (host = tool kind). The
  engine relays the unforgeable `request_initiator` origin to the Core (`x-melon-origin`); capability
  gating keys on it (`core/src/capabilities.ts`). Tool URLs must **never** render as regular tabs.
- **Internal pages** (`melon://start|history|bookmarks|settings|passwords`) are served as generated HTML
  by `MelonScheme.swift`; tool hosts + `melon://app` go through the engine→Core relay.
- **`evaluateJS`/`runJavaScript` JSON‑encodes its result** — injected scripts must return an *object*
  (not a pre‑stringified string) to avoid double‑encoding.
- **Mode B has no `Browser`** → Chrome's toolbar‑anchored UI (save bubble, autofill popup) can't be
  reused as‑is; render those natively or attach the per‑WebContents component behind a thin custom client.

## Build & run

```bash
# Web tools / Core / packages (TypeScript):
(cd apps/browser-chrome && npm run build)     # web tools
(cd core && npm run build)                     # Core
# Engine framework (only when engine C++ changed — long ThinLTO link):
engine/build/35-build-framework.sh             # full relink
engine/build/35-build-framework.sh --check     # fast compile-check (no link) — run this FIRST
# Assemble + sign the app (always, to produce a runnable bundle):
./tooling/build-app.sh                          # swift build + embed framework + sign → dist/Melon.app
open dist/Melon.app                             # or: MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon
```

Updating the Chromium base: see the **`updating-chromium`** skill (`.claude/skills/updating-chromium/`).

## Working agreements (from the project owner)

- **Commit** unstaged work in **multiple logical commits, one‑line messages, never mention AI/Claude.**
  Work on `main` directly; **no git worktrees**.
- **Always test with the Chromium engine** (`MELON_FORCE_ENGINE=1`), never the WKWebView fallback.
- **Heavy engine builds**: run the `--check` and the framework relink yourself when engine C++ changed, but
  **batch engine changes** and relink as rarely as possible (long, resource-heavy). Still give the command rather
  than auto‑running brew/pip/system‑Python installs. The framework relink is incremental after a `--check`.
- **Review before claiming done**: grep *all* call sites + check edge transitions; verify with a smoke
  screenshot (`--melon-shot <path>` at launch, or `kill -USR1 <pid>` → `MELON_SHOT_PATH`).
- Persistent agent memory lives in
  `/Users/ybouane/.claude/projects/-Volumes-ExternalSSD-Projects-SideProjects-commander/memory/`.

## Known follow‑ups

- **Password/autofill engine reuse (scoped, deferred):** attach Chrome's autofill client +
  `ChromePasswordManagerClient` per WebContents so `chrome://password-manager` holds real data. Safe
  recipe: attach `AutofillClientProvider::CreateClientForWebContents` first, then a **subclass** of
  `ChromePasswordManagerClient` that overrides `PromptUserToSaveOrUpdatePassword` (route to a native
  banner). **Do NOT** attach `ManagePasswordsUIController` (it calls `chrome::FindBrowserWithTab` → null →
  crash on login submit). Enable the `kCredentialsEnableService` pref (ungoogled defaults it off).
