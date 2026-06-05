#!/usr/bin/env bash
# Compile (PLAN.md §15). Mirrors build.sh: ninja -C out/Default chrome chromedriver. HOURS.
# Resumable: ninja continues where it left off. If out/Default has no build.ninja, run
# ./build/20-apply.sh first (gn gen).
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

[ -f "$SRC/out/Default/build.ninja" ] || { echo "Not configured (no build.ninja) — run ./build/20-apply.sh first."; exit 1; }
command -v ninja >/dev/null || { echo "ninja missing — run ./build/00-bootstrap.sh --install"; exit 1; }

cd "$SRC"
ninja -C out/Default chrome chromedriver

echo "==> Built ungoogled-chromium.app under $OUT — next: ./build/40-package.sh"
