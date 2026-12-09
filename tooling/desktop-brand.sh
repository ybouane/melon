#!/usr/bin/env bash
# The mark an official Windows/Linux build wears, as tooling/build-app.sh does for the Mac (official = watermelon, a
# self-build keeps the shell's own artwork): the shell UI's appicon.png (window icon, Linux launcher and .desktop icon,
# About, guide) and Chromium's product logo, which chrome:// pages show (version, About, extensions). Run on the Mac.
#   tooling/desktop-brand.sh <chromium src> <shell_ui folder>      (MELON_OFFICIAL=1 for the official mark)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$1"; UI="$2"
THEME="$SRC/chrome/app/theme"
LOGOS=(default_100_percent/chromium/product_logo_16.png default_100_percent/chromium/product_logo_32.png
       default_200_percent/chromium/product_logo_16.png default_200_percent/chromium/product_logo_32.png)
# The wordmark versions (chrome://version, About) are wider than tall: the mark is centred on a transparent canvas.
WORDMARKS=(chrome/app/theme/default_100_percent/chromium/product_logo_name_22.png chrome/app/theme/default_100_percent/chromium/product_logo_name_22_white.png
           chrome/app/theme/default_200_percent/chromium/product_logo_name_22.png chrome/app/theme/default_200_percent/chromium/product_logo_name_22_white.png
           components/resources/default_100_percent/chromium/product_logo.png components/resources/default_100_percent/chromium/product_logo_white.png
           components/resources/default_200_percent/chromium/product_logo.png components/resources/default_200_percent/chromium/product_logo_white.png)
if [ "${MELON_OFFICIAL:-0}" = "1" ] && [ "${MELON_SELF_BUILD:-${MELON_WIN_SELF_BUILD:-0}}" != "1" ]; then
  MARK="$ROOT/assets/melon-logo-soft3d-transparent.png"
  [ -f "$MARK" ] || { echo "error: no $MARK" >&2; exit 1; }
  [ ! -d "$UI" ] || sips -z 512 512 "$MARK" --out "$UI/appicon.png" >/dev/null
  for f in "${LOGOS[@]}"; do
    size="$(sips -g pixelWidth "$THEME/$f" | awk '/pixelWidth/ {print $2}')"
    sips -z "$size" "$size" "$MARK" --out "$THEME/$f" >/dev/null
  done
  TMP="$(mktemp -d)"
  for f in "${WORDMARKS[@]}"; do
    width="$(sips -g pixelWidth "$SRC/$f" | awk '/pixelWidth/ {print $2}')"
    height="$(sips -g pixelHeight "$SRC/$f" | awk '/pixelHeight/ {print $2}')"
    sips -z "$height" "$height" "$MARK" --out "$TMP/mark.png" >/dev/null
    python3 -I - "$TMP/mark.png" "$SRC/$f" "$width" "$height" <<'PY'
import struct, sys, zlib
src, dst, W, H = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
data = open(src, "rb").read()
pos, idat, w = 8, b"", 0
while pos < len(data):
    n, kind = struct.unpack(">I4s", data[pos:pos + 8]); body = data[pos + 8:pos + 8 + n]; pos += 12 + n
    if kind == b"IHDR": w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body); assert (depth, ctype, interlace) == (8, 6, 0), "RGBA8 expected"
    elif kind == b"IDAT": idat += body
raw, stride, rows, prev = zlib.decompress(idat), w * 4, [], bytearray(w * 4)
for y in range(h):
    f = raw[y * (stride + 1)]; line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
    for x in range(stride):
        a = line[x - 4] if x >= 4 else 0; b = prev[x]; c = prev[x - 4] if x >= 4 else 0
        if f == 1: line[x] = (line[x] + a) & 255
        elif f == 2: line[x] = (line[x] + b) & 255
        elif f == 3: line[x] = (line[x] + (a + b) // 2) & 255
        elif f == 4:
            p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
            line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
    rows.append(bytes(line)); prev = line
left = (W - w) // 2
out = b"".join(b"\0" + bytes(left * 4) + rows[y] + bytes((W - w - left) * 4) for y in range(H))
def chunk(k, d): return struct.pack(">I", len(d)) + k + d + struct.pack(">I", zlib.crc32(k + d))
open(dst, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(out, 9)) + chunk(b"IEND", b""))
PY
  done
  rm -rf "$TMP"
  echo "==> official mark: appicon.png and chrome:// product logos" >&2
else
  # A self-build: Chromium's own product logos again (an earlier official build in the same checkout replaced them).
  git -C "$SRC" checkout -- $(printf 'chrome/app/theme/%s ' "${LOGOS[@]}") "${WORDMARKS[@]}" 2>/dev/null || true
fi
