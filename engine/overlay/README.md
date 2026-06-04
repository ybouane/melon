# engine/overlay — added source files

Files here are **copied into the Chromium source tree** by `build/20-apply.sh` (additive only —
they create new files, they don't modify upstream; upstream modifications go in `patches/`).
Paths mirror the Chromium tree (e.g. `chrome/browser/commander/...`).

This is where Commander's engine-side integration lives (PLAN.md §2.1, §10):

- **Privileged WebUI host** — registers a privileged page (e.g. `chrome://commander`) that loads
  the `apps/browser-chrome` bundle as a trusted page, and injects the capability-scoped bridge
  to the Core (the only way the thin web views reach the OS — §2.2, §10).
- **Embedding framework** (`commander_framework` GN target) — exposes the Chromium `WebContents`
  as an `NSView` the Swift shell embeds (§2.1), and the profile↔Space binding (§1.2).

These are **Chromium-tree** sources: they only compile inside a synced Chromium checkout (the
`gn`/`ninja` build), not standalone. The representative controller below shows the integration
shape; wire the exact APIs against the pinned Chromium version during the first build/rebase.
