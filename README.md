Built by **[@ybouane](https://x.com/ybouane)** · see also [FlashRaw](https://flashraw.ybouane.com) ·
[LightFlow](https://lightflow.dev) · [ImageFlow](https://imageflow.dev)

# Melon

[![Melon: every project, its own world](assets/readme/banner.png)](https://melon.surf)

**The browser where every project is its own world.**

[**⬇ Download Melon**](https://melon.surf) · [melon.surf](https://melon.surf)

Real Chromium · Manifest V3 extensions · Claude & Codex · Your own servers · End-to-end encrypted sync · Open source

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Chromium 158](https://img.shields.io/badge/Chromium-158-4285F4.svg)](engine/README.md)
[![macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)](https://melon.surf)

Melon is a Chromium browser built around **Spaces**. A Space is a project: its tabs, terminal, editor, git and AI
agents live together, opened in the right folder. Switch projects from the sidebar and everything switches with you.

[![Watch the 36-second tour of Melon on YouTube](assets/readme/demo-poster.jpg)](https://www.youtube.com/watch?v=NgGz8fZeH3g)

<p align="center"><sub>▶ <a href="https://www.youtube.com/watch?v=NgGz8fZeH3g">Watch the 36-second tour on YouTube</a></sub></p>

![A Space for the atlas repo: the editor on src/upload.ts split with a terminal running npm test, the project's pages and tools in the sidebar](assets/readme/workspace.jpg)

## Why

A normal day on one project is a browser window for localhost and the docs, an editor, a terminal or three, an agent,
and a git client. Three projects later it's nine windows across seven apps, and every switch starts with finding the
right ones. Melon keeps each project's windows in one place:

| Before: nine windows, seven apps | After: three Spaces |
|---|---|
| Chrome (localhost:5173), VS Code, Terminal, Claude Code | 🍉 **atlas**: the local preview, `limits.ts`, a terminal and a Claude agent, in the repo folder |
| Terminal (`ssh deploy@eu-1`), Chrome (Grafana), Codex | 🛰️ **api · eu-1**: a Space on the server itself, with its terminal, dashboards and a Codex agent |
| Safari (flights, the loft), Notes | ✈️ **Lisbon trip**: the tabs and a note, with their own logins |

## A Space is a project, not a pile of tabs

![Every project, its own world: a Lisbon trip, a shop, a SaaS and a book, each in its own Space](assets/readme/banners/melon-1-spaces.jpg)

Point a Space at a folder on this computer, another of your computers, or a server. Melon keeps that project together:
its tabs, its tools, its logins.

- **Local folders.** The terminal opens there, git treats it as the repo, and agents use it as their working directory.
- **Your own servers.** Pick a host from your SSH config. Terminal, files, git, search and language servers run on the
  server through the same tools (see [Your servers, from anywhere](#your-servers-from-anywhere)).
- **Separate profiles.** Each Space keeps its own cookies, logins and site data, so client work and personal accounts
  never mix.
- **Split into a grid.** Pages and tools side by side, stacked or nested, with drag-to-split and resizable panes.
  Layouts are saved.
- **Every Space wears its own colour.** Flat or Glass, dark or light, then a colour. Glass lets the desktop show
  through.

### Make it yours

Glass or Flat, light or dark, a colour and an icon for every Space, a see-through slider, and the address bar, tab rows,
page margin and corners the way you like them. Every look option stays customizable.

![Make it yours: the Space editor with the Flat and Glass styles, dark and light, colours, the see-through slider and icons](assets/readme/banners/melon-2-glass.jpg)

## The apps you alt-tab to, as tabs

Every Space comes with tools that open like any other tab, already pointed at the project. Put the terminal next to the
docs, or the editor beside your local preview.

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

Tool tabs keep their place across restarts (the folder you were in, the file and diff you had open), and they follow
the Space: on a remote Space the same tabs run against the server.

![The Git tool showing an unstaged change to src/limits.ts as a word-level diff, with the commit box below](assets/readme/git.jpg)

## Claude and Codex, already in the right folder

Open an agent from a Space and it starts in that project. No `cd`, no pasted paths, no guessing which repo it is
touching. Approve tool calls inline, attach images, follow its reasoning, and review every change it made. Agents run on
the official Claude Agent SDK and Codex with your own subscription, and Melon can pick up sessions you started in a
terminal.

![The Claude agent tab answering a question about a diagram, with a table, code and the image inline](assets/readme/agent.jpg)

## Your servers, from anywhere

Set a server up once over SSH and every one of your devices can reach it afterwards, without a VPN and without opening
a port. Terminals and agents keep running on the server when you close the laptop, and you pick them up on any device.

- **Private by construction.** Devices talk to the server directly over a [Noise](https://noiseprotocol.org)
  session that is encrypted end to end between the device and the server. The network, the tunnel provider and Melon's
  own service are all treated as untrusted pipes, and none of them can read the traffic.
- **The server decides who gets in.** Each server keeps its own list of approved devices and checks it on every call.
  A new device is approved on one you already trust, and revoking a device cuts its live connections immediately.
- **Pinned identity.** A device remembers the server's key the first time it connects and verifies it again inside
  every handshake. An address from a QR code, a cache or the cloud is only a hint; a server presenting another
  identity is refused.
- **No Melon relay.** Traffic never passes through a Melon-operated server. The optional cloud account only stores the
  server's address, encrypted, so your other devices can find it.

![Your servers, from anywhere: a Space on prod-eu-1 with its terminal and files, and the connection card showing an end-to-end encrypted Cloudflare tunnel](assets/readme/banners/melon-5-servers.jpg)

The design is in [docs/MELON-REMOTE.md](docs/MELON-REMOTE.md) and the byte-level protocol in
[docs/REMOTE-PROTOCOL.md](docs/REMOTE-PROTOCOL.md).

## Your Spaces, on every device

An optional Melon account syncs your Spaces, tabs, history, extensions and passwords between your devices. **Sync is
end-to-end encrypted: the sync service stores your data but cannot read it.**

- **Only your devices hold the keys.** Everything is sealed on the device with an account key before it leaves. The
  service sees ciphertext, not your tabs, history or passwords.
- **New devices need your approval.** Add one by confirming a short code on a device that already has the key, or use
  the 24-word recovery key you were shown at setup. Removing a device rotates the key, so it can't read anything new.
- **Optional, and yours to delete.** Melon works fully without an account, and deleting the account deletes the
  synced data. Individual Spaces can opt out and stay on the computer.
- **Open cryptography.** The vault design (ChaCha20-Poly1305 records, HKDF-derived keys, HPKE for key hand-off) is
  specified in [docs/SYNC-E2E.md](docs/SYNC-E2E.md), and the code is here to read.

Melon Mobile, an iPhone companion that opens the same Spaces and attaches to the same terminals and agents, lives in
[`ios/`](ios).

| | |
|---|---|
| ![Your Spaces, on every device: the Lisbon Space on the Mac and Melon Mobile on the iPhone](assets/readme/banners/melon-6-sync.jpg) | ![Private by design: Melon's Privacy settings](assets/readme/banners/melon-8-privacy.jpg) |

## A real browser

![Three panes side by side in one window: an article, a shop and a pull request](assets/readme/split-view.jpg)

Melon embeds genuine Chromium, built from [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium),
so the whole web platform works: Manifest V3 extensions from the Chrome Web Store, DevTools, `chrome://` pages, the
password manager, autofill, WebAuthn security keys, picture-in-picture and media. Import from Arc, Chrome, Brave, Edge
and Safari. Built-in ad and tracker blocking is on by default. The window around it is native Swift and AppKit, not
Electron.

## Get Melon

**[Download Melon](https://melon.surf)** for macOS (Apple silicon). It updates itself. Free and open source.

## Build it yourself

![Read every line: the Melon repository open in Melon, with the vault code, the file tree and git log](assets/readme/banners/melon-7-opensource.jpg)

A self-build is the complete browser without the optional cloud features: no account, no sync, and no network
traffic to Melon's services.

**You need:** macOS 13+ on Apple silicon, Xcode 16+ (Swift 5.9+), Node.js 22.13+ and pnpm 9 (via corepack).
The engine step is the long one; see [docs/guide/building.md](docs/guide/building.md#3-engine) for details and
for changing overlay code without a full relink.

```bash
# 1. TypeScript: shared packages, the Core and the web tools (a minute or two)
corepack enable && corepack prepare pnpm@9 --activate
pnpm install
pnpm build

# 2. Engine: Chromium as Melon.framework (once, or when engine/ C++ changes; many hours, tens of GB)
cd engine
./build/00-bootstrap.sh --install && ./build/10-sync.sh    # dependencies, then fetch the Chromium source
MELON_INTEGRATE=1 ./build/20-apply.sh && ./build/25-configure.sh
./build/30-build.sh && ./build/35-build-framework.sh       # build Chromium, then link Melon.framework
cd ..

# 3. Assemble, sign and run
./tooling/build-app.sh                       # swift build + embed framework -> dist/Melon.app
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon
```

Working on one layer only? The loop is short:

| You are changing | Do this |
|---|---|
| A web tool (`apps/`, `packages/`) | `pnpm dev:host` for the Vite dev server, or `pnpm build:apps` |
| The Core (`core/`) | `pnpm dev:core`, tests with `cd core && npm test` |
| The Swift shell (`macos/`) | `cd macos && swift build`, then `./tooling/build-app.sh` |
| The engine overlay (`engine/overlay/`) | `engine/build/35-build-framework.sh --check`, then the full relink |

`pnpm typecheck`, `pnpm lint` and `pnpm test` run across the workspace. Everything is spelled out in
[docs/guide/building.md](docs/guide/building.md), including environment variables and launch flags.

## Gallery

| | |
|---|---|
| ![The apps you alt-tab to, as tabs: editor, terminal and git side by side](assets/readme/banners/melon-3-tools.jpg) | ![Claude and Codex, already in the right folder](assets/readme/banners/melon-4-agents.jpg) |

## How it's built

Four layers, each one replaceable on its own:

```
 Swift shell (macos/)         window, sidebar, tabs, omnibox, Spaces       AppKit + SwiftUI
        │  MelonEngineProtocol (loaded with NSClassFromString)
 Engine (engine/)             Chromium as Melon.framework, "Mode B":       ungoogled-chromium + overlay
        │                     bare WebContents, no Browser/BrowserView
        │  melon:// scheme -> in-process URL loader -> unix socket (no TCP port)
 Core (core/)                 spaces, pty, agents, fs, git, lsp, search    Node + TypeScript
        │  RPC, capability-gated per tool origin
 Web tools (apps/, packages/) terminal, editor, files, git, agents, ...    React + Vite, one melon://<tool> origin each
```

```
macos/    Native shell: Swift, AppKit + SwiftUI. Window, sidebar, tabs, omnibox, Spaces.
engine/   Chromium, embedded as Melon.framework: ungoogled-chromium + a small Melon patch layer + the embedder.
core/     The Core: Node + TypeScript. Spaces, terminal, files, git, agents, search, remote servers.
apps/     The web tools (React + Vite), each served from its own melon://<tool> origin.
packages/ Shared types, RPC protocol, layout, UI and the vault crypto.
ios/      Melon Mobile for iPhone.
tooling/  Build, packaging and test scripts.
docs/     Design documents and the contributor guide.
```

Each tool loads from its **own origin** (`melon://terminal`, `melon://editor`, ...). The engine relays the
unforgeable request origin to the Core, which decides what that tool may call. That is the security boundary; see
[docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

## Contributing

- Start with [AGENTS.md](AGENTS.md) (the short version and the rules) and [docs/guide/](docs/guide/README.md).
- [Architecture](docs/guide/architecture.md): which layer owns what.
- [Extending](docs/guide/extending.md): add a tool, an RPC method, a setting or an engine call.
- [Testing and debugging](docs/guide/testing-and-debugging.md): verify a change, screenshots, test hooks.
- [Updating Chromium](docs/guide/updating-chromium.md): how the engine moves to a new release.
- Test with the Chromium engine (`MELON_FORCE_ENGINE=1`), not the WKWebView fallback.
- Keep engine changes additive and batch them: the framework relink is long.

Issues and pull requests are welcome.

## License

Melon is licensed under the [Apache License 2.0](LICENSE): the shell, the engine overlay and patches, the Core, the
web tools and the packages. It builds on Chromium and ungoogled-chromium, which keep their own BSD-style licenses and
third-party notices (see [NOTICE](NOTICE)).

The Melon name and logo are not covered by the license; forks must use their own.

**Credits:** [ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium) (base) and
[ungoogled-chromium-macos](https://github.com/ungoogled-software/ungoogled-chromium-macos) (macOS packaging).
