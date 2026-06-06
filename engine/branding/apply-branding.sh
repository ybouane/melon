#!/usr/bin/env bash
# Rebrand the built engine app to "Melon" (PLAN.md §16). Run after ./build/30-build.sh (or pass an
# .app path). Produces Melon.app with the user-visible name set and an ad-hoc signature so it
# launches locally. Deep rebrand (bundle id net.*, icons, Sparkle updater feed, in-product
# "ungoogled-chromium" strings via Chromium's name-substitution) is follow-on — this covers the visible name.
set -euo pipefail
cd "$(dirname "$0")/.."
source ./config.env
HM="$PWD/$UNGOOGLED_MACOS_DIR"
OUT="$HM/build/src/out/Default"

APP_SRC="${1:-$OUT/ungoogled-chromium.app}"
[ -d "$APP_SRC" ] || { echo "App not found: $APP_SRC — build the engine first (./build/30-build.sh)."; exit 1; }

DEST="$(dirname "$APP_SRC")/Melon.app"
echo "==> Branding $APP_SRC → $DEST"
rm -rf "$DEST"
cp -R "$APP_SRC" "$DEST"

PLIST="$DEST/Contents/Info.plist"
set_plist() { /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"; }
set_plist CFBundleName "Melon"
set_plist CFBundleDisplayName "Melon"

# Re-sign (ad-hoc) so the renamed bundle launches. Use Developer ID + notarize for distribution.
codesign --force --deep --sign - "$DEST" 2>/dev/null \
  || echo "   (ad-hoc re-sign failed/skipped — sign with Developer ID for distribution)"

echo "==> Done: $DEST"
echo "    Follow-on for a complete rebrand: bundle id, app icons, Sparkle feed URL, and the"
echo "    in-product 'ungoogled-chromium' strings (via Chromium BRANDING / name_substitution in the fork)."
