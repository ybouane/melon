# Melon Engine — based on ungoogled-chromium

Melon's browser engine is a fork of **[ungoogled-chromium](https://github.com/ungoogled-software/ungoogled-chromium)**
(de-Googled Chromium), built via its macOS packaging repo
**[ungoogled-chromium-macos](https://github.com/ungoogled-software/ungoogled-chromium-macos)**, with a
small **Melon patch layer** on top:

- **The embedder** (`overlay/melon/embedder/`) — builds `Melon.framework`: bare `WebContents` hosted in NSViews
  ("Mode B", no Chrome `Browser` window), the `melon://` scheme relay to the Core, and the ObjC `MelonEngine` class
  the Swift shell talks to. See [`EMBEDDING_STATUS.md`](EMBEDDING_STATUS.md).
- **`chrome://melon`** — a legacy privileged WebUI host (`overlay/chrome/browser/melon/`). Its registration patches
  (`patches/0001`, `0002`) are unused templates; the product serves its tools through `melon://<tool>` instead.
- **Keyless Web-Store extensions** — the overlay hooks "Add to Chrome" on the Web Store, downloads the
  CRX straight from Google's update endpoint and installs/updates it itself (**no API key, no proxy
  server**); `patches/melon/0003` advertises the Chrome brand so the store offers the install button
  (rationale: [`../docs/adr/0001-engine-base.md`](../docs/adr/0001-engine-base.md)).
- **Melon branding** — `branding/apply-branding.sh` → `Melon.app`.

We **track** ungoogled upstream and keep our surface tiny/additive so each Chromium bump stays
cheap. We do *not* hard-fork.

## Quick start — the `./toolkit` CLI

One friendly entry point with an interactive menu (a build chart + live progress) or subcommands.

```bash
cd engine
./toolkit            # interactive menu
./toolkit map        # just print the chart + where you are
./toolkit all 0      # one-shot FULL build of vanilla ungoogled  (recommended first smoke test)
./toolkit all        # one-shot FULL build WITH the Melon layer (chrome://melon + extensions)
./toolkit update     # later: bump to a newer ungoogled release
```

### The build pipeline (A → Z)

```
  stage                 option(s)      what happens
  ① set up toolchain     2 bootstrap    install deps + clone the engine repo
  ② pick a version       3 version      pin a tag · latest (auto-update) · dev branch
  ③ get Chromium         4 sync         download the source tree (tens of GB)
  ④ apply patches        5 or 6         5 = ungoogled only · 6 = + Melon (chrome://melon, extensions)
  ⑤ configure            7 configure    gn gen → build.ninja
  ⑥ compile              8 build        ninja  (HOURS)
  ⑦ package              9 package      assemble the app / .dmg
  ⑧ brand               10 brand        → Melon.app
  ─────────────────────────────────────────────────────────────────
  do it all:  11 = ①→⑧ vanilla ungoogled   ·   12 = ①→⑧ with Melon
  upkeep:      1 doctor   ·   13 update (newer release)   ·   14 clean
```

The menu shows a **progress line** (✓/○ for clone · sync · patch · configure · build · brand) and a
**▸ next** hint, so you always know which option to run next.

### Version policy (auto-update)
`UC_MACOS_REF` in `config.env`: **`latest`** = newest release each build (auto-update, default) ·
**`default`** = dev branch · a pinned tag like `157.0.8103.78-1.1` = reproducible. Set it via
menu option **3** (or `./toolkit version <tag>`).

## Bumping Chromium (automation)

Three helper scripts make a bump cheap and surface breakage early (all in `engine/build/`, run from `engine/`):

