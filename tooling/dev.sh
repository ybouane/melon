#!/usr/bin/env bash
# Dev runner (PLAN.md §18.2 Track 1): build the Workspace and run the Core + web host together.
# This is the fastest way to see Commander working without the engine — the native shell or any
# Chromium can point at the web host while the Core does the OS-facing work.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Building packages + Core"
pnpm build:packages
pnpm build:core

echo "==> Starting Core (ws://127.0.0.1:8787) and web host (http://localhost:5173)"
echo "    Ctrl-C to stop both."
pnpm dev:core &
CORE_PID=$!
trap 'kill $CORE_PID 2>/dev/null || true' EXIT
pnpm dev:host
