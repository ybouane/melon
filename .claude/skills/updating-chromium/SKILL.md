---
name: updating-chromium
description: Update Melon's Chromium base to a new ungoogled-chromium-macos release — pin the tag, re-sync source, re-apply ungoogled + Melon patches (fixing rejects), reconcile the engine overlay against changed Chromium APIs, rebuild the framework + app, and verify the engine still works. Use when bumping Chromium / ungoogled-chromium versions or when a new ungoogled-chromium-macos tag is released.
---

# Updating Chromium (Melon engine base)

Melon embeds Chromium via the **ungoogled-chromium-macos** project, layered with **Melon's own patches**
(`engine/patches/melon/`) and a compiled **engine overlay** (`engine/overlay/melon/embedder/`, Mode B —
bare `WebContents`, no `Browser`). A version bump means: re-sync Chromium, re-apply both patch layers,
**fix patch rejects and overlay compile breaks caused by Chromium API churn**, rebuild, and verify.

This is a long, mostly-mechanical process with two judgement-heavy spots: **patch rejects** (step 4) and
**overlay API breaks** (step 7). Budget hours; the full Chromium build is very large.

## Before you start

- Work on `main` (no worktrees). Commit/stash any in-progress work first.
- Disk: the Chromium source is tens of GB; the build output is large. Ensure space.
- All scripts live in `engine/build/` and are run from the `engine/` dir. `config.env` holds the pinned
  ref (`UC_MACOS_REF`). The Melon patch layer is applied only when `MELON_INTEGRATE=1`.
- Prefer to **print the command and the check** for each long step rather than spawning multi-hour builds
  unprompted; resume verification once they finish.

## Automation (use this first)

`engine/build/bump-chromium.sh` drives steps 1-5 and the step-7 `--check` in one go: it pins the newest release tag,
bootstraps, syncs, applies only the ungoogled stage, then **dry-runs every Melon patch** (`check-patches.sh`, which
prints rejecting hunks and exits non-zero) before applying the Melon layer, runs `api-churn-report.sh` (every overlay
`#include` must still exist in the tree - catches moved/removed headers in ~1 s), configures, and runs
`35-build-framework.sh --check`. Use `--plan` to preview, `--skip-ungoogled` to resume after fixing patches.
`check-patches.sh` and `api-churn-report.sh` are also safe to run any time against the current tree (read-only).
The manual steps below remain the reference for fixing what the scripts report.

## Steps

Run from `engine/`. Each step lists **what to check** and **likely corrections**.

### 1. Pin the new release
```bash
./build/update-engine.sh [TAG]      # TAG omitted = latest tag on ungoogled-chromium-macos
```
- **Check:** `config.env` now has `UC_MACOS_REF="<TAG>"`. Note the Chromium milestone the tag targets
  (the ungoogled-chromium-macos release notes / its `chromium_version` file) — you'll want it for judging
  API changes.

### 2. Checkout the tag + submodule
```bash
./build/00-bootstrap.sh             # add --install on a fresh machine for greadlink/ninja/etc.
```
- **Check:** `engine/ungoogled-chromium-macos` is at the new tag; submodules present.

