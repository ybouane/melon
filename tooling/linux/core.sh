#!/usr/bin/env bash
# core:linux — package Core with its Node runtime for Linux, unpacked where stage.sh and the shell take it.
source "$(dirname "$0")/common.sh"
OUTDIR="$REPO/dist/linux-runtime-$ARCH"
rm -rf "$OUTDIR"
env -u MELON_SOCK node "$REPO/tooling/package-core.mjs" --os linux --arch "$ARCH" --runtime node --out "$OUTDIR"
mkdir "$OUTDIR/core"
tar -xzf "$OUTDIR"/melon-service-*.tar.gz -C "$OUTDIR/core" --strip-components 1
echo "$OUTDIR/core"
