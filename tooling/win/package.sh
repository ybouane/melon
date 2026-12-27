#!/usr/bin/env bash
# Melon for Windows as one zip: the program, its Core and web tools, and install.ps1 which puts it in the user's
# Programs folder with a Start menu shortcut. Unzip anywhere and run install.ps1, or run chrome.exe in place.
#   tooling/win/package.sh            (MELON_WIN_ARCH=arm64|x64; MELON_STAGE_NAME = the stage folder name, default chrome)
source "$(dirname "$0")/common.sh"
tool_env
D=$("$WIN_TOOLS/stage.sh" //chrome:chrome "${MELON_STAGE_NAME:-chrome}" | tail -1)
# MELON_PACKAGE_OUT: where the package goes (default dist/). An official build (MELON_OFFICIAL=1) must have been staged
# with the cloud's configuration (tooling/cloud-json.sh), or the zip is refused.
OUTDIR="${MELON_PACKAGE_OUT:-$REPO/dist}"; mkdir -p "$OUTDIR"
[ "${MELON_OFFICIAL:-0}" != "1" ] || [ -f "$D/out/win/cloud.json" ] || [ "${MELON_WIN_SELF_BUILD:-0}" = "1" ] || die "official package: the staged program has no cloud.json"
[ "${MELON_OFFICIAL:-0}" != "1" ] || [ ! -e "$D/out/win/test-overrides" ] || die "official package: the staged program is a test copy (test-overrides)"
PKG="$OUTDIR/Melon-win-$ARCH"
rm -rf "$PKG"; mkdir -p "$PKG"
# The Vulkan validation layer and mock driver are debugging tools (the Linux packages leave them out too).
rsync -a --exclude 'VkLayer_khronos_validation.*' --exclude 'VkICD_mock_icd.*' "$D/out/win/" "$PKG/Melon/"
cp "$WIN_TOOLS/install.ps1" "$PKG/install.ps1"
# Official packages are code signed (tooling/win/sign.sh). Debug and development builds are not, unless MELON_WIN_SIGN=1.
if { [ "${MELON_OFFICIAL:-0}" = "1" ] && [ "${MELON_WIN_SELF_BUILD:-0}" != "1" ]; } || [ "${MELON_WIN_SIGN:-0}" = "1" ]; then
  "$WIN_TOOLS/sign.sh" "$PKG" >&2
fi
rm -f "$PKG.zip"
(cd "$OUTDIR" && zip -qr "Melon-win-$ARCH.zip" "Melon-win-$ARCH")
echo "$PKG.zip"
