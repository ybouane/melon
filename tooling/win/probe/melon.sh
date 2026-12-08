#!/usr/bin/env bash
# Cold-launches Melon RUNS times with the given env (NAME=value ...), measures its window with bprobe's observe mode, prints
# one RESULT row per launch.   melon.sh <name> [NAME=value ...]      RUNS=3 SETTLE=14 OPS=... BUILD=... (default: /tmp/build_id)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
source "$HERE/../common.sh"; set +e
NAME="$1"; shift
BUILD="${BUILD:-$(cat /tmp/build_id 2>/dev/null || echo none)}"
win_scp /Volumes/ExternalSSD/tmp/probe/bprobe.exe "$MELON_WIN_HOST:$MELON_WIN_REMOTE/probe/bprobe.exe" || die "copy failed"
for i in $(seq 1 "${RUNS:-3}"); do
  RID="$NAME-r$i-$(date +%H%M%S)"
  LOCAL="$ROOT/engine/build/out/win-probe/$RID"; mkdir -p "$LOCAL"
  win_ps "Get-Process chrome,bprobe -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2" >/dev/null 2>&1 </dev/null
  MELON_WIN_ENV="MELON_HOME=C:/Users/ybouane/melon-port/home1 MELON_BACKDROP=system OBS_SETTLE=${SETTLE:-14} OBS_NAME=$NAME OBS_OUT=$MELON_WIN_REMOTE/probe/out/$RID OBS_BUILD=$BUILD ${OPS:+OBS_OPS=$OPS} $*" \
    MELON_WIN_SCENARIO="$HERE/observe.ps1" MELON_WIN_WAIT="${WAIT:-3}" MELON_WIN_SCENARIO_TIME=120 \
    "$ROOT/tooling/win/run.sh" chrome chrome.exe --enable-logging ${CHROME_ARGS:-} --user-data-dir=C:/Users/ybouane/melon-port/fresh1 >/dev/null 2>&1 </dev/null
  win_scp "$MELON_WIN_HOST:$MELON_WIN_REMOTE/probe/out/$RID/*" "$LOCAL/" 2>/dev/null
  for f in "$LOCAL"/*.bmp; do [ -f "$f" ] && sips -s format png "$f" --out "${f%.bmp}.png" >/dev/null 2>&1 && rm -f "$f"; done
  grep -h "RESULT" "$LOCAL/$NAME.log" 2>/dev/null | sed 's/^t= *[0-9]*ms //' || echo "run $i: no result"
  echo "   -> $LOCAL"
done
