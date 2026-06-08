#!/usr/bin/env bash
# Rebrand the built engine app to "Melon" (PLAN.md §16). Run after ./build/30-build.sh (or pass an
# .app path). ungoogled produces "Chromium.app"; this copies it to Melon.app, sets the visible
# name, and ad-hoc-signs it so it launches locally. Deep rebrand (bundle id, icons, Sparkle feed,
# in-product strings via Chromium's name-substitution) is follow-on.
set -euo pipefail
cd "$(dirname "$0")/.."
source ./config.env
OUT="$PWD/$UC_MACOS_DIR/build/src/out/Default"

# Auto-detect the main app (Chromium.app / Ungoogled Chromium.app …), ignoring the Helper apps.
if [ -n "${1:-}" ]; then
  APP_SRC="$1"
else
  APP_SRC="$(/usr/bin/find "$OUT" -maxdepth 1 -name '*.app' ! -name '*Helper*' -print -quit 2>/dev/null || true)"
fi
[ -n "$APP_SRC" ] && [ -d "$APP_SRC" ] || { echo "No built .app found in $OUT — build the engine first (./build/30-build.sh)."; exit 1; }

DEST="$(dirname "$APP_SRC")/Melon.app"
echo "==> Branding $APP_SRC → $DEST"
rm -rf "$DEST"
cp -R "$APP_SRC" "$DEST"

PLIST="$DEST/Contents/Info.plist"
set_plist() { /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"; }
set_plist CFBundleName "Melon"
set_plist CFBundleDisplayName "Melon"

codesign --force --deep --sign - "$DEST" 2>/dev/null \
  || echo "   (ad-hoc re-sign failed/skipped — sign with Developer ID for distribution)"

echo "==> Done: $DEST"
echo "    Follow-on for a complete rebrand: bundle id, app icons, Sparkle feed URL, and the"
echo "    in-product strings (via Chromium BRANDING / name_substitution in the fork)."
