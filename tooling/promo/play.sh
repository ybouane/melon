#!/bin/bash
# Renders the Google Play graphics with headless Chrome, into assets/promo/:
#   play-phone-<n>.jpg (1440x2560), play-tablet-<n>.jpg (2560x1440, for both the 7" and 10" slots),
#   play-feature.jpg (1024x500) and play-icon.png (512x512).
# Needs captures/android-phone/<n>.png and captures/android-tablet/<n>.png (emulator captures, demo mode; see README.md)
# and the wallpapers. JPEG because Play refuses a screenshot with an alpha channel.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"; OUT="$DIR/../../assets/promo"; mkdir -p "$OUT"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
TMP="$(mktemp -d)"
render() { # hash size name
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size="$2" \
    --virtual-time-budget=15000 --screenshot="$TMP/$3.png" "file://$DIR/play.html#$1" >/dev/null 2>&1
  sips -s format jpeg -s formatOptions 92 "$TMP/$3.png" --out "$OUT/$3.jpg" >/dev/null
  rm -f "$TMP/$3.png"
}
for n in 1 2 3 4 5 6; do
  render "$n" 1440,2560 "play-phone-$n"
  render "${n}t" 2560,1440 "play-tablet-$n"
done
render feature 1024,500 play-feature
sips -z 512 512 "$DIR/../../ios/MelonMobile/Assets.xcassets/AppIcon.appiconset/AppIcon.png" --out "$OUT/play-icon.png" >/dev/null
rmdir "$TMP"
ls -l "$OUT"/play-* | awk '{printf "%.1f MB  %s\n", $5/1048576, $NF}'
