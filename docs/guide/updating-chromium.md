# Updating Chromium

The full procedure, with checks and likely fixes for each step, is the **updating-chromium** skill:
[.claude/skills/updating-chromium/SKILL.md](../../.claude/skills/updating-chromium/SKILL.md). It is plain Markdown and
works as instructions for any agent or person. This page explains the moving parts so the skill makes sense.

## How soon

A Chrome stable release is on Melon within **7 days**, sooner when Chrome says one of its fixes is being used in attacks: from the day it ships, the holes it
closes are public. `node tooling/check-chromium.mjs` says where Melon stands; the "Chromium is current" workflow runs it
every day and fails once the week is over.

## What Melon's engine is made of

Melon does not fork Chromium. It tracks a pinned release of
[ungoogled-chromium-macos](https://github.com/ungoogled-software/ungoogled-chromium-macos) and adds a small layer on
top. The pin is `UC_MACOS_REF` in `engine/config.env`. Rationale: [docs/adr/0001-engine-base.md](../adr/0001-engine-base.md).

`engine/build/20-apply.sh` turns a clean Chromium checkout into Melon's tree in this order:

1. **Layer 1: ungoogled-chromium.** Binary pruning, the ungoogled patch series (from the `ungoogled-chromium`
   submodule plus ungoogled-chromium-macos's own patches) and domain substitution (Google domains rewritten to
   `*.qjz9zk`). This stage is upstream's, unchanged.
2. **Layer 2: Melon patches** (only with `MELON_INTEGRATE=1`). Applied with `patch -p1`, each one all-or-nothing
   after a dry run; a patch that doesn't fit is skipped with a `! skipped` line.
   - `engine/patches/melon/*.patch`: re-enable keyless Chrome Web Store installs (ungoogled disables them), native
     messaging host directories, and null-`BrowserView` fixes that Mode B needs. Described in
     [engine/patches/melon/README.md](../../engine/patches/melon/README.md).
   - `engine/patches/*.patch`: embedder plumbing, such as registering the `//melon/embedder` targets in the root
     `BUILD.gn` (0003), `chrome/BUILD.gn` visibility (0004), a `base::RunLoop` friend (0005), relaxing the
     `AppController` check (0006) and a DevTools target type (0007). `0001`/`0002` are unused templates for
     `chrome://melon` and are skipped.
3. **The overlay.** `engine/overlay/` is copied into the tree with `rsync`. It only adds files (paths mirror the
   Chromium tree); it never modifies upstream files. The important part is `engine/overlay/melon/embedder/`, which
   builds `Melon.framework`: `melon_engine.mm` (the ObjC `MelonEngine` class the shell talks to),
   `melon_main_delegate.mm`, the content clients, `melon_url_loader_factory.cc` (the `melon://` relay),
   `melon_stub_browser_window.cc` (the stub window that host `Browser`s use) and smaller pieces.

Rule of thumb: new code goes in the overlay; patches are only for changing existing Chromium files, and should stay
small and single-purpose so they survive bumps.

## Where a bump breaks

- **Patch rejects** (layer 2): upstream changed the lines a Melon patch touches. Refresh the patch so its intent
  holds against the new code.
- **Overlay compile errors**: the overlay uses many internal Chromium APIs (`WebContents`, extensions, DevTools,
  autofill, `BrowserWindow`). Classes move, signatures change, virtuals are added or removed. The skill lists the
  breaks seen in earlier bumps.
- **gn args**: a new Chromium can rename or drop build flags.

## Tooling

Run from `engine/`:

```bash
./build/bump-chromium.sh --plan          # preview the steps for the newest tag
./build/bump-chromium.sh [TAG]           # pin -> bootstrap -> sync -> ungoogled stage -> patch dry-run -> Melon stage
                                         #   -> header check -> configure -> 35-build-framework.sh --check
./build/bump-chromium.sh TAG --skip-ungoogled   # resume after fixing patches
./build/check-patches.sh                 # dry-run every Melon patch against the current tree (read-only)
./build/api-churn-report.sh              # check every overlay #include still exists (read-only, ~1 s)
./build/update-engine.sh [TAG]           # only pin a new tag in config.env and print the next steps
```

`bump-chromium.sh` never runs the full framework relink. After `--check` is clean:

```bash
./build/30-build.sh                      # if not already done by your flow; many hours
./build/35-build-framework.sh            # relink
cd .. && ./tooling/build-app.sh
```

`.github/workflows/engine-check.yml` runs the two read-only checks on a self-hosted macOS runner labelled
`melon-engine` (GitHub-hosted runners cannot hold a Chromium tree); it does nothing in forks without such a runner.

## After the bump

Follow the skill's "Verify it actually works" checklist with `MELON_FORCE_ENGINE=1`: boot log, a real page, tool tabs,
`chrome://` pages, an extension popup, the context menu, DevTools, and a crash-free log. `tooling/smoke.sh` covers
part of this automatically (see [testing-and-debugging.md](testing-and-debugging.md)).
