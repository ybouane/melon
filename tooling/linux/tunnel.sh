#!/usr/bin/env bash
# Forward the VM's DevTools port (a Melon started with --remote-debugging-port=9222) to 127.0.0.1:19222.
source "$(dirname "$0")/common.sh"
pkill -f "ssh .*-L 19222:" 2>/dev/null || true
lin_ssh -f -N -L 19222:127.0.0.1:9222 -o ExitOnForwardFailure=yes -o ServerAliveInterval=30
echo "tunnel up: http://127.0.0.1:19222/json"
