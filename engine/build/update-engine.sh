#!/usr/bin/env bash
# Update Melon's engine base to a newer ungoogled-chromium release (PLAN.md §15).
#
# Updates flow: a new Chromium ships → ungoogled-chromium rebases its patch series and tags a
# release → we bump the pin here and re-apply. Because Melon's own surface is tiny/additive
# (chrome://melon overlay + the keyless Web-Store patches), our re-apply is usually a quick
# context refresh, not a real rebase. See docs/adr/0001-engine-base.md.
#
# Usage: ./build/update-engine.sh [<ungoogled-chromium-macos tag>]   (defaults to the newest tag)
set -euo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

[ -d "$HM/.git" ] || { echo "Run ./build/00-bootstrap.sh first."; exit 1; }
( cd "$HM" && git fetch --all --tags )
TAG="${1:-$(cd "$HM" && git tag --sort=-creatordate | head -1)}"
[ -n "$TAG" ] || { echo "No tags found on $UC_MACOS_DIR; pass one explicitly."; exit 1; }

echo "==> Pinning engine base → ungoogled-chromium-macos $TAG"
perl -pi -e "s/^UC_MACOS_REF=.*/UC_MACOS_REF=\"$TAG\"/" config.env

cat <<NEXT

Pinned UC_MACOS_REF="$TAG". Rebuild from a clean tree:

  ./build/00-bootstrap.sh                 # checkout $TAG + submodule
  CLEAN=1 ./build/10-sync.sh              # new Chromium source (tens of GB)
  MELON_INTEGRATE=1 ./build/20-apply.sh   # ungoogled series + Melon patches
       ↳ if a Melon patch rejects: cd $UC_MACOS_DIR/build/src && quilt push -f; edit; quilt refresh
         then re-export it back into engine/patches/melon/ (see that README).
  ./build/25-configure.sh && ./build/30-build.sh && ./branding/apply-branding.sh
NEXT
