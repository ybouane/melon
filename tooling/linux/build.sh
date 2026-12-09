#!/usr/bin/env bash
# build:linux — cross-compile Linux arm64 targets on this Mac.   tooling/linux/build.sh [target ...]   (default: chrome)
source "$(dirname "$0")/common.sh"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/linux/setup.sh"
[ -f "$SRC/.melon_prepared" ] || die "the checkout does not have the Chromium patches yet; run tooling/linux/prepare.sh"
tool_env
TARGETS=("$@")
[ ${#TARGETS[@]} -gt 0 ] || TARGETS=(chrome)
mkdir -p "$OUT"
mkdir -p "$SRC/melon/desktop_shell" "$SRC/melon/embedder"
rsync -a --checksum --delete "$REPO/engine/overlay/melon/desktop_shell/" "$SRC/melon/desktop_shell/"
rsync -a --checksum --exclude BUILD.gn "$REPO/engine/overlay/melon/embedder/" "$SRC/melon/embedder/"
# The program is called Melon and keeps its data in ~/.config/melon (same branding file as the Windows build).
BRANDING="COMPANY_FULLNAME=The Melon Authors
COMPANY_SHORTNAME=The Melon Authors
PRODUCT_FULLNAME=Melon
PRODUCT_SHORTNAME=Melon
PRODUCT_INSTALLER_FULLNAME=Melon Installer
PRODUCT_INSTALLER_SHORTNAME=Melon Installer
COPYRIGHT=Copyright @LASTCHANGE_YEAR@ The Melon Authors. All rights reserved.
MAC_BUNDLE_ID=org.chromium.Chromium
MAC_CREATOR_CODE=Cr24
MAC_TEAM_ID="
[ "$(cat "$SRC/chrome/app/theme/chromium/BRANDING")" = "$BRANDING" ] || printf '%s\n' "$BRANDING" > "$SRC/chrome/app/theme/chromium/BRANDING"
[ -f "$OUT/args.gn" ] || cp "$LIN_TOOLS/args.gn" "$OUT/args.gn"
# The shell UI, served from the folder beside the program.
if [ -f "$REPO/apps/shell-ui/dist/index.html" ]; then
  mkdir -p "$OUT/shell_ui"
  rsync -a --checksum "$REPO/apps/shell-ui/dist/" "$OUT/shell_ui/"
fi
"$REPO/tooling/desktop-brand.sh" "$SRC" "$OUT/shell_ui"
cd "$SRC"
for patch in "$LIN_TOOLS"/patches/*.patch; do
  git apply --reverse --check "$patch" 2>/dev/null || git apply "$patch" || die "cannot apply $patch"
done
gn gen "$OUT_NAME"
autoninja -C "$OUT_NAME" "${TARGETS[@]}"
