#!/bin/bash
# Copies the built notes editor page (apps/browser-chrome, Vite entry `notes-editor` → dist-notes-editor/) into the
# iOS app as ios/MelonMobile/Notes/Editor/ (docs/NOTES.md §7.2). The app bundles that folder as-is (a folder, so the
# page's relative asset paths keep working) and loads Editor/index.html with loadFileURL(_:allowingReadAccessTo:).
#
#   ios/tooling/copy-notes-editor.sh            # copy an existing build
#   ios/tooling/copy-notes-editor.sh --build    # build it first (npm run build in apps/browser-chrome)
#
# It replaces whatever is in Notes/Editor (the stand-in page included).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/apps/browser-chrome/dist-notes-editor"
DST="$ROOT/ios/MelonMobile/Notes/Editor"

if [[ "${1:-}" == "--build" ]]; then
  (cd "$ROOT/apps/browser-chrome" && npm run build)
fi
if [[ ! -f "$SRC/index.html" ]]; then
  echo "No $SRC/index.html: build the notes editor first (apps/browser-chrome: npm run build), or pass --build." >&2
  exit 1
fi
# The page must load from file:// inside the app: relative asset URLs only.
if grep -Eq '(src|href)="/[^/]' "$SRC/index.html"; then
  echo "warning: $SRC/index.html references absolute paths (\"/…\"); the Vite entry needs base: './' to load from the app bundle." >&2
fi
rm -rf "$DST"
mkdir -p "$DST"
cp -R "$SRC/." "$DST/"
# Source maps don't belong in the app.
find "$DST" -name '*.map' -delete
echo "Copied $(find "$DST" -type f | wc -l | tr -d ' ') files into ${DST#$ROOT/}"
