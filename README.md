# Melon

An AI-first, project-centric, Chromium-based browser — Arc + VS Code + Obsidian + Claude Code + git client fused into one workspace.

This repository implements the architecture defined in [PLAN.md](PLAN.md). **Read the plan first** — it is the source of truth for product, UX, and technical decisions.

**Contributing or customizing (people and coding agents):** start with [AGENTS.md](AGENTS.md), then the
contributor guide in [docs/guide/](docs/guide/README.md) (building, architecture, web tools, extension recipes,
testing, updating Chromium).

## Architecture (four cooperating layers — see [PLAN.md §2](PLAN.md))

```
macos/    Native macOS shell — Swift, AppKit-cored + SwiftUI islands.
          Owns windows, the native sidebar/omnibar/toolbars/controls,
          embeds the engine's Chromium views as NSViews, launches the Core.

engine/   Chromium fork — based on ungoogled-chromium (de-Googled Chromium),
          + a small set of Melon patches: chrome://melon overlay and keyless
          Web-Store extension enablement (derived from ungoogled-chromium, GPL-3.0).
          Patches + overlay + build automation; macOS packaging/notarization.

core/     The Core — Node + TypeScript. One independent module per app
          (spaces · fs · git · pty · agents · search · notes · tasks · mcp),
          plus the state-sync/intents bridge. The only layer that touches the OS.

apps/     Web-based content surfaces (React + TS + Vite): browser-chrome,
          editor (Monaco), terminal (xterm), git, agents, files, notes,
          tasks, preview, logs, docs. Rendered by the single Chromium engine.

packages/ Shared libs: types · rpc-protocol · layout (visual/Dockview) ·
          agent-adapters · ui (design system).
```

The single most important idea: **the Workspace (Core + web apps) is decoupled from the Engine (Chromium fork + native shell)**, so the Workspace can be built and run before the Engine is ready, and survives if the fork stalls ([PLAN.md §18.2](PLAN.md)).

## Build & run

### Workspace (Core + web apps) — buildable today, no engine required

```bash
corepack enable && corepack prepare pnpm@9 --activate
pnpm install
pnpm build                 # builds packages → core → apps
pnpm dev:core              # runs the Core (WS sync bridge + modules)
pnpm dev:host              # runs the browser-chrome web UI (Vite dev server)
```

During development the web apps can be previewed in any Chromium browser pointed at
the Vite dev server. In production they are rendered by the embedded engine (the
ungoogled-chromium fork) — **no Electron, no second runtime** ([PLAN.md §8](PLAN.md)).

### Native shell (macOS) — requires Xcode 16+

```bash
cd macos
swift build                # or: open the Xcode project
```

The shell launches the Core and embeds the engine's Chromium views. Until the engine
is built, the shell runs in **dev-host mode** (loads the web apps from the Vite dev
server / a bundled static build) so the native chrome can be developed against real apps.

### Engine (ungoogled-chromium fork) — long pole: hours of compile, tens of GB

Melon is **based on ungoogled-chromium** (built via ungoogled-chromium-macos), with a small
Melon patch layer on top. Engines updates are tracked, not hard-forked, so each Chromium bump
stays cheap (see [docs/adr/0001-engine-base.md](docs/adr/0001-engine-base.md)).

```bash
cd engine
./build/00-bootstrap.sh --install        # deps + clone depot_tools + ungoogled-chromium-macos
./build/10-sync.sh                       # download Chromium source (tens of GB)
MELON_INTEGRATE=1 ./build/20-apply.sh    # ungoogled patches + Melon patches (chrome://melon, extensions)
./build/25-configure.sh                  # args.gn + gn gen
./build/30-build.sh                      # ninja (hours)
./build/40-package.sh                    # sign + package
./branding/apply-branding.sh             # Chromium.app → Melon.app
./build/update-engine.sh [tag]           # later: bump to a newer ungoogled release
```

See [engine/README.md](engine/README.md) for the full track-upstream workflow and
[engine/patches/melon/README.md](engine/patches/melon/README.md) for the patch set.

## Repository layout

See [PLAN.md §2.4](PLAN.md). Top level: `engine/`, `macos/`, `core/`, `apps/`, `packages/`, `docs/`, `tooling/`, `examples/`.

## Status

This is an in-progress implementation of the plan. See [docs/STATUS.md](docs/STATUS.md)
for what currently builds, runs, and is verified vs. what is scaffolded.

## License

The engine layer is **GPL-3.0** — Melon is based on **ungoogled-chromium** (BSD-3 + Chromium's
licenses) and includes a few patches **derived from ungoogled-chromium** (GPL-3.0), so the engine layer is
GPL-3.0 as a whole. The Workspace (Core, apps, packages) and the native shell run in **separate
processes** so they may carry their own license; the IPC boundary is the separation line
([PLAN.md §15, §18.3](PLAN.md)). Pending legal review.

**Credits:** [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium) (base),
[ungoogled-chromium-macos](https://github.com/ungoogled-software/ungoogled-chromium-macos) (macOS
packaging), and [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium) (the keyless Web-Store enablement
patches we adapt).
