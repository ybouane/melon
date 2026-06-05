#!/usr/bin/env bash
# Retrieve the Chromium source + general resources (PLAN.md §15). Mirrors the clone phase of
# ungoogled-chromium-macos/build.sh: ./retrieve_and_unpack_resource.sh -g <arch> (clone.py → gclient sync).
# Large download (tens of GB). clone.py cannot clone into a non-empty build/src, so a partial
# tree from a failed run must be removed first — pass CLEAN=1 to do that automatically.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh
require_python   # gclient needs python >= 3.11.4

[ -d "$HM" ] || { echo "Run ./build/00-bootstrap.sh first."; exit 1; }
command -v greadlink >/dev/null || { echo "greadlink missing — run ./build/00-bootstrap.sh --install"; exit 1; }

# A complete sync leaves third_party populated; a partial one (failed gclient) leaves a stub.
if [ -d "$SRC" ] && [ ! -f "$SRC/.commander_synced" ]; then
  if [ "${CLEAN:-0}" = "1" ]; then
    echo "==> Removing partial source tree ($SRC)"
    rm -rf "$SRC"
  else
    echo "A previous (incomplete) source tree exists at:"
    echo "  $SRC"
    echo "clone.py can't reuse it. Re-run with CLEAN=1 to wipe and re-sync:"
    echo "  CLEAN=1 ./build/10-sync.sh"
    exit 1
  fi
fi

mkdir -p "$DL_CACHE"
cd "$HM"
./retrieve_and_unpack_resource.sh -g "$ARCH"
touch "$SRC/.commander_synced"

echo "==> Source retrieved at $SRC — next: ./build/20-apply.sh"
