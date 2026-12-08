#!/usr/bin/env bash
# Ubuntu 23.10+ blocks unprivileged user namespaces, which Chromium's sandbox needs. Allow them for the deployed program
# (what Chrome's own .deb does for /opt/google/chrome). Needs sudo on the VM; run once.
source "$(dirname "$0")/common.sh"
PROFILE="abi <abi/4.0>,
include <tunables/global>
profile melon-port $REMOTE/apps/*/out/linux/chrome flags=(unconfined) {
  userns,
  include if exists <local/melon-port>
}"
printf '%s\n' "$PROFILE" | lin_ssh "sudo -S -p '' sh -c 'cat > /etc/apparmor.d/melon-port && apparmor_parser -r /etc/apparmor.d/melon-port && echo loaded'" <<< "$(printf '%s\n' "$MELON_LINUX_PASSWORD"; printf '%s\n' "$PROFILE")"
