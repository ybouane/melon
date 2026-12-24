# Building Melon

Melon has four parts that build separately:

| Part | Tool | Output | Typical cost |
|---|---|---|---|
| TypeScript workspace (packages, Core, web tools) | pnpm + tsc + Vite | `*/dist/` | a minute or two |
| Native shell | SwiftPM | `macos/.build/<config>/Melon` | a few minutes |
| Engine (Chromium + Melon overlay) | engine/build scripts, gn, ninja | `engine/build/out/Melon.framework` | many hours, tens of GB |
| App bundle | `tooling/build-app.sh` | `dist/Melon.app` | under a minute plus the Swift build |

The times above are rough; they were not measured for this guide except where noted.

## Prerequisites

Workspace and shell:

- macOS 13 or later (the app's `LSMinimumSystemVersion` and `Package.swift` platform are 13).
- Xcode with a Swift 5.9+ toolchain (`macos/Package.swift` is `swift-tools-version:5.9`; the root README asks for Xcode 16+).
- Node.js 22.13 or later for the Core (`engines.node` in `core/package.json`): its durable state uses the built-in
  `node:sqlite`. Packaged runtimes always ship Node 22 LTS (`tooling/package-core.mjs`), whatever Node builds them.
- pnpm 9 via corepack (`packageManager: pnpm@9.15.9`).
- `node-pty` (terminals) installs with a prebuilt binary on macOS. Packaging a Linux runtime needs no toolchain: the
  packager downloads a pinned Zig to cross-compile it.
- Nothing to install for Bun either: `tooling/bun.mjs` downloads the pinned Bun (1.4.4, SHA-256-checked) into
  `dist/.bun-cache` when the single-binary Melon Server is built or the tests run under Bun.

### Parts list (SBOM)

`node tooling/sbom.mjs [out.json]` writes what Melon ships as CycloneDX JSON: the npm packages of the Core and the web
tools, and Chromium, Bun, Node.js and cloudflared at their pinned versions. CI makes one for every change, and the
Melon Server workflow puts it beside the runtimes. Publish it with a release.

### Melon Server runtimes (`tooling/package-core.mjs`)

Each target builds in two flavors. The default (`--runtime bun`) is a **single binary**: the Core compiled with Bun into
one executable (`libexec/melon-service`, plus the `bin/melon-service` launcher), with the target's ripgrep embedded,
published under the plain arch names. `--runtime node` (or `--arch <arch>-node`) builds the Node 22 runtime it replaced,
published as `<arch>-node` for one release cycle as the installer's fallback, and still what the Mac app bundles.

```bash
node tooling/package-core.mjs --os linux --arch x64          # single binary, x86-64-v2 baseline CPU (--cpu modern: AVX2)
node tooling/package-core.mjs --os linux --arch x64-musl     # Alpine; carries lib/libstdc++ + libgcc_s
node tooling/package-core.mjs --os linux --arch x64 --runtime node   # -> …-linux-x64-node.tar.gz
cd core && npm test && npm run test:bun                      # the Core's tests on Node 22, then on Bun (one file per process)
```

Every Linux target and darwin cross-compile from a Mac. The darwin binary is signed ad hoc with the hardened runtime and
`tooling/melon.node.entitlements` (JIT), or with `MELON_RELEASE_IDENTITY`. The x64 and x64-glibc217 single binaries are
the same file (Bun's floor is glibc 2.17 on both CPUs); the names stay so each host's Node fallback is the right one.

Engine (only if you build Chromium yourself):

- Apple Silicon is the default target (`TARGET_CPU="arm64"` in `engine/config.env`).
- Xcode command line tools and the Metal toolchain (`xcodebuild -downloadComponent MetalToolchain`).
- Homebrew packages checked by `engine/build/00-bootstrap.sh`: `coreutils` (greadlink), `gnu-sed`, `wget`, `ninja`,
  `perl`, and `python@3.13` (Python 3.11.4 or newer is required) with `httplib2`, `requests`, `pillow`.
- Go, needed by Chromium's Dawn setup since M156. `engine/build/_common.sh` uses a project-local toolchain at
  `engine/ungoogled-chromium-macos/build/go/bin` if present, otherwise whatever `go` is on PATH.
- Homebrew `binutils` must not be linked (it shadows Xcode's tools).
- Optional: `sccache` or `ccache` (picked up automatically by `25-configure.sh`).
- Disk: on the maintainer's machine `engine/ungoogled-chromium-macos/build/` is about 42 GB (22 GB of that is
  `src/out/Default`). Leave generous headroom beyond that.

`00-bootstrap.sh --install` installs the missing Homebrew and pip dependencies for you. Without `--install` it only
reports what is missing.

## 1. TypeScript workspace

From the repo root:

```bash
corepack enable && corepack prepare pnpm@9 --activate
pnpm install
pnpm build                 # = build:packages, then build:core, then build:apps
```

Individual pieces:

```bash
pnpm build:packages        # packages/* (tsc -b)
pnpm build:core            # core -> core/dist; also writes core/dist/.node (path of the node that built it)
pnpm build:apps            # apps/* -> apps/browser-chrome/dist (tsc + vite build)
```

Equivalent per-directory commands also work: `(cd core && npm run build)`, `(cd apps/browser-chrome && npm run build)`.
The Core depends on the built packages, so run `build:packages` first after changing anything in `packages/`.

Why `core/dist/.node` matters: the shell launches the Core with the Node recorded there, because the native addons are
compiled for that Node's ABI. Override with `MELON_NODE=/path/to/node`.

## 2. Native shell (compile only)

```bash
cd macos
swift build                # debug
swift build -c release
```

This is a quick compile check. To get something you can run, use `tooling/build-app.sh` (step 4), which runs
`swift build` itself.

## 3. Engine

All engine scripts are run from `engine/`. They source `engine/config.env`, where `UC_MACOS_REF` pins the
ungoogled-chromium-macos release.

```bash
cd engine
./build/00-bootstrap.sh [--install]       # check deps, clone depot_tools + ungoogled-chromium-macos, check out UC_MACOS_REF
./build/10-sync.sh                        # fetch the Chromium source (large). CLEAN=1 wipes a partial tree first
MELON_INTEGRATE=1 ./build/20-apply.sh     # prune + ungoogled patches + domain substitution, then Melon overlay + patches
./build/25-configure.sh                   # write args.gn, fetch clang/rust/node, bootstrap gn, gn gen
./build/30-build.sh                       # ninja chrome chromedriver (many hours)
./build/35-build-framework.sh --check     # compile only the Melon overlay objects (fast)
./build/35-build-framework.sh             # link Melon.framework + helper apps, stage to engine/build/out/
```

Notes:

- The Chromium tree lives at `engine/ungoogled-chromium-macos/build/src`, output at `src/out/Default`.
- `20-apply.sh` is **not** re-runnable on the same tree (domain substitution edits files in place). If it fails,
  redo from a clean tree: `CLEAN=1 ./build/10-sync.sh && MELON_INTEGRATE=1 ./build/20-apply.sh`.
- `20-apply.sh` silently skips Melon patches that do not apply. Read its `! skipped` lines.
- With `MELON_INTEGRATE=1`, `20-apply.sh` also runs `pnpm --filter @melon/browser-chrome build` and
  `gen-melon-resources.sh` (the legacy `chrome://melon` resource bundle), so the TS workspace must be installed.
- `35-build-framework.sh` needs a completed `30-build.sh`: it copies paks, locales, ICU data, V8 snapshots, ANGLE/
  SwiftShader dylibs and the crashpad handler out of the built `Chromium Framework.framework`.
- `35-build-framework.sh` re-syncs `engine/overlay/melon/embedder/` into the tree and touches the files on every run,
  so you edit the overlay in the repo, never in the Chromium tree.
- `25-configure.sh` builds `args.gn` from ungoogled's `flags.gn` files plus `target_cpu` and an optional cache
  wrapper. `engine/build/args.gn` is not read by the current scripts; treat it as reference.
- `40-package.sh` and `branding/apply-branding.sh` package a standalone Chromium-style app. They are not needed to
  produce `dist/Melon.app`.
- `engine/toolkit` is an interactive menu over the same steps (`./toolkit map` prints where you are).

### Changing overlay code

For changes in `engine/overlay/melon/embedder/*`:

```bash
engine/build/35-build-framework.sh --check    # always first; iterate until clean
engine/build/35-build-framework.sh            # relink (incremental after --check, still long)
./tooling/build-app.sh                        # embed the new framework into dist/Melon.app
```

Batch engine changes and relink as rarely as you can. If you add a new `.cc`/`.mm` file, add it to the list in the
`--check` branch of `35-build-framework.sh` and to `engine/overlay/melon/embedder/BUILD.gn`. Editing `BUILD.gn`
triggers a gn regen, which can cascade into a full Chromium rebuild, so avoid it unless you are prepared for that.

## 4. Assemble the app

```bash
./tooling/build-app.sh            # release Swift build -> dist/Melon.app
./tooling/build-app.sh --debug    # debug Swift build
```

What it does (see the script for details):

1. `swift build -c release|debug` in `macos/`.
2. Creates `dist/Melon.app` with an `Info.plist` (bundle id `surf.melon.browser`) and an icon generated from `assets/`.
3. If `engine/build/out/Melon.framework` exists, copies it to `Contents/Frameworks/`. Otherwise the app uses the
   WKWebView fallback.
4. Signs inside-out (helpers, dylibs, framework, app).

Build variables:

| Variable | Effect |
|---|---|
| `MELON_NO_ENGINE=1` | Don't embed the engine. Output goes to `dist/Melon-dev.app` so it never replaces the engine app. |
| `MELON_APP_PATH=<path>` | Write the bundle somewhere else. |
| `MELON_DEV_IDENTITY=<name>` | Codesign identity for dev builds. Default: the first "Developer ID Application" identity, else "Melon Dev", else ad-hoc. |
| `MELON_RELEASE_IDENTITY=<name>` | Sign with the hardened runtime + `tooling/melon.entitlements` (for distributing your own build). |

Signing tips:

- Run `./tooling/setup-signing.sh` once to create a stable self-signed "Melon Dev" identity. With ad-hoc signing
  macOS treats every rebuild as a new app and asks for permissions again.
- A freshly re-signed build can sit windowless at launch while macOS shows a Keychain access prompt for the Core's
  secret key. Launch with `open dist/Melon.app` and approve it, or set `MELON_SECRET_KEY` for test runs.
- A self-build doesn't copy the Core into the bundle: the shell finds `core/dist/index.js` by walking up from the
  executable to the repo (or uses `MELON_CORE_ENTRY`), so run it from inside a built checkout. An official build (or
  `MELON_BUNDLE_CORE=1`) bundles a standalone runtime from `tooling/package-core.mjs --runtime node` (official Node + the
  Core; the app's Core stays on Node) and the web tools, so the app runs anywhere.

### Self-builds and official builds

`./tooling/build-app.sh` makes a **self-build**. A self-build is a complete browser. The hosted-service features
(account sign-in, sync, announcements, update checks) have no configuration in it, so they are switched off and hidden
and it never touches the network for them. Self-builds use the titanium melon icon
(`assets/melon-logo-titanium.png`). Official builds are produced separately by the maintainers; see
[docs/MELON-CLOUD.md](../MELON-CLOUD.md).

```bash
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon     # logs to this terminal
open dist/Melon.app                                          # normal launch
open dist/Melon.app --args --melon-open https://example.com  # pass launch flags through open
./tooling/run-melon.sh                                       # build packages + Core + app, then open it
```

Running the binary from a terminal shows the shell's `NSLog` output and the Core's output (prefixed `[core]`).
A healthy engine boot logs `[MelonEngine] initializeBrowserProcess (Mode B): returning to Swift; engine live.` and
`[Melon] Core ready: version … protocol 1`.

`MELON_FORCE_ENGINE=1` does not abort when the framework is missing. It makes the log say so loudly
(`MELON_FORCE_ENGINE=1 set!`). Always check the log.

### Environment variables (runtime)

All verified in the source. Paths are absolute.

| Variable | Read by | Effect |
|---|---|---|
| `MELON_FORCE_ENGINE=1` | shell | Require the engine; log loudly if it is missing. |
| `MELON_ENGINE_DIR` | shell | Extra place to look for `Melon.framework` (useful when running the SwiftPM binary directly). |
| `MELON_APP_SUPPORT` | shell | Replaces `~/Library/Application Support/Melon` for the shell's own files; also stops saving the window frame. |
| `MELON_HOME` | Core | Replaces the Core's home (default `~/Library/Application Support/Melon`). |
| `MELON_USER_DATA_DIR` | engine | Chromium `--user-data-dir` (default `~/Library/Application Support/Melon`). |
| `MELON_SECRET_KEY` | shell, Core | Use this master key for the Core's secret store instead of reading it from the Keychain. |
| `MELON_MOCK_KEYCHAIN=1` | shell, engine | Use Chromium's mock keychain and keep the cloud session in a 0600 file, so unattended test runs never hit a Keychain prompt. |
| `MELON_SOCK` | shell, engine, Core | Unix socket path between engine and Core. Default: `$TMPDIR/melon-<pid>.sock`, chosen in `main.swift`. |
| `MELON_PORT` | Core | TCP port when no socket is set (dev). Default 8787. |
| `MELON_CORE_ENTRY` | shell | Path to the Core's `index.js`. |
| `MELON_NODE` | shell | Node binary used to run the Core. |
| `MELON_WEBAPP_DIR` | Core | Directory of the built web tools (default `apps/browser-chrome/dist`). |
| `MELON_BLOCKLIST_FILE` | Core, engine | Hosts-style blocklist path. The shell sets it to `<app support>/blocklist/hosts.txt` if unset; the Core keeps it fresh and the engine's navigation throttle reads it. |
| `MELON_OPEN_URL` | shell | Open this URL instead of restoring the session (same as `--melon-open`). |
| `MELON_SHOT_PATH` | shell | Where `kill -USR1 <pid>` writes a window screenshot (default `/tmp/melon-shot.png`). |
| `MELON_UI_<pref>` | shell | Override one appearance preference for this run (for example `MELON_UI_background="glass light see=0.6"`) without touching saved defaults. |
| `MELON_DEBUG=1` | Core | Log normally-ignored errors (`logDebug`). |
| `MELON_DEBUG_UI=commandbar\|find` | shell | Open that overlay shortly after launch (same as `--melon-debug`). |
| `MELON_EXT_VMODULE` | engine | Extension logging (`1` for a default `--vmodule` pattern, or a custom pattern). |

### Launch flags

Flags are read in `AppDelegate.swift` and `MainWindowController.swift`. Most are development hooks.

| Flag | Effect |
|---|---|
| `--melon-shot <path>` | Resize the window to 1440x900 and save a screenshot about 4 s after launch. |
| `--melon-open <url>` | Open this URL instead of restoring the session. |
| `--melon-eval "<js>"` | Run JS in the active tab and write the result to `--melon-eval-out` (default `/tmp/melon-eval.txt`) after `--melon-eval-delay` seconds (default 5.5). |
| `--melon-install <id\|url>` | Install a Chrome Web Store extension on launch. |
| `--melon-loadext <path>`, `--melon-clearexts` | Load an unpacked extension / remove loaded extensions. |
| `--melon-split [3\|v\|3v]` | Open a split view (two panes, three panes, stacked). |
| `--melon-test-grid`, `--melon-test-vsplit` | Build pane-grid layouts for screenshots. |
| `--melon-test-tools agents,git,files` | Open these tools side by side. |
| `--melon-test-switcher`, `--melon-test-tabcycle`, `--melon-test-reorder`, `--melon-test-folder`, `--melon-test-pwbanner`, `--melon-test-littlearc <url>`, `--melon-test-private <url>` | Scripted UI states for screenshots and regression checks. |
| `--melon-demo` | A colored Space with pinned favorites and a few tabs. |
| `--melon-lab <hex>` | Fill the window with local sample content (used by the design audit). |
| `--melon-debug commandbar\|find` | Open that overlay after launch. |
| `--melon-open-settings` | Open the Settings window on launch. |
| `--melon-selftest` | Run the built-in self test about 5 s after launch. |
| `--melon-dump-ax` | Print the accessibility tree to stderr (also `kill -USR2 <pid>`). |

Read the handler in `MainWindowController.swift` before relying on a test flag; several open real websites.
