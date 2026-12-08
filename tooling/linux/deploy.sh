#!/usr/bin/env bash
# deploy:linux — send the files of a local folder that differ on the VM (rsync, by checksum).
#   tooling/linux/deploy.sh <local folder> <name>
source "$(dirname "$0")/common.sh"
[ $# -eq 2 ] && [ -d "$1" ] || die "usage: deploy.sh <local folder> <name>"
FROM="$(cd "$1" && pwd)"; NAME="$2"; DEST="$REMOTE/apps/$NAME"
lin_ssh "mkdir -p '$DEST'"
lin_rsync -a --checksum --delete --stats "$FROM/" "$MELON_LINUX_HOST:$DEST/" | grep -E "files transferred|Number of regular files transferred|Total transferred"
lin_ssh "chmod +x '$DEST/out/linux/'chrome* 2>/dev/null; true"
echo "deployed $NAME to $DEST"
