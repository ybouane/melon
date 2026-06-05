#!/usr/bin/env bash
# Compile (PLAN.md §15). Mirrors build.sh: ninja -C out/Default chrome chromedriver. HOURS.
# Resumable: ninja picks up where it left off. If the toolchain/config is wrong, re-run
# ./build/20-apply.sh first.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./config.env
ENGINE="$PWD"
SRC="$ENGINE/$UNGOOGLED_MACOS_DIR/build/src"
export PATH="$ENGINE/$DEPOT_TOOLS_DIR:$PATH"

[ -d "$SRC/out/Default" ] || { echo "Not configured — run ./build/20-apply.sh first."; exit 1; }
command -v ninja >/dev/null || { echo "ninja missing — run ./build/00-bootstrap.sh --install"; exit 1; }

cd "$SRC"
ninja -C out/Default chrome chromedriver

echo "==> Built ungoogled-chromium.app at $SRC/out/Default — next: ./build/40-package.sh"
