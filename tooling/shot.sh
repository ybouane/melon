#!/usr/bin/env bash
# Dev loop — ALWAYS the Chromium engine build: rebuild dist/Melon.app (engine embedded), relaunch,
# bring it to the front (so Chromium isn't occlusion-throttled and actually paints), then capture
# the real window via screencapture (needs Screen Recording, granted to the IDE).
#   ./tooling/shot.sh [outfile] [url]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-/tmp/melon-shot.png}"
URL="${2:-https://example.com}"

if ! swift build --package-path macos 2>&1 | tee /tmp/melon-build.log | grep -q 'Build complete'; then
  grep -E 'error:' /tmp/melon-build.log | head -20; exit 1
fi
pkill -9 -x Melon 2>/dev/null || true; pkill -9 -f 'Melon Helper' 2>/dev/null || true
lsof -ti tcp:8787 2>/dev/null | xargs kill -9 2>/dev/null || true
for i in $(seq 1 25); do pgrep -x Melon >/dev/null || break; osascript -e 'delay 0.2' >/dev/null 2>&1; done
./tooling/build-app.sh >/dev/null 2>&1     # engine app (Chromium) — never MELON_NO_ENGINE here
open -n dist/Melon.app --args --melon-open "$URL"
osascript -e 'delay 6' >/dev/null 2>&1     # Chromium bring-up + page load
osascript -e 'tell application "Melon" to activate' >/dev/null 2>&1 || true   # un-occlude so it paints
osascript -e 'delay 2.5' >/dev/null 2>&1
./tooling/screenshot.sh "$OUT"
