#!/usr/bin/env bash
# A tab recording while the window is moved and resized with the real pointer (the compositor's move and resize grabs): the clip
# must keep showing the tab (a ticking counter on a coloured page), not the screen under the window.
#   tooling/linux/scenarios/record-tab-move.sh [out dir]        the clip is fetched to <out dir>/rec-tab-move.mp4
D="$(cd "$(dirname "$0")/.." && pwd)"; DEST="${1:-/tmp/lshots}"
source "$D/common.sh"   # (it sets OUT)
b() { node "$D/drive.mjs" eval "(()=>{const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>(b.getAttribute('aria-label')||b.textContent).trim().startsWith('$1')); b&&b.click(); return !!b})()" >/dev/null; sleep 1.5; }
lin_ssh "mkdir -p ~/rectest; cat > ~/rectest/clock.html" <<'HTML'
<title>clock</title><body style="margin:0;font:700 90px sans-serif;color:#fff"><div id=b style="height:100vh;padding:20px;box-sizing:border-box"><div id=t></div><div>TAB CLIP</div></div><script>const t0=performance.now();setInterval(()=>{const s=((performance.now()-t0)/1000);t.textContent=s.toFixed(1)+" s";b.style.background="hsl("+((s*60)%360)+",70%,40%)"},50)</script>
HTML
MELON_LINUX_HOME=/home/ybouane/melon-port/home-rec "$D/start.sh" >/dev/null 2>&1; sleep 5
"$D/scenarios/onboard.sh"; sleep 3
node "$D/drive.mjs" key t 2 >/dev/null; node "$D/drive.mjs" type "file:///home/ybouane/rectest/clock.html" >/dev/null; node "$D/drive.mjs" key Enter >/dev/null; sleep 4
node "$D/drive.mjs" eval "localStorage.setItem('melon.record.systemAudio','0'); true" >/dev/null
b "Controls and Extensions"; b Record; b Tab; sleep 3
"$D/desk.sh" shot move-0-start "$DEST" | tail -1
# moved by the toolbar band (an empty spot), then resized from the bottom-right corner, then moved again
"$D/desk.sh" drag ${MOVE_FROM:-230 66} ${MOVE_TO:-430 126} >/dev/null; sleep 2; "$D/desk.sh" shot move-1-moved "$DEST" | tail -1
"$D/desk.sh" drag ${SIZE_FROM:-1294 824} ${SIZE_TO:-1000 640} >/dev/null; sleep 2; "$D/desk.sh" shot move-2-resized "$DEST" | tail -1
"$D/desk.sh" drag ${MOVE2_FROM:-430 126} ${MOVE2_TO:-300 60} >/dev/null; sleep 3; "$D/desk.sh" shot move-3-moved-again "$DEST" | tail -1
b "Controls and Extensions"; b "Stop Recording"; sleep 8
lin_ssh "ls -t ~/Videos/*.mp4 | head -1" | tail -1 | { IFS= read -r f; lin_rsync -a "$(lin_target):\"$f\"" "$OUT/rec-tab-move.mp4"; }; echo "$OUT/rec-tab-move.mp4"
