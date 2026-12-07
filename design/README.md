# Melon design tokens

`design/tokens.json` holds Melon's shared visual constants: colours, metrics, corner radii, type, shadows and motion.
It is the one place the macOS app and the Windows/Linux shell agree on how Melon looks.

## The rule

**The macOS app is the source of truth.** Every token is exactly what the Mac renders today. Its `mac` field
(`file:line`, from the repo root) points at the Swift that sets it. To change a value, change the Swift first, then the
token to match.

**Windows/Linux CSS must use these variables** (`var(--m-…)`) instead of hard-coding colours, sizes, radii, fonts,
shadows or timings. If the shell needs a value that isn't here, add the token (with its Mac source) rather than a literal.

## Files

| File | What |
| --- | --- |
| `design/tokens.json` | Source. Groups: `color`, `metric`, `radius`, `font`, `shadow`, `motion`. The format is described in its `$format` key. |
| `tooling/design/tokens.mjs` | Generator (Node, no dependencies). |
| `apps/shell-ui/src/tokens.css` | Generated. CSS custom properties `--m-<group>-<name>`. |
| `macos/Sources/Melon/UI/DesignTokens.swift` | Generated. `enum DesignTokens` with the same constants. The Mac views don't use it yet; adopting it is a separate step. |

Never edit the generated files by hand.

## Commands

```bash
node tooling/design/tokens.mjs               # regenerate tokens.css + DesignTokens.swift
node tooling/design/tokens.mjs --check       # fail (exit 1) if either generated file is stale
node tooling/design/tokens.mjs --verify-mac  # check every `mac` pointer still shows its value in the Swift source
```

Run `--verify-mac` when the Swift has moved: a failing pointer means either the line moved (update the pointer) or the
Mac changed a value (update the token, then regenerate).

## How values map to CSS

- **Points → px 1:1.** `ratio` metrics are unitless; `count` metrics are plain numbers.
- **Tone.** `:root` carries the dark tone (the default). `.shell.light` or `[data-m-tone="light"]` switches the
  tone-dependent colours (tokens with `dark`/`light`). `*-on-dark` / `*-on-light` tokens are picked by whether the Space's
  frame is light (the Mac's `frameIsLight`), not by tone.
- **Increase Contrast.** `valueHC` / `darkHC` / `lightHC` apply under `@media (prefers-contrast: more)`.
- **Fonts.** `--m-font-<name>-size`, `-weight` (numeric), `-tracking`, and `-family` when it isn't the system font.
  `--m-font-system` is the system UI stack.
- **Shadows.** `x y blur colour`, with blur = 2 × the Mac's shadow radius (SwiftUI/CALayer radius ≈ σ, CSS blur = 2σ).
- **Motion.** `--m-motion-<name>-duration` (ms) and `-easing`. SwiftUI `easeOut`/`easeInOut` are `cubic-bezier(0,0,.58,1)` /
  `(.42,0,.58,1)`. Springs (`.spring(response:dampingFraction:)`, and `.snappy`) are simulated and sampled into a
  `linear()` easing; their duration is the settling time (motion within 0.1%). The Mac drops every animation under
  Reduce Motion, so wrap transitions in `@media (prefers-reduced-motion: no-preference)`.

## Not tokens

Some of the Mac's look is computed rather than constant, so only its inputs are tokens: the Space frame colour
(blend of `frame-base`/`frame-paper` with the accent), the two-colour mesh gradient (`Theme.meshPalette`), the glass tint
curve, the film-grain tile, and the Bayer-dithered brand field. Ports re-implement those functions from the Swift, using
the tokens for their constants.
