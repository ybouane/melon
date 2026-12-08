#!/usr/bin/env bash
# run:linux — start a deployed program in the VM's signed-in desktop session, take window pictures through the shell's
# own test watcher (MELON_SHOT_DIR), bring back logs and pictures, stop the program.
#   tooling/linux/run.sh <name> <program relative to out/linux> [args ...]
# The Core's data lives in <profile folder>/melon (--melon-home), so test runs never touch ~/.local/share/melon; pass your own --melon-home to override.
# Env: MELON_LINUX_WAIT (seconds before the first picture, default 20), MELON_LINUX_SHOTS ("name1 name2": pictures, 3 s
# apart; default "main"), MELON_LINUX_HOME (a profile folder on the VM to reuse), MELON_LINUX_NO_SANDBOX=1 (opt in to --no-sandbox;
# the default keeps the sandbox, which Ubuntu 24.04 allows only after the AppArmor profile of apparmor.sh), MELON_LINUX_STAY=1 (leave it running), MELON_LINUX_ENV ("A=1 B=2": extra environment).
source "$(dirname "$0")/common.sh"
[ $# -ge 2 ] || die "usage: run.sh <name> <program> [args ...]"
NAME="$1"; PROG="$2"; shift 2
APP="$REMOTE/apps/$NAME/out/linux"
RUN="$REMOTE/runs/$NAME-$(date +%H%M%S)"
RES=$(results_dir "$NAME")
SHOTS="${MELON_LINUX_SHOTS:-main}"
SANDBOX=""; [ "${MELON_LINUX_NO_SANDBOX:-0}" = 1 ] && SANDBOX=--no-sandbox
ARGS=""; for a in "$@"; do ARGS="$ARGS $(printf '%q' "$a")"; done
lin_ssh "bash -s" <<REMOTE_SH > "$RES/run.out" 2>&1 || true
set -u
mkdir -p '$RUN/shots' '$RUN/home'
export XDG_RUNTIME_DIR=/run/user/\$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$(id -u)/bus
export WAYLAND_DISPLAY=\${WAYLAND_DISPLAY:-wayland-0} DISPLAY=\${DISPLAY:-:0}
for v in XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_DATA_DIRS DESKTOP_SESSION; do
  val=\$(tr '\\0' '\\n' < /proc/\$(pgrep -u \$(id -u) -x gnome-shell | head -1)/environ 2>/dev/null | sed -n "s/^\$v=//p"); [ -z "\$val" ] || export \$v="\$val"
done
export MELON_SHOT_DIR='$RUN/shots' ${MELON_LINUX_ENV:-}
cd '$APP'
nohup ./$PROG --enable-logging=stderr --user-data-dir='${MELON_LINUX_HOME:-$RUN/home}' --no-first-run --melon-home='${MELON_LINUX_HOME:-$RUN/home}/melon' $SANDBOX $ARGS > '$RUN/chrome.log' 2>&1 &
PID=\$!
echo "pid \$PID"
sleep ${MELON_LINUX_WAIT:-20}
for s in $SHOTS; do echo "\$s" > '$RUN/shots/request'; sleep 3; done
ps -o pid,rss,cmd -p \$PID | cut -c1-150
if [ "${MELON_LINUX_STAY:-0}" != 1 ]; then pkill -P \$PID; kill \$PID; sleep 2; ps -p \$PID >/dev/null && kill -9 \$PID; fi
echo "run dir $RUN"
REMOTE_SH
cat "$RES/run.out"
RDIR=$(sed -n 's/^run dir //p' "$RES/run.out" | tail -1)
if [ -n "$RDIR" ]; then
  lin_rsync -a "$(lin_target):$RDIR/shots/" "$RES/" 2>/dev/null || true
  lin_rsync -a "$(lin_target):$RDIR/chrome.log" "$RES/" 2>/dev/null || true
fi
echo "results: $RES"
