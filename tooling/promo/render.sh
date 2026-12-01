#!/bin/bash
# Renders the eight promo banners to assets/promo/ at 2560x1440 and 2560x1280 (headless Chrome).
# Usage: tooling/promo/render.sh [n ...]   (default: all eight)
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; OUT="$DIR/../../assets/promo"; mkdir -p "$OUT"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
NS=("$@"); [ ${#NS[@]} -eq 0 ] && NS=(1 2 3 4 5 6 7 8)
NAMES=(x spaces glass tools agents servers sync opensource privacy)
for n in "${NS[@]}"; do
  for h in 1440 1280; do
    "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=2560,$h \
      --virtual-time-budget=15000 --screenshot="$OUT/melon-${n}-${NAMES[$n]}-2560x${h}.png" "file://$DIR/promo.html#$n,$h" >/dev/null 2>&1
  done
done
ls -1 "$OUT"
