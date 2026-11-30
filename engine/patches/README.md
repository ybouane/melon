# engine/patches — modifications to upstream Chromium

A small, additive patch set on top of the **pinned** upstream tree. Applied by `build/20-apply.sh` with
`patch -p1`, each patch all-or-nothing after a dry run. New files go in `../overlay` instead; patches are only for
*modifying* existing upstream files.

## Workflow (fork-and-track)

1. Make the change in the synced tree (`ungoogled-chromium-macos/build/src`).
2. Export the diff for the file(s) (`git -C <tree> diff <file>`), keeping each patch small and single-purpose.
3. On a Chromium bump, refresh context: re-apply, fix fuzz/conflicts, re-export (see
   [docs/guide/updating-chromium.md](../../docs/guide/updating-chromium.md)); our set stays minimal.

## Current patches

Embedder plumbing (this directory):

- `0003-register-melon-embedder-framework.patch` registers the `//melon/embedder` targets in the root `BUILD.gn`.
- `0004-chrome-dll-visibility-for-melon.patch` makes `//chrome:chrome_dll` visible to the embedder.
- `0005-melon-runloop-friend.patch` adds a `base::RunLoop` friend for the embedder.
- `0006-relax-appcontroller-sharedcontroller-check.patch` relaxes the `AppController` check Mode B would trip.
- `0007-melon-devtools-page-target-type.patch` adds a DevTools page target type.
- `0001-register-melon-webui.patch` and `0002-melon-build-deps.patch` are unused templates for `chrome://melon`.

Melon's behavior and Mode B crash-fix patches are in [`melon/`](melon/README.md); `uc-macos/` holds diffs applied to
the ungoogled-chromium-macos checkout when Melon runs ahead of its releases.
