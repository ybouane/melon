#!/usr/bin/env bash
# build:win — cross-compile Windows targets (MELON_WIN_ARCH=x64|arm64) on this Mac.   tooling/win/build.sh [target ...]
source "$(dirname "$0")/common.sh"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/win/setup.sh"
[ -f "$SRC/.melon_prepared" ] || die "the checkout does not have the Chromium patches yet; run tooling/win/prepare.sh"
tool_env
toolchain_env
TARGETS=("$@")
[ ${#TARGETS[@]} -gt 0 ] || TARGETS=(base_unittests)
mkdir -p "$OUT"
# Melon's Windows/Linux shell is copied into the checkout, as the macOS build does with the embedder.
mkdir -p "$SRC/melon/desktop_shell"
rsync -a --checksum "$REPO/engine/overlay/melon/desktop_shell/" "$SRC/melon/desktop_shell/"
[ -f "$OUT/args.gn" ] || sed "s/^target_cpu = .*/target_cpu = \"$ARCH\"/" "$WIN_TOOLS/args.gn" > "$OUT/args.gn"
grep -q '^root_extra_deps' "$OUT/args.gn" || grep '^root_extra_deps' "$WIN_TOOLS/args.gn" >> "$OUT/args.gn"
# The shell UI, served by melon_shell from the folder beside it.
if [ -f "$REPO/apps/shell-ui/dist/index.html" ]; then
  mkdir -p "$OUT/shell_ui"
  rsync -a --checksum "$REPO/apps/shell-ui/dist/" "$OUT/shell_ui/"
fi
cd "$SRC"
# Chromium patches the Windows checkout needs, applied once.
for patch in "$WIN_TOOLS"/patches/*.patch; do
  git apply --reverse --check "$patch" 2>/dev/null || git apply "$patch" || die "cannot apply $patch"
done
gn gen "$OUT_NAME"
autoninja -C "$OUT_NAME" "${TARGETS[@]}"
