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
# Only the copy this script started last time is replaced: an installed Melon, with the person's tabs, is left alone.
APP="$PWD/dist/Melon.app"; DATA="${TMPDIR:-/tmp}/melon-shot"
ours() { pgrep -f "$APP/Contents/MacOS/Melon .*--melon-shot-run" || true; }
ours | xargs kill 2>/dev/null || true
for i in $(seq 1 25); do [ -z "$(ours)" ] && break; sleep 0.2; done
./tooling/build-app.sh >/dev/null 2>&1     # engine app (Chromium) — never MELON_NO_ENGINE here
mkdir -p "$DATA/ud" "$DATA/support" "$DATA/home"
open -n dist/Melon.app --env MELON_FORCE_ENGINE=1 --env MELON_USER_DATA_DIR="$DATA/ud" --env MELON_APP_SUPPORT="$DATA/support" \
     --env MELON_HOME="$DATA/home" --env MELON_SKIP_ONBOARDING=1 --env MELON_SECRET_KEY=shot-key --env MELON_MOCK_KEYCHAIN=1 \
     --args --melon-shot-run --melon-open "$URL"
# Occlusion throttling is disabled in the engine (IncrementCapturerCount), so the window keeps
# painting even off-Space — no need to activate/steal focus before capturing.
osascript -e 'delay 8' >/dev/null 2>&1     # Chromium bring-up + page load
MELON_PID="$(ours | head -1)" ./tooling/screenshot.sh "$OUT"