| Script | What it does | Needs |
|---|---|---|
| `check-patches.sh [SRC]` | Dry-runs every Melon patch (`patches/melon/*.patch`, `patches/*.patch`) against the synced tree. Detects state: `applied` (reverse dry-run ok), `clean` (would apply), `REJECT` (prints the failing hunks). Read-only; exit 1 on any reject. | synced tree |
| `api-churn-report.sh [SRC]` | Verifies every `#include "..."` in `overlay/melon/embedder/*` still resolves to a header in the tree (with a "moved?" hint). Read-only, ~1 s; catches renamed/removed headers before a long compile. | synced tree |
| `bump-chromium.sh [TAG] [--plan] [--skip-sync] [--skip-ungoogled] [--no-check]` | pin newest release tag -> bootstrap -> sync -> ungoogled stage only (`MELON_STAGE=ungoogled 20-apply.sh`) -> **patch dry-run (stops on rejects)** -> Melon stage (`MELON_STAGE=melon`) -> header check -> configure -> `--check`. Never runs the full relink. | network, hours |

Typical flow: `./build/bump-chromium.sh --plan`, then `./build/bump-chromium.sh`; if it stops on rejects, refresh the
patches and resume with `./build/bump-chromium.sh <TAG> --skip-ungoogled`. CI: `.github/workflows/engine-check.yml`
runs the two fast checks nightly on a self-hosted macOS runner (label `melon-engine`); GitHub-hosted runners cannot
hold a Chromium tree.

## Cost
The Chromium source is **tens of GB** and a full build takes **hours**; run it on a machine with plenty of disk.
Everything else in the repo (Core, web tools, native shell) builds without the engine; the shell falls back to a
WKWebView host for UI work (not the product).

## Build dependencies
The build scripts need more than git/python (they start with `greadlink -f "$0"`). Bootstrap
**preflights** them and can install via Homebrew (`./toolkit` option 2, or `./build/00-bootstrap.sh --install`):
coreutils (`greadlink`), gnu-sed, wget, ninja, **python@3.13** (gclient needs ≥3.11.4), the Metal
toolchain, and `brew unlink binutils` if linked. `build/_common.sh` also puts a **standard ninja**
ahead of the jobserver-pipe ninja that pyenv/depot_tools ship (which otherwise silently no-ops the
gn bootstrap), and raises `ulimit`.

## Layout
```
engine/
├── toolkit            # the CLI (menu + chart + subcommands)  ← start here
├── config.env         # UC_MACOS_REF (version policy), repo URLs, target cpu
├── build/
│   ├── _common.sh     # toolchain selection (python@3.13, standard ninja, ulimit)
│   ├── _repo.sh       # resolve/checkout the ungoogled-chromium-macos ref (default branch = master)
│   ├── 00-bootstrap.sh · 10-sync.sh · 20-apply.sh · 25-configure.sh · 30-build.sh · 40-package.sh
│   ├── gen-melon-resources.sh   # packs the web app into a grit bundle for chrome://melon
│   └── update-engine.sh         # bump to a newer ungoogled release
├── patches/           # embedder plumbing patches (0003-0007; 0001/0002 are unused templates) + uc-macos/ diffs
├── patches/melon/     # Melon's Chromium patches (Web-Store brand, Mode B crash fixes, bundle id, …)
├── overlay/           # added source, mirrors the Chromium tree; melon/embedder/ is the embedder
└── branding/          # apply-branding.sh → Melon.app
```

## Build vanilla first, then add Melon
Build vanilla ungoogled first to validate the base + toolchain (menu **11** / `./toolkit all 0`).
Then layer Melon in (menu **12** / `./toolkit all`): `20-apply` copies `overlay/` into the tree and applies
`patches/melon/*` (each patch is applied only if a dry run succeeds). After a Chromium bump a patch may need a
context refresh; see [`patches/melon/README.md`](patches/melon/README.md). The framework itself is linked by
`build/35-build-framework.sh`, and `tooling/build-app.sh` embeds it into `dist/Melon.app`.

## Signing
`branding/apply-branding.sh` re-signs ad hoc for local launch. Packaging for distribution is outside the scope of
this directory.

## Verification
The engine is healthy when the app launches with `MELON_FORCE_ENGINE=1`, renders real sites, installs and runs a
Web-Store MV3 extension, opens `chrome://` pages, and survives an upstream bump (`build/bump-chromium.sh`).
