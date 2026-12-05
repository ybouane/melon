#!/usr/bin/env bash
# build:win — cross-compile Windows x64 targets on this Mac.   tooling/win/build.sh [target ...]
source "$(dirname "$0")/common.sh"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/win/setup.sh"
tool_env
toolchain_env
TARGETS=("$@")
[ ${#TARGETS[@]} -gt 0 ] || TARGETS=(base_unittests)
mkdir -p "$OUT"
[ -f "$OUT/args.gn" ] || cp "$WIN_TOOLS/args.gn" "$OUT/args.gn"
cd "$SRC"
gn gen "$OUT_NAME"
autoninja -C "$OUT_NAME" "${TARGETS[@]}"
