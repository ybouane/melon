#!/bin/bash
# Renders the App Store product-page header at both accepted sizes to assets/promo/appstore-header-<w>x<h>.png.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; OUT="$DIR/../../assets/promo"; mkdir -p "$OUT"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
for s in 5244,2950 3840,1646 3840,2560,fill; do
  IFS=, read -r w h mode <<< "$s"
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=$w,$h \
    --virtual-time-budget=15000 --screenshot="$OUT/appstore-${mode:+search-}header-${w}x${h}.png" "file://$DIR/appheader.html#$w,$h,$mode" >/dev/null 2>&1
done
ls -1 "$OUT"/appstore-header-*.png
