#!/usr/bin/env bash
# Retrieve the Chromium source + general resources (PLAN.md §15). Mirrors the clone phase of
# ungoogled-chromium-macos/build.sh: ./retrieve_and_unpack_resource.sh -g <arch> (uses clone.py). Large
# download (tens of GB). Re-runnable (uses the download cache); if it fails mid-download, remove
# ungoogled-chromium-macos/build/download_cache and retry.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./config.env
ENGINE="$PWD"
HM="$ENGINE/$UNGOOGLED_MACOS_DIR"
export PATH="$ENGINE/$DEPOT_TOOLS_DIR:$PATH"
ARCH="${1:-$TARGET_CPU}"

[ -d "$HM" ] || { echo "Run ./build/00-bootstrap.sh first."; exit 1; }
command -v greadlink >/dev/null || { echo "greadlink missing — run ./build/00-bootstrap.sh --install"; exit 1; }

mkdir -p "$HM/build/download_cache"
cd "$HM"
./retrieve_and_unpack_resource.sh -g "$ARCH"

echo "==> Source retrieved at $HM/build/src — next: ./build/20-apply.sh"
