#!/bin/sh
# Xcode build phase: ships the shared catalogs (packages/i18n/locales, docs/I18N.md) inside the app.
set -e
out="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/locales"
rm -rf "$out"
mkdir -p "$out"
for f in "$SRCROOT"/../packages/i18n/locales/*.json; do
  [ -f "$f" ] && cp "$f" "$out/"
done
exit 0
