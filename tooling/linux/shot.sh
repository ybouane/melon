#!/usr/bin/env bash
# Picture of the running Melon window (its composited output) via the test watcher: shot.sh <name> [dest dir] [remote shot dir]
source "$(dirname "$0")/common.sh"
NAME="$1"; DEST="${2:-$(results_dir shots)}"; RS="${3:-/tmp/shots}"
lin_ssh "rm -f '$RS/$NAME.png'; echo '$NAME' > '$RS/request'; for i in 1 2 3 4 5 6 7 8 9 10; do [ -f '$RS/$NAME.png' ] && break; sleep 1; done; sleep 1"
lin_rsync -a "$(lin_target):$RS/$NAME.png" "$DEST/"
echo "$DEST/$NAME.png"
