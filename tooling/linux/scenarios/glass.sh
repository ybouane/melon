#!/usr/bin/env bash
# Glass check: starts Melon on the VM with a loud striped wallpaper (MELON_WALLPAPER), switches the first Space to Glass,
# then replaces the wallpaper file and checks the window follows within the 5 s poll. Pictures: glass-1.png, glass-2.png.
#   tooling/linux/scenarios/glass.sh [out dir]
D="$(cd "$(dirname "$0")/.." && pwd)"; source "$D/common.sh"; PICS="${1:-/tmp/lshots}"; mkdir -p "$PICS"
W=$(mktemp -d); WP="$REMOTE/glass-wallpaper.png"
python3 -I - "$W" <<'PY'
import sys, zlib, struct
def png(path, f):
    W, H = 640, 360
    raw = b"".join(b"\x00" + b"".join(bytes(f(x, y)) for x in range(W)) for y in range(H))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b""))
png(sys.argv[1] + "/a.png", lambda x, y: (240, 200, 0) if x < 213 else (20, 200, 60) if x < 426 else (160, 0, 200))
png(sys.argv[1] + "/b.png", lambda x, y: (255, 0, 120) if (x + y) % 200 < 100 else (0, 220, 220))
PY
lin_rsync "$W/a.png" "$(lin_target):$WP"
MELON_LINUX_ENV="MELON_WALLPAPER=$WP" "$D/start.sh" >/dev/null 2>&1
"$D/scenarios/onboard.sh"; sleep 5
node "$D/drive.mjs" key , 2; sleep 1.5
node "$D/drive.mjs" eval '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Spaces")?.click()' >/dev/null; sleep 1
node "$D/drive.mjs" eval 'document.querySelector("button[aria-label=Edit]")?.click()' >/dev/null; sleep 1.5
node "$D/drive.mjs" click 715 285 >/dev/null; sleep 1; node "$D/drive.mjs" click 764 667 >/dev/null; sleep 1.5
node "$D/drive.mjs" key Escape >/dev/null; sleep 2; "$D/shot.sh" glass-1 "$PICS"
lin_rsync "$W/b.png" "$(lin_target):$WP"; sleep 12; "$D/shot.sh" glass-2 "$PICS"
rm -rf "$W"
