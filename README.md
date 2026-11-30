Built by **[@ybouane](https://x.com/ybouane)** · see also [FlashRaw](https://flashraw.ybouane.com) ·
[LightFlow](https://lightflow.dev) · [ImageFlow](https://imageflow.dev)

# Melon

[![Melon: every project, its own world](assets/readme/banner.png)](https://melon.surf)

**The browser where every project is its own world.** **[⬇ Download Melon](https://melon.surf)** ·
[melon.surf](https://melon.surf)

Real Chromium · Manifest V3 extensions · Claude & Codex · Local or over SSH · Synced across devices · Open source

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Chromium 158](https://img.shields.io/badge/Chromium-158-4285F4.svg)](engine/README.md)
[![macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)](https://melon.surf)

Melon is a Chromium browser built around **Spaces**. Each Space is a project: its tabs, terminal, editor, git and
AI agents live together, opened in the right folder. Switch projects from the sidebar and everything switches with
you.

![Melon with a three-pane split view: an article, a shop and a pull request side by side](assets/readme/split-view.jpg)

## A Space is a project, not a pile of tabs

Point a Space at a folder or a server and Melon keeps that project together: its tabs, its tools, its logins.

- **Local folders.** Bind a Space to any folder. The terminal opens there, git treats it as the repo, and agents use
  it as their working directory.
- **Remote over SSH.** Pick a host from your SSH config. Terminal, files, git, search and language servers run on the
  server through the same tools.
- **Separate profiles.** Each Space keeps its own cookies, logins and site data, so client work and personal
  accounts never mix.
- **Split into a grid.** Pages and tools side by side, stacked or nested, with drag-to-split and resizable panes.
  Layouts are saved.
- **Every Space wears its own colour.** Flat or Glass, dark or light, then a colour. Glass lets the desktop show
  through.

## The apps you alt-tab to, as tabs

Every Space comes with tools that open like any other tab, already pointed at the project. Put the terminal next to
the docs, or the editor beside your local preview.

| | |
|---|---|
| **Terminal** | GPU-rendered, with clickable file paths, find and saved scrollback. |
| **Editor** | Monaco, the editor inside VS Code, with real language servers. |
| **Files** | An explorer with git badges, quick search and drag-and-drop. |
| **Git** | Stage, commit, diff, branch, worktrees and pull requests. |
| **Agents** | Claude and Codex, in a tab, in the project folder. |
| **Notes** | Markdown with backlinks, next to the work it is about. |
| **Search** | Ripgrep and fuzzy find across the whole project. |
| **Capture** | Regions, full pages and screen recordings, annotated. |

## Claude and Codex, already in the right folder

Open an agent from a Space and it starts in that project. No `cd`, no pasted paths, no guessing which repo it is
touching. Approve tool calls inline, attach images, follow its reasoning, and review every change it made.

![The Claude agent tab answering a question about a diagram, with a table, code and the image inline](assets/readme/agent.jpg)

## A real browser

Melon embeds genuine Chromium, built from [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium),
so the whole web platform works: Manifest V3 extensions from the Chrome Web Store, DevTools, `chrome://` pages, the
password manager, autofill, WebAuthn security keys, picture-in-picture and media. The window around it is native
Swift and AppKit, not Electron.

## Get Melon

**[Download Melon](https://melon.surf)** for macOS (Apple silicon). It updates itself, and an optional
account syncs your Spaces across devices.

Or build it from source: the [contributor guide](docs/guide/README.md) covers the web tools, the Core, the native
shell and the Chromium engine. A self-build is the complete browser, without the cloud features.

## How it's built

```
macos/    Native shell: Swift, AppKit + SwiftUI. Window, sidebar, tabs, omnibox, Spaces.
engine/   Chromium, embedded as Melon.framework: ungoogled-chromium + a small Melon patch layer + the embedder.
core/     The Core: Node + TypeScript. Spaces, terminal, files, git, agents, search, over a local socket.
apps/     The web tools (React + Vite), each served from its own melon://<tool> origin.
packages/ Shared types, RPC protocol, layout and UI.
```

Start with [AGENTS.md](AGENTS.md) and [docs/guide/](docs/guide/README.md): building, architecture, web tools,
extension recipes, testing and updating Chromium.

## License

Melon is licensed under the [Apache License 2.0](LICENSE): the shell, the engine overlay and patches, the Core, the
web tools and the packages. It builds on Chromium and ungoogled-chromium, which keep their own BSD-style licenses
and third-party notices (see [NOTICE](NOTICE)).

The Melon name and logo are not covered by the license; forks must use their own.

**Credits:** [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium) (base) and
[ungoogled-chromium-macos](https://github.com/ungoogled-software/ungoogled-chromium-macos) (macOS
packaging).
