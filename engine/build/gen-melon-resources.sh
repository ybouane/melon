#!/usr/bin/env bash
# Generate the grit resource bundle (melon_resources.grd) that chrome://melon serves, from the
# built web app (apps/browser-chrome/dist). Run by 20-apply when MELON_INTEGRATE=1 (PLAN.md §10).
# Produces the .grd next to the overlay's BUILD.gn inside the Chromium tree.
set -euo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

WEBAPP_DIST="$ENGINE/../apps/browser-chrome/dist"
DEST_DIR="$SRC/chrome/browser/melon"   # where 20-apply copied the overlay

[ -f "$WEBAPP_DIST/index.html" ] || {
  echo "Web app not built — run: (cd .. && pnpm --filter @melon/browser-chrome build)"; exit 1; }
[ -d "$DEST_DIR" ] || { echo "Overlay not copied to $DEST_DIR — run 20-apply first."; exit 1; }

GRD="$DEST_DIR/melon_resources.grd"
{
  echo '<?xml version="1.0" encoding="utf-8"?>'
  echo '<grit latest_public_release="0" current_release="1" output_all_resource_defines="false">'
  echo '  <outputs>'
  echo '    <output filename="grit/melon_resources.h" type="rc_header"><emit emit_type="prepend"></emit></output>'
  echo '    <output filename="grit/melon_resources_map.cc" type="resource_file_map_source" />'
  echo '    <output filename="grit/melon_resources_map.h" type="resource_map_header" />'
  echo '    <output filename="melon_resources.pak" type="data_package" />'
  echo '  </outputs>'
  echo '  <release seq="1">'
  echo '    <includes>'
  # Emit one <include> per file in dist, with IDR_MELON_<PATH> ids. index.html → IDR_MELON_INDEX_HTML.
  ( cd "$WEBAPP_DIST" && find . -type f | sed 's|^\./||' ) | while IFS= read -r rel; do
    id="IDR_MELON_$(printf '%s' "$rel" | tr '[:lower:]./-' '[:upper:]___' | tr -c 'A-Z0-9_' '_')"
    echo "      <include name=\"$id\" file=\"dist/$rel\" type=\"BINDATA\" compress=\"gzip\" />"
  done
  echo '    </includes>'
  echo '  </release>'
  echo '</grit>'
} > "$GRD"

# Make the packed app available to grit relative to the grd.
rm -rf "$DEST_DIR/dist"
cp -R "$WEBAPP_DIST" "$DEST_DIR/dist"
echo "==> Wrote $GRD ($(grep -c '<include' "$GRD") resources)"
