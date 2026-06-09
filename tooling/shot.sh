#!/usr/bin/env bash
# Dev loop: rebuild Melon.app, relaunch, self-capture the window to a PNG.
#   ./tooling/shot.sh [outfile] [url]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-/tmp/melon-shot.png}"
URL="${2:-}"

if ! swift build --package-path macos 2>&1 | tee /tmp/melon-build.log | grep -q 'Build complete'; then
  grep -E 'error:' /tmp/melon-build.log | head -20; exit 1
fi
pkill -9 -x Melon 2>/dev/null || true
lsof -ti tcp:8787 2>/dev/null | xargs kill -9 2>/dev/null || true
for i in $(seq 1 25); do pgrep -x Melon >/dev/null || break; osascript -e 'delay 0.2' >/dev/null 2>&1; done
# A WebKit-fallback dev build (MELON_NO_ENGINE=1) goes to a SEPARATE bundle so it never clobbers
# the real engine app at dist/Melon.app.
APP_BUNDLE="dist/Melon.app"
if [ "${MELON_NO_ENGINE:-0}" = "1" ]; then export MELON_APP_PATH="$PWD/dist/Melon-dev.app"; APP_BUNDLE="dist/Melon-dev.app"; fi
./tooling/build-app.sh --debug >/dev/null 2>&1
# `open` launches a proper foreground app; it self-captures to --melon-shot ~4s after launch.
rm -f "$OUT"
open -n "$APP_BUNDLE" --args --melon-open "${URL:-}" --melon-shot "$OUT"
for i in $(seq 1 30); do [ -f "$OUT" ] && break; osascript -e 'delay 0.3' >/dev/null 2>&1; done
[ -f "$OUT" ] && echo "shot → $OUT" || { echo "no shot written"; exit 1; }