### 3. Re-sync Chromium source (huge download)
```bash
CLEAN=1 ./build/10-sync.sh          # CLEAN=1 wipes a partial/old tree first
```
- **Check:** completes; `build/src/.melon_synced` exists; `build/src/third_party` is populated.
- **If it fails partway:** re-run with `CLEAN=1` (a partial gclient tree can't be reused).

### 4. Apply patches — ungoogled + Melon (judgement-heavy)
```bash
MELON_INTEGRATE=1 ./build/20-apply.sh
```
Order matters: prune → ungoogled patch series → domain substitution → **Melon patches on top**
(Melon re-enables extensions/Web-Store that ungoogled disables).
- **Check:** no patch in the ungoogled series or `engine/patches/melon/` is rejected.
- **NOT cleanly re-runnable** (domain substitution edits in place). If it fails, redo from a clean tree:
  `CLEAN=1 ./build/10-sync.sh && MELON_INTEGRATE=1 ./build/20-apply.sh`.
- **If a Melon patch rejects** (the new Chromium changed the lines it touches):
  ```bash
  cd engine/ungoogled-chromium-macos/build/src
  quilt push -f          # force-apply, leaving .rej files
  # hand-edit the target file(s) so the intent of the patch holds against the new code
  quilt refresh          # regenerate the patch from your edits
  ```
  Then **re-export** the refreshed patch back into `engine/patches/melon/` (see that dir's README).
  Read the `.rej` to understand what upstream changed; preserve the patch's *intent*, not its exact lines.

### 5. Configure (gn)
```bash
./build/25-configure.sh
```
- **Check:** gn gen succeeds. New Chromium may add/rename/remove **GN args or deps**. If gn errors on an
  unknown/!changed arg, reconcile `args.gn` / the configure script against upstream's current flags.

### 6. Full Chromium build (very long)
```bash
./build/30-build.sh
```
- **Check:** builds to completion. First failures are usually in **Chromium itself** (toolchain/deps) —
  rare if sync+configure were clean; if so it's typically a missing dep or a stale arg from step 5.

### 7. Build the engine overlay + framework (overlay API reconciliation)
```bash
./build/35-build-framework.sh --check     # FAST compile-check of the overlay only — DO THIS FIRST
```
This compiles `engine/overlay/melon/embedder/` (`melon_engine.mm`, `melon_main_delegate.mm`, …) against
the new Chromium headers. **This is where Chromium internal-API churn surfaces.**
- **Check:** `--check` compiles with no errors.
- **Likely corrections** (the overlay uses many non-stable Chromium APIs — expect some to move):
  - **Renamed/moved classes or headers** — update the `#include` and the symbol (Chromium relocates
    `chrome/browser/...`, `components/...`, `content/...` constantly). Search the new tree for the new name.
  - **Changed method signatures** (extra params, `std::optional`, `base::span`, callback shapes) — update
    call sites. The fork has its own quirks (`base::DictValue`/`base::ListValue`, `JSONReader::Read`
    needing options, `extensions::mojom::ViewType`, `SiteInstance::CreateForURL`, …); match the new headers.
  - **Removed APIs** — find the upstream replacement (check how current Chrome calls it).
  - **`WebContents`/extension/devtools/autofill/password plumbing** — these are the most churn-prone
    (the seams Melon relies on: `MelonURLLoaderFactory`, the context menu, extension popup/options,
    DevTools front-end, `WasShown`, `ChromeWebUIControllerFactory` registration; see
    `engine/overlay/melon/embedder/` and `engine/patches/melon/README.md`).
- Iterate `--check` until clean, **then** the full relink:
  ```bash
  ./build/35-build-framework.sh           # full framework link (incremental after --check)
  ```
  - **Check:** "Built + staged …/Melon.framework", no undefined symbols at link.

### 8. Branding + assemble the app
```bash
./branding/apply-branding.sh             # if present — re-skins chrome:// / strings to Melon
./tooling/build-app.sh                    # swift build + embed framework + sign → dist/Melon.app
```
- **Check:** app assembles and signs (a stable signing identity keeps Keychain approvals across rebuilds). Re-skinning Chrome's WebUI is a
  recurring cost — keep branding overrides thin (string/CSS), not page forks, so they survive bumps.

## Verify it actually works (do not skip)

Launch with the engine and smoke-test. Capture screenshots to confirm rendering.
```bash
rm -f /tmp/melon-shot.png   # and quit any Melon you started earlier
MELON_FORCE_ENGINE=1 dist/Melon.app/Contents/MacOS/Melon --melon-shot /tmp/melon-shot.png &
sleep 16; # then read /tmp/melon-shot.png   (or kill -USR1 <pid> with MELON_SHOT_PATH set)
```
Checklist (open each, screenshot, confirm it renders — not blank/crashed):
1. **Boot** — log shows "engine live" + "Core launched … listening on unix socket"; window renders.
2. **A real web page** loads (e.g. open a site) — compositing works.
3. **Tool tabs** — `melon://terminal` (live shell), `melon://editor`, `melon://git` render in tool mode.
4. **`chrome://` WebUI** — `chrome://version`, `chrome://settings`, `chrome://password-manager`,
   `chrome://flags` render (they depend on `ChromeWebUIControllerFactory` being registered + profile
   keyed services).
5. **Extensions** — install one; its toolbar popup + options page render (not blank).
6. **Context menu** — right-click a text field shows the items incl. Emoji & Symbols.
7. **DevTools** — opens docked; undock into a window stays open.
8. **No crash** in the run log (`grep -iE "crash|fatal|FATAL|undefined symbol"`).

If a check regresses, it's almost always an overlay seam that moved in Chromium — fix the overlay
(step 7) and rebuild. The relink is incremental after a `--check`.

## Commit

Commit in logical chunks with one-line messages. Typical split: the pinned ref + patch refreshes; the
overlay API reconciliation; any branding updates. Record any non-obvious new Chromium-API seam in the
notes below so the next bump is faster.

## Lessons from the 148 → 156 bump

Upstream (ungoogled-chromium-macos) changed its tooling between these tags; Melon's scripts were adapted:
- `retrieve_and_unpack_resource.sh` → **`.py`** (10-sync/25-configure updated). The tree is now a shallow `git clone`
  of the Chromium tag, not gclient; no depot_tools sync step.
- **Go is required** (Dawn). `25-configure.sh` fails with "The Go executable is required" otherwise. `_common.sh` puts
  a project-local toolchain at `ungoogled-chromium-macos/build/go/bin` on PATH (download the official
  `go<ver>.darwin-arm64.tar.gz`, verify its sha256, untar into `build/go`; build/ is gitignored).
- **esbuild + tsc**: ungoogled's `fix-esbuild`/`fix-typescript` patches hard-code `/opt/homebrew/bin/esbuild|tsc`.
  `25-configure.sh` installs the versions pinned in `third_party/devtools-frontend/src/package.json` project-locally
  with npm (`build/esbuild-node`, full install so the native `@esbuild/darwin-arm64` binary is present; typescript is
  `npm:@typescript/typescript6` → `bin/tsc6`) and `sed`s the three in-tree files to those paths. No brew install.
- `20-apply.sh` skips non-fitting Melon patches silently — read its `! skipped` lines. For this bump: 0001/0002
  needed a path move + `absl::StrFormat` hunk, 0004 (`set_skip_window_init_for_testing`) and 0007 (side-panel null
  checks) became obsolete (upstream null-checks / removed the flag), 0006 needed the new `BrowserWindowCreateParams`
  CHECK_IS_TEST location. Regenerate refreshed patches by copying the originals, editing the tree, then
  `diff -u --label a/<f> --label b/<f>`. `patches/0001|0002-*` (template stubs) are intentionally never applied.
- `35-build-framework.sh --check` only builds the listed overlay `.o` files — keep the list in sync with new overlay
  sources. Compile errors hide behind the first fatal include error, so iterate with `ninja -k 0` on all overlay objects.
- **Overlay API breaks** seen at M156 (kept in the overlay, not patches): `Browser::Create`/`CreateParams` are gone
  → `BrowserWindowCreateParams` + `CreateBrowserWindow()` (returns the Browser) and
  `GetBrowserWindowCreationStatusForProfile()`; `chrome::FindBrowserWithTab` → `tabs::TabInterface::MaybeGetFromContents
  (wc)->GetBrowserWindowInterface()`; `Browser::profile()` → `GetProfile()`; `RenderWidgetHostView::Show()` removed;
  `SelfDeletingURLLoaderFactory` needs `base::SelfDeletingPassKey` (`base::MakeSelfDeleting<T>`, public ctor taking the
  key, private dtor); `URLLoader::FollowRedirect(network::HttpRequestHeadersUpdateParams, optional<GURL>)`;
  `intent_picker_info.h` moved to `components/apps/link_capturing/`; `BrowserWindow` lost ~20 virtuals (bookmark bar,
  devtools scrim, page-action icons, sharing hub, send-tab-to-self…) and gained `GetAcceleratorProvider`,
  `GetPinnedToolbarActions` (+ `LocationBar::{GetOmniboxPopupView,AnnounceAlert,IsMouseHovered,IsFocusWithin}`).
  Find breakage mechanically: compare the stub's `override`s against `virtual … = 0` in `browser_window.h`.
- Expect the full build to take many hours (44k steps at M156).

## Lessons from the 156 → 157 bump

- All Melon patches (0003…0014) applied unchanged; `check-patches.sh` caught nothing. The cost was all tooling.
- **Keep the old tree:** `mv build/src build/src-<old>` before `bump-chromium.sh` (instant; `CLEAN=1` won't remove a
  complete tree anyway). Then `diff` every overlay-included header old vs new to predict API breaks before compiling.
- Upstream added a **Crubit** step (`build_crubit.sh`, `rust_crubit_root` in flags.macos.gn, `[rustc-dev]`/`[crubit]`
  downloads): `25-configure.sh` runs it after bindgen.
- **SDK:** Chromium 157 expects SDK 27.0, but ungoogled's LLVM (lld) can't read Xcode 27's `.tbd` stubs (`arm64e.x1`
  targets → undefined libc symbols, bindgen link fails first). `25-configure.sh` now detects that and uses the newest
  Command Line Tools SDK without them (26.4 here; upstream CI also builds with Xcode 26.x), exporting `SDKROOT`.
- **Metal toolchain:** after an Xcode update `xcrun metal` fails ("missing Metal Toolchain") and ANGLE's shader step
  breaks. `25-configure.sh` reuses a Metal toolchain already mounted under
  `/private/var/run/com.apple.security.cryptexd/mnt/com.apple.MobileAsset.MetalToolchain-*` via
  `angle_metal_toolchain_dir` (stable link `out/Default/metal-toolchain`; re-run configure if the mount name changes).
  The proper fix is `xcodebuild -downloadComponent MetalToolchain`.
- **TypeScript leak:** Chromium's `third_party/node/node_modules/@typescript-eslint/*` lacks some `.d.ts`; the lookup
  walks up out of the tree into Melon's repo-root pnpm `node_modules` and `ts_library` fails with "Undeclared
  dependencies to definition files". `25-configure.sh` writes `export {}` stubs for the missing type entry points.
- `20-apply.sh` falls back to `npm run build` when pnpm isn't installed. `api-churn-report.sh` treats headers generated
  from a sibling `.idl/.webidl/.json` schema as generated. `--check` runs `ninja -k 0`.
- **Overlay API breaks at M157** (only two): `BrowserWindow::MaybeShowProfileSwitchIPH` /
  `MaybeShowSupervisedUserProfileSignInIPH` removed; `ContentBrowserClient::CreateLoginDelegate` gained
  `bool do_not_prompt_for_login` (proxy challenges: return nullptr). Also seen: `WebContentsDelegate::FindReply` is gone
  (FindTabHelper now observes `WebContentsObserver::DidReceiveFindReply` itself), `RecentlyAudibleHelper` is
  tab-scoped UnownedUserData (`From(tab)`), `TabStripModelChange` is a variant with `SelectionOnly`.
- Background tasks are capped at 2 h: run the full build with `nohup … & disown` and poll the log.

## Lessons from the 157 → 158 bump (ahead of the macOS release)

ungoogled-chromium tagged 158.0.8127.36-1 before ungoogled-chromium-macos released it, so Melon ran **ahead of macOS**:
- `config.env` keeps `UC_MACOS_REF` at the last macOS release and adds `UC_REF` (the ungoogled-chromium submodule
  commit to use instead) + `UC_MACOS_DIFF` (`engine/patches/uc-macos/<version>.diff`, Melon's diff over that macOS
  checkout; its header lists every change). `_repo.sh` (`00-bootstrap.sh`) checks out the macOS ref with `-f`, moves the
  submodule to `UC_REF` and `git apply`s the diff. `bump-chromium.sh` clears both when it pins a newer macOS tag
  (`KEEP_UC_REF=1` keeps them). When macOS releases the version: pin it, empty `UC_REF`/`UC_MACOS_DIFF`, delete the diff.
- What the macOS side needs per Chromium version (its README "Update Rust toolchain"): the Rust nightly whose rustc
  contains Chromium's `RUST_REVISION` (`tools/rust/update_rust.py`; the dist date is the day after the commit;
  `curl https://static.rust-lang.org/dist/<date>/channel-rust-nightly.toml` shows the commit), the matching
  `[rustc-dev]`, the `rustc_version` string in `fix-build-with-rust.patch` (`rustc -V | tr -dc '[:alnum:]'`), and
  `CRUBIT_REVISION` + its sha512 in `[crubit]`. Then refresh the macOS patches against the tree.
