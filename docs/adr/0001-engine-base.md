# ADR 0001 — Engine base: ungoogled-chromium + Melon patches

**Status:** accepted

## Decision
Base Melon's engine on **ungoogled-chromium** (built via **ungoogled-chromium-macos**) and carry a **small,
additive Melon patch layer** on top. We **track** upstream and keep our surface tiny so each Chromium bump stays cheap.

## Context
Melon is not strongly privacy-driven, so ungoogled's hardening is not a goal in itself. It is a stable,
well-documented, de-Googled base, and privacy aggression is a cheap dial (drop patches). The one thing we need
beyond it is **working Web Store extensions**, which Melon implements itself in the engine overlay (install and
update of `.crx` packages, no API key and no proxy server).

## Update strategy (keep Chromium bumps cheap)
- **Pin** `UC_MACOS_REF` to exact ungoogled-chromium-macos release tags (never a moving branch).
- New Chromium → ungoogled rebases their series and tags → run `engine/build/update-engine.sh <tag>`, re-sync,
  re-apply. Our additive patches usually need only a light refresh.
- Keep the Melon surface **additive**: the `chrome://melon` overlay is new files; only a few patches modify upstream.
- Keep the product value in the host-portable layers (Core, web tools, native shell), which are
  Chromium-version-independent.

## Consequences
- A stable base and a tiny patch set we own.
- Working extensions with no server to run.
- We maintain the brand patch and the overlay's extension install path across bumps (small).
- If maintaining ungoogled plus our patches ever gets heavy, the same Core and tools run on any Chromium; the
  engine is a swappable substrate.

## Licensing
All of Melon is Apache-2.0: the shell, the engine overlay and patches, the Core and the web tools. Chromium and
ungoogled-chromium keep their BSD-style licenses and third-party notices.
