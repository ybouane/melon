#!/usr/bin/env bash
# Runs bprobe.exe on the VM in the signed-in session and pulls its log + BMP shots (as PNG) back.
#   run.sh <name> [bprobe args...]        PROBE_WAIT=seconds (default 25)   PROBE_BUILD=id stamped into the log
set -uo pipefail
set +e
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../common.sh"; set +e
NAME="$1"; shift
EXE=/Volumes/ExternalSSD/tmp/probe/bprobe.exe
[ -f "$EXE" ] || die "build it first: tooling/win/probe/build.sh"
RID="$NAME-$(date +%H%M%S)"
VMOUT="$MELON_WIN_REMOTE/probe/out/$RID"
LOCAL="$(cd "$HERE/../../.." && pwd)/engine/build/out/win-probe/$RID"
mkdir -p "$LOCAL"
win_ps "New-Item -ItemType Directory -Force '$MELON_WIN_REMOTE/probe/out' | Out-Null; Get-Process bprobe -ErrorAction SilentlyContinue | Stop-Process -Force" || true
win_scp "$EXE" "$MELON_WIN_HOST:$MELON_WIN_REMOTE/probe/bprobe.exe" || die "copy failed"
MELON_WIN_WAIT="${PROBE_WAIT:-25}" "$HERE/../run.sh" probe "$MELON_WIN_REMOTE/probe/bprobe.exe" --name "$NAME" --out "$VMOUT" --build "${PROBE_BUILD:-$(cat /tmp/build_id 2>/dev/null || echo none)}" "$@" >/dev/null 2>&1 || true
win_scp -r "$MELON_WIN_HOST:$VMOUT/*" "$LOCAL/" 2>/dev/null || win_scp "$MELON_WIN_HOST:$VMOUT/*" "$LOCAL/" 2>/dev/null || true
for f in "$LOCAL"/*.bmp; do [ -f "$f" ] && sips -s format png "$f" --out "${f%.bmp}.png" >/dev/null 2>&1 && rm -f "$f"; done
grep -h "CAPS\|RESULT\|MEASURE\|failed\|hr=0x[1-9a-f]" "$LOCAL/$NAME.log" 2>/dev/null || echo "no log (did the probe run? is someone signed in?)"
echo "-> $LOCAL"
