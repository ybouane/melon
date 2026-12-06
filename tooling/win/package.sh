#!/usr/bin/env bash
# Melon for Windows as one zip: the program, its Core and web tools, and install.ps1 which puts it in the user's
# Programs folder with a Start menu shortcut. Unzip anywhere and run install.ps1, or run chrome.exe in place.
#   tooling/win/package.sh            (MELON_WIN_ARCH=arm64|x64)
source "$(dirname "$0")/common.sh"
tool_env
D=$("$WIN_TOOLS/stage.sh" //chrome:chrome chrome | tail -1)
PKG="$REPO/dist/Melon-win-$ARCH"
rm -rf "$PKG"; mkdir -p "$PKG"
rsync -a "$D/out/win/" "$PKG/Melon/"
cp "$WIN_TOOLS/install.ps1" "$PKG/install.ps1"
rm -f "$PKG.zip"
(cd "$REPO/dist" && zip -qr "Melon-win-$ARCH.zip" "Melon-win-$ARCH")
echo "$PKG.zip"
