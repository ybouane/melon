#!/usr/bin/env bash
# Start (or restart) Melon on the VM for interactive driving: DevTools on 19222 here (tunnel), pictures through shot.sh.
# MELON_LINUX_HOME names the profile folder (kept between runs; fresh: a new name).
source "$(dirname "$0")/common.sh"
H="${MELON_LINUX_HOME:-$REMOTE/home-dev}"
lin_ssh "pkill -u \$(id -u) -x chrome; sleep 2; rm -rf /tmp/shots; mkdir -p /tmp/shots" || true
MELON_LINUX_STAY=1 MELON_LINUX_WAIT=10 MELON_LINUX_HOME="$H" MELON_LINUX_ENV="MELON_SHOT_DIR=/tmp/shots ${MELON_LINUX_ENV:-}" "$LIN_TOOLS/run.sh" melon chrome --remote-debugging-port=9222 "$@" | tail -3
"$LIN_TOOLS/tunnel.sh"
