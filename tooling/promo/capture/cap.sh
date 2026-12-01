#!/bin/bash
# Real-screenshot capture helpers for the promo banners (isolated Melon instance, wallpaper backdrop, pid-targeted).
APP=/tmp/promo/Melon.app
WORK=/tmp/promo/work; BIN=/tmp/promo/bin; PROJ=/tmp/promo/proj
mkdir -p $WORK
OURS="Melon.app/Contents/MacOS/Melon -ApplePersistenceIgnoreState YES"
site_up(){ curl -s -o /dev/null http://127.0.0.1:18790/a.html && return; (nohup python3 -I /tmp/promo/old/audit-serve.py /tmp/promo/site/tooling/audit-site 18790 >/dev/null 2>&1 &); sleep 1; }
quit_ours(){ pkill -f -- "$OURS" 2>/dev/null; sleep 2; }
launch(){ # launch <name> "<spaces...>" [melon args]   env: UI="k=v ..." XENV
  NAME=$1; SP=$2; shift 2; quit_ours
  D=$WORK/data-$NAME; rm -rf $D; mkdir -p $D/ud $D/as $D/home
  python3 -I /tmp/promo/seed.py $D/home "$SP"
  local uienv=(); for kv in ${UI:-}; do uienv+=(--env "MELON_UI_$kv"); done; [ -n "${UIB:-}" ] && uienv+=(--env "MELON_UI_background=$UIB"); [ -n "${TABS:-}" ] && uienv+=(--env "MELON_PROMO_TABS=$TABS"); [ -n "${SSHBIN:-}" ] && uienv+=(--env "MELON_SSH_BIN=$SSHBIN" --env "FAKE_REMOTE_HOME=/private/tmp/promo/remote-home"); [ -n "${AGENT:-}" ] && uienv+=(--env "MELON_PROMO_AGENT=$AGENT"); [ -n "${TOOLS:-}" ] && uienv+=(--env "MELON_PROMO_TOOLS=$TOOLS")
  open -n "$APP" --stderr $WORK/$NAME.log ${uienv[@]+"${uienv[@]}"} --env MELON_FORCE_ENGINE=1 --env MELON_MOCK_KEYCHAIN=1 \
    --env MELON_USER_DATA_DIR=$D/ud --env MELON_APP_SUPPORT=$D/as --env MELON_SKIP_ONBOARDING=1 --env MELON_HOME=$D/home --env MELON_SECRET_KEY=t --env CLAUDE_CONFIG_DIR=/tmp/promo/claude-cfg --env MELON_CORE_ENTRY=/private/tmp/promo/repo-lite/core/dist/index.js --env MELON_WINDOW_FRAME=${FRAME:-300,450,1500,600} \
    --args -ApplePersistenceIgnoreState YES "$@"
  for _ in $(seq 1 40); do PID=$(pgrep -f -- "$OURS" | head -1); [ -n "$PID" ] && $BIN/winlist Melon | grep -q . && break; sleep 1; done
  sleep ${SETTLE:-9}; front; setpos
}
front(){ PID=$(pgrep -f -- "$OURS" | head -1); $BIN/act $PID >/dev/null 2>&1; sleep 1; }
setpos(){ :; }
wall(){ pkill -f "$BIN/fullshot backdrop" 2>/dev/null; (nohup $BIN/fullshot backdrop "$1" >/dev/null 2>&1 &); WALL_IMG=$1; sleep 1; front; }
shot(){ front; sleep 1.5; front; sleep ${SHOT_WAIT:-1.5}; FULLSHOT_PID=$PID $BIN/fullshot capture "$1" "$WALL_IMG"; }
cleanup(){ pkill -f "$BIN/fullshot backdrop" 2>/dev/null; quit_ours; }
