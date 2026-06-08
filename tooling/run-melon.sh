#!/usr/bin/env bash
# Build + launch the REAL Melon — the native AppKit/SwiftUI browser shell (PLAN.md §2.1, §16).
#
# This replaces the old "web app inside app-mode Chromium" preview (which could never be a real
# browser — iframes are X-Frame-Options-blocked). Melon.app IS the browser now: native Arc chrome
# (sidebar, command bar, tabs) with real web tabs. It launches the Core for the dev-workspace
# panes. Web tabs render through Chromium once the engine framework is built (engine/); until then
# through the WebKit fallback, so the UI is fully exercised.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

echo "==> building the Core (so the shell can launch it: spaces/git/agents/terminal)"
pnpm build:packages >/dev/null 2>&1 || pnpm build:packages
pnpm build:core >/dev/null 2>&1 || pnpm build:core

echo "==> building Melon.app (native shell)"
./tooling/build-app.sh "${1:-}"

APP="$ROOT/dist/Melon.app"
echo "==> launching $APP"
open "$APP"

echo ""
echo "Melon launched. The Core runs as a child of the app (quit Melon to stop it)."
echo "Shortcuts: ⌘T go · ⌘L edit URL · ⌘R reload · ⌘[ / ⌘] back/forward · ⌘\\ split · ⌘W close tab"
