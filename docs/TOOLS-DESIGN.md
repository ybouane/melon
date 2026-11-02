# Melon mini-app design rules

Every tool (agent, terminal, editor, files, git, notes, tasks, search, activity) renders as a native tab inside
Melon's rounded page card. The Swift shell owns the title, split and close controls, so a tool never repeats them.
These rules keep the tools reading as one product.

**Color.** Use tokens from `packages/ui/src/tokens.css` only. No hex literals in panes. `--accent` is the Space's color
(set by `SinglePane`), so never assume blue. Text on an accent fill uses `--on-accent`; accent-colored text uses
`--accent-text`. Status uses `--success`, `--warning`, `--danger`; diffs use `--diff-*`. Every tool must work under
`[data-theme="light"]`. Listen for the `melon-theme` window event if a third-party view (xterm, Monaco) needs its theme
rebuilt.

**Layout.** 4pt spacing. Toolbars use `.mln-bar` (42px), rows `.mln-listrow` (28px). Separate regions with a hairline
`--border-subtle`, not boxes inside boxes. No pane padding around full-bleed content. UI text 13px, secondary 12px,
code 12px `--font-mono`. Labels are sentence case, not uppercase.

**Icons.** Line SVGs at 16px with 1.6 stroke, from one set. Never emoji or Unicode glyphs (▸, ✕, ＋, ↗) as icons.

**Interaction.** Every clickable thing has a hover state, a press state and a `:focus-visible` ring. Hit targets are at
least 26px. Transitions are 120–160ms with `--ease`. Actions that only make sense on a row appear on hover but keep
their space reserved, so nothing shifts. Lists support arrow keys, Return and Escape. Right-click uses `nativeMenu.ts`.

**States.** Every view has designed loading (`.mln-skeleton`, never "Loading…"), empty (`.mln-empty`: icon, one sentence,
one action) and error states (what happened plus a retry). Errors appear inline, never as `alert()`.

**Popovers.** `.mln-pop` and `.mln-pop__item`. They close on Escape and outside click, and stay inside the viewport.
