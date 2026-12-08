#!/usr/bin/env bash
# Screen recording, driven through the shell page (no window positions needed): fresh start, a page, Controls > Record > <scope>,
# a real-desktop picture while it records (the HUD), Stop, a picture of the Video Studio.
#   tooling/linux/scenarios/record.sh [tab|window|display] [out dir]
D="$(cd "$(dirname "$0")/.." && pwd)"; SCOPE="${1:-tab}"; OUT="${2:-/tmp/lshots}"
case "$SCOPE" in tab) T=Tab;; window) T=Window;; display) T="Full Screen";; esac
b() { node "$D/drive.mjs" eval "(()=>{const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>(b.getAttribute('aria-label')||b.textContent).trim().startsWith('$1')); b&&b.click(); return !!b})()" >/dev/null; sleep 1.5; }
MELON_LINUX_HOME=/home/ybouane/melon-port/home-rec "$D/start.sh" >/dev/null 2>&1; sleep 5
"$D/scenarios/onboard.sh"; sleep 3
node "$D/drive.mjs" key t 2 >/dev/null; node "$D/drive.mjs" type "https://example.com" >/dev/null; node "$D/drive.mjs" key Enter >/dev/null; sleep 4
b "Controls and Extensions"; b Record; b "$T"; sleep 6
"$D/desk.sh" shot rec-$SCOPE-on "$OUT" | tail -1
b "Controls and Extensions"; b "Stop Recording"; sleep "${REC_WAIT:-6}"
"$D/desk.sh" shot rec-$SCOPE-done "$OUT" | tail -1
