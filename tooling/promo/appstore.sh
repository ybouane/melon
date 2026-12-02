#!/bin/bash
# Renders the six App Store images (1320x2868) to assets/promo/appstore-<n>.png with headless Chrome.
# Needs tooling/promo/captures/phone/<n>.png (iPhone 6.9" simulator captures, demo mode) and the thumb-*.png wallpapers.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; OUT="$DIR/../../assets/promo"; mkdir -p "$OUT"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
for n in "${@:-1 2 3 4 5 6}"; do
  for k in $n; do
    "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1320,2868 \
      --virtual-time-budget=15000 --screenshot="$OUT/appstore-$k.png" "file://$DIR/appstore.html#$k" >/dev/null 2>&1
  done
done
ls -1 "$OUT"/appstore-*.png
