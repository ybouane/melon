#!/usr/bin/env bash
# Build the Intel (x64) Melon.framework on this Apple Silicon Mac: the browser's resources and libraries first (the
# `chrome` target of out/DefaultX64: 35-build-framework.sh copies the generic runtime pieces from it), then the framework
# and helpers. Resumable. HOURS. Needs ./build/26-configure-x64.sh. Result: engine/build/out-x64/Melon.framework.
set -euxo pipefail
cd "$(dirname "$0")/.."
export MELON_OUT_NAME=DefaultX64
source ./build/_common.sh
require_python
raise_limits
[ -f "$OUT/build.ninja" ] || { echo "Not configured: run ./build/26-configure-x64.sh"; exit 1; }
NINJA=/opt/homebrew/bin/ninja
./build/restore-quarantine.sh "$SRC"
cd "$SRC"
"$NINJA" ${MELON_NINJA_JOBS:+-j "$MELON_NINJA_JOBS"} -C "out/$OUT_NAME" chrome
cd "$ENGINE"
MELON_FW_DEST="$ENGINE/build/out-x64" ./build/35-build-framework.sh
lipo -archs "$ENGINE/build/out-x64/Melon.framework/Melon"