- **Prepare off to the side** while the tree is in use: clone the macOS repo to a scratch dir, run
  `retrieve_and_unpack_resource.py -g` there (it clones into `<that repo>/build/src`; ~16 min), then `mv` the finished
  `src` into place (same volume = instant). Only `uc_staging/.gclient*` keeps the scratch path; nothing in the build does.
- Don't trust a reverse `patch --dry-run` as "already applied" for pure-deletion hunks: BSD patch fuzzes the reverse
  insertion and reports success. Two patches were silently skipped that way; apply in series and check forward.
- `retrieve_and_unpack_resource.py -p` makes **absolute** symlinks into `build/src` (rust-toolchain/bin/rustc …), so a
  tree moved to `build/src-<old>` is only usable again after moving it back to `build/src`.
- macOS patch refresh at 158: `fix-build-without-crubit.patch` is upstream now (drop it from `patches/series`);
  `fix-disabling-safebrowsing.patch` lost its `chrome/browser/ui/BUILD.gn` hunk (dep gone upstream).
- **Rust std link break:** 158 removed `addr2line`, `adler2`, `gimli`, `miniz_oxide` from `build/rust/std`
  `stdlib_files` (Chromium's own toolchain no longer needs them) but the nightly's prebuilt `libstd.rlib` does →
  `undefined symbol: gimli::…` at the first Rust-linking executable (`root_store_tool`). Fix: GN arg
  `added_rust_stdlib_libs = ["addr2line","adler2","gimli","miniz_oxide"]` (in the macOS diff's `flags.macos.gn`).
- **Metal:** the MobileAsset mount 157 reused disappears (cryptexd unmounts it). Install it with
  `xcodebuild -downloadComponent MetalToolchain`; `25-configure.sh` finds it through `xcrun metal` first.
  Last resort without it: `build/metal-replay-toolchain.sh <old src>` replays an earlier build's ANGLE shader outputs,
  sha256-checked against the (unchanged) `mtl_internal_shaders_autogen.metal`.
- Melon patches (0003…0014 + patches/0003…0007) all applied unchanged again.
- **Overlay API breaks at M158:** `WindowOpenDisposition` is now the mojom enum (`ui::mojom::WindowOpenDisposition`,
  `kNewForegroundTab`, `kNewBackgroundTab`, `kNewWindow`, `kNewPopup`, `kCurrentTab`, …; aliases like `Disp::NEW_POPUP`
  need renaming too); `extensions::Event` takes `scoped_refptr<const EventArgs>` (`base::MakeRefCounted<EventArgs>()`,
  `args->data.Append(…)`, header `extensions/common/event_args.h`); `GURL::host()` returns a `std::string_view` (wrap
  in `std::string` for `ExtensionSet::GetByID`). `BrowserWindow` didn't change. `AperitifHelpers` is still on by
  default and still keyed the same way in `ChildProcessHostImpl::GetChildPath`, so `melon::DisabledFeatures()` still works.
- Timings at 158: scratch clone 16 min, ungoogled+macOS patches + domain substitution ~3 min, configure (incl. bindgen
  + Crubit) ~10 min, full build 44.9k steps in 2 h 13 min (+ ~10k steps the earlier `--check` had built), framework
  relink/stage a few minutes. `tooling/melon-version.sh` takes the version from `UC_MACOS_DIFF`'s name when set.
- Smoke recipe that never touches your everyday Melon: `MELON_APP_PATH=dist/test/Melon.app ./tooling/build-app.sh`, then
  launch `dist/test/Melon.app/Contents/MacOS/Melon` with an isolated `MELON_USER_DATA_DIR`/`MELON_APP_SUPPORT`/
  `MELON_HOME` + `--melon-open`/`--melon-eval`, screenshots via `MELON_SHOT_PATH` + `kill -USR1 <pid>`; permission
  prompts via `--melon-test-perm <page>` (logs `requests=… shown=… panel=`); tool tabs via `--melon-test-tools a,b`;
  context menus via `--melon-test-ctxmenu`. A fresh support dir imports old `DiagnosticReports/Melon-*.ips` on first
  launch ("Melon quit unexpectedly" banner): check the report times before suspecting the new build.

## Lessons from the 158 → 159 bump

- **Point releases:** when the stable patch version is newer than the ungoogled-chromium-macos tag, pin the tag in
  `UC_MACOS_REF` and set `UC_CHROMIUM_VERSION` in `config.env` to the exact version. The Windows patches come from the
  tag, not the point release.
- `tools/gn/bootstrap/bootstrap.py` needs the system compiler (`CXX=clang++`, as upstream's build.sh does).
- The Intel build needs its own PGO profile (named in `chrome/build/mac.pgo.txt`); `26-configure-x64.sh` downloads it.
- **Overlay API breaks at M159:** DevTools `OpenInNewTab` gained an `initiator_id`; the find bar gained
  `IsMatchCase`/`SetMatchCase`. Patch 0021 lost its `settings_utils.cc` hunk (null checks are upstream now).
- **Compile every platform before calling it done:** `--check` on macOS doesn't see Linux-only code.
  `NotificationHandler::Type::NEARBY_SHARE` was removed and only the Linux shell used it.

## Point releases within a milestone: update the trees in place

No fresh sync is needed when only the patch number moves. Before moving the pin, copy the old `patches/` of
ungoogled-chromium (`uc-patches/`) and of the macOS repo (`mac-patches/`) and `domain_substitution.list` to a scratch
folder; on Windows also keep the old `uc-windows/patches` and clone the new tag of ungoogled-chromium-windows. Then move
the pin, check it out (`source config.env build/_repo.sh; checkout_uc`) and run, once per tree (mac, win, linux):

```bash
python3 build/point-update.py <mac|win|linux> <src> <old-version> <new-version> --old <scratch>
```

It redoes only the files that changed (dawn and ffmpeg included), so Windows and Linux rebuild incrementally, and it
refuses if DEPS moved another repository. Then swap `uc-windows` for the new clone (`prepare.sh` only clones a missing
folder). The macOS official build still recompiles everything when `chrome/build/mac*.pgo.txt` changes: download the
named profiles into `chrome/build/pgo_profiles/` first (both CPUs; no reconfigure needed).
