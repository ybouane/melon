#!/usr/bin/env bash
# Screen recording, driven through the shell page (no window positions needed): fresh start, a page, Controls > Record > <scope>,
# a real-desktop picture while it records (the HUD), Stop, a picture of the Video Studio.
#   tooling/linux/scenarios/record.sh [tab|window|display] [out dir]     (REC_CAMERA=1: with the webcam; REC_WAIT: seconds to wait after Stop;
#   REC_AUDIO=1: "Record system audio" on and a tone played through the VM's output while it records, the file fetched to
#   <out>/rec-<scope>.mp4; REC_URL: the page to record, default example.com)
D="$(cd "$(dirname "$0")/.." && pwd)"; SCOPE="${1:-tab}"; OUT="${2:-/tmp/lshots}"; ROUT="$OUT"  # common.sh sets OUT too
case "$SCOPE" in tab) T=Tab;; window) T=Window;; display) T="Full Screen";; esac
b() { node "$D/drive.mjs" eval "(()=>{const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>(b.getAttribute('aria-label')||b.textContent).trim().startsWith('$1')); b&&b.click(); return !!b})()" >/dev/null; sleep 1.5; }
MELON_LINUX_HOME=/home/ybouane/melon-port/home-rec "$D/start.sh" ${LREC_ARGS:-} >/dev/null 2>&1; sleep 5
"$D/scenarios/onboard.sh"; sleep 3
node "$D/drive.mjs" key t 2 >/dev/null; node "$D/drive.mjs" type "${REC_URL:-https://example.com}" >/dev/null; node "$D/drive.mjs" key Enter >/dev/null; sleep 4
# REC_CAMERA=1 records the webcam too (no camera in the VM: LREC_ARGS="--use-fake-device-for-media-stream --use-fake-ui-for-media-stream").
[ -n "${REC_CAMERA:-}" ] && node "$D/drive.mjs" eval "localStorage.setItem('melon.record.camera','1'); true" >/dev/null
if [ -n "${REC_AUDIO:-}" ]; then
  node "$D/drive.mjs" eval "localStorage.setItem('melon.record.systemAudio','1'); true" >/dev/null
  # A 20 s tone (a different note each second so it is not mistaken for silence), made once.
  source "$D/common.sh"; OUT="$ROUT"; lin_ssh "[ -f /tmp/rec-tone.wav ] || python3 -c \"import wave,math,struct;w=wave.open('/tmp/rec-tone.wav','w');w.setnchannels(2);w.setsampwidth(2);w.setframerate(48000);w.writeframes(b''.join(struct.pack('<hh',int(12000*math.sin(2*math.pi*(440+110*((i//48000)%4))*i/48000)),int(12000*math.sin(2*math.pi*(440+110*((i//48000)%4))*i/48000))) for i in range(48000*20)));w.close()\""
fi
b "Controls and Extensions"; b Record; b "$T"; sleep 3
[ -n "${REC_AUDIO:-}" ] && { source "$D/common.sh"; OUT="$ROUT"; lin_ssh "pkill paplay; nohup paplay /tmp/rec-tone.wav >/dev/null 2>&1 &" >/dev/null 2>&1; }
# Whole display on Wayland: GNOME's own "Share Screen" dialog asks once; REC_SHARE="x y" clicks its Share button.
[ -n "${REC_SHARE:-}" ] && "$D/desk.sh" click $REC_SHARE >/dev/null; sleep 3
# REC_MOVE="x y;x y;..." puts the real pointer on each spot in turn (2 s apart) while recording, so the clip shows it moving.
if [ -n "${REC_MOVE:-}" ]; then IFS=';' read -ra SPOTS <<< "$REC_MOVE"; for p in "${SPOTS[@]}"; do "$D/desk.sh" move $p >/dev/null; sleep 2; done; fi
"$D/desk.sh" shot rec-$SCOPE-on "$OUT" | tail -1
b "Controls and Extensions"; b "Stop Recording"; sleep "${REC_WAIT:-6}"
"$D/desk.sh" shot rec-$SCOPE-done "$OUT" | tail -1
if [ -n "${REC_AUDIO:-}" ]; then source "$D/common.sh"; OUT="$ROUT"; lin_ssh "pkill paplay; ls -t ~/Videos/*.mp4 | head -1" | tail -1 | { IFS= read -r f; lin_rsync -a "$(lin_target):\"$f\"" "$OUT/rec-$SCOPE.mp4"; }; echo "$OUT/rec-$SCOPE.mp4"; fi
