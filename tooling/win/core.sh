#!/usr/bin/env bash
# core:win — package Core with its Node runtime for the Windows target, unpacked where deploy.sh and the shell take it.
#   tooling/win/core.sh
source "$(dirname "$0")/common.sh"
OUTDIR="$REPO/dist/win-runtime-$ARCH"
rm -rf "$OUTDIR"
env -u MELON_SOCK node "$REPO/tooling/package-core.mjs" --os win32 --arch "$ARCH" --runtime node --out "$OUTDIR"
mkdir "$OUTDIR/core"
tar -xzf "$OUTDIR"/melon-service-*.tar.gz -C "$OUTDIR/core" --strip-components 1
echo "$OUTDIR/core"
