#!/usr/bin/env bash
# UI-only loop: build the shell UI, copy it into the program on the VM and reload the shell page of a Melon started by start.sh.
source "$(dirname "$0")/common.sh"
(cd "$REPO/apps/shell-ui" && PATH="$HOME/.nvm/versions/node/v20.19.3/bin:$PATH" npm run build >/dev/null 2>&1) || die "shell UI build failed"
lin_rsync -a --delete "$REPO/apps/shell-ui/dist/" "$(lin_target):$REMOTE/apps/melon/out/linux/shell_ui/"
node "$LIN_TOOLS/drive.mjs" cdp Page.reload '{"ignoreCache":true}' >/dev/null || true
sleep 3
