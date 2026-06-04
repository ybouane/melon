# Commander

An AI-first, project-centric, Chromium-based browser — Arc + VS Code + Obsidian + Claude Code + git client fused into one workspace.

This repository implements the architecture defined in [PLAN.md](PLAN.md). **Read the plan first** — it is the source of truth for product, UX, and technical decisions.

## Architecture (four cooperating layers — see [PLAN.md §2](PLAN.md))

```
macos/    Native macOS shell — Swift, AppKit-cored + SwiftUI islands.
          Owns windows, the native sidebar/omnibar/toolbars/controls,
          embeds the engine's Chromium views as NSViews, launches the Core.

engine/   Chromium fork (ungoogled-chromium) — patches + overlay + build automation.
          Full //extensions MV3 via the Web-Store proxy, macOS notarization.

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
the Vite dev server. In production they are rendered by the embedded ungoogled-chromium engine —
**no Electron, no second runtime** ([PLAN.md §8](PLAN.md)).

### Native shell (macOS) — requires Xcode 16+

```bash
cd macos
swift build                # or: open the Xcode project
```

The shell launches the Core and embeds the engine's Chromium views. Until the engine
is built, the shell runs in **dev-host mode** (loads the web apps from the Vite dev
server / a bundled static build) so the native chrome can be developed against real apps.

### Engine (ungoogled-chromium fork) — long pole: hours of compile, tens of GB

```bash
cd engine
./build/00-bootstrap.sh    # fetch depot_tools + ungoogled-chromium + ungoogled-chromium
./build/10-sync.sh         # gclient sync (large download)
./build/20-apply.sh        # apply Commander patches + overlay
./build/30-build.sh        # gn gen + ninja (hours)
./build/40-package.sh      # sign + notarize (Developer ID)
```

See [engine/README.md](engine/README.md) for the full fork-and-track workflow.

## Repository layout

See [PLAN.md §2.4](PLAN.md). Top level: `engine/`, `macos/`, `core/`, `apps/`, `packages/`, `docs/`, `tooling/`, `examples/`.

## Status

This is an in-progress implementation of the plan. See [docs/STATUS.md](docs/STATUS.md)
for what currently builds, runs, and is verified vs. what is scaffolded.

## License

The engine layer (ungoogled-chromium-derived) is **GPL-3.0**. The Workspace (Core, apps, packages)
and the native shell are kept in separate processes so they may carry their own license;
the IPC boundary is the separation line ([PLAN.md §15, §18.3](PLAN.md)). Pending legal review.
