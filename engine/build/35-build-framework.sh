#!/usr/bin/env bash
# Build the embeddable Melon.framework — the Chromium engine the native
# Swift/AppKit shell loads (macos/.../EngineBridge.swift looks up `MelonEngine` inside it, and
# EngineContentView looks for engine/build/out/Melon.framework).
#
# Two phases, both resumable (ninja continues where it left off):
#   * --check  : compile ONLY the embedding source_set (melon/embedder:melon_embedder). Fast;
#                surfaces compile errors in the embedding code without the multi-hour link.
#   * (default): build the full mac_framework_bundle //melon/embedder:Melon (links the whole
#                browser + //extensions stack — HOURS), then copy it to engine/build/out/.
#
# MELON_NINJA_JOBS caps the parallel jobs (default: ninja's own).
# Prereqs: ./build/20-apply.sh (MELON_INTEGRATE=1, so the overlay + patch 0003 are in the tree)
# and ./build/25-configure.sh (gn gen) must have run. A standard ninja is required (the pyenv
# jobserver-pipe ninja no-ops — see _common.sh); we prefer Homebrew's.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

[ -f "$OUT/build.ninja" ] || { echo "Not configured (no build.ninja) — run ./build/25-configure.sh first."; exit 1; }
./build/restore-quarantine.sh "$SRC"   # trees prepared before it was part of 20-apply.sh

# Keep the in-tree embedder sources in sync with the overlay, and TOUCH them so ninja rebuilds.
# rsync -a preserves source mtimes; if the overlay file's mtime is older than the prior .o, ninja
# would (wrongly) skip recompiling it. We rsync (checksum) then bump mtimes to now so any content
# change is always picked up. (This is the same overlay 20-apply.sh rsyncs, scoped to the embedder.)
if [ -d "$ENGINE/overlay/melon/embedder" ] && command -v rsync >/dev/null; then
  rsync -a --checksum "$ENGINE/overlay/melon/embedder/" "$SRC/melon/embedder/"
  touch -m "$SRC"/melon/embedder/*.mm "$SRC"/melon/embedder/*.h "$SRC"/melon/embedder/*.cc 2>/dev/null || true
fi

# Pick a STANDARD ninja (Homebrew), not the depot_tools/pyenv jobserver-pipe variant.
NINJA="$(command -v ninja)"
for cand in "$(brew --prefix 2>/dev/null)/bin/ninja" /opt/homebrew/bin/ninja /usr/local/bin/ninja; do
  if [ -x "$cand" ] && ! "$cand" --version 2>/dev/null | grep -q "jobserver-pipe"; then NINJA="$cand"; break; fi
done
echo "Using ninja: $NINJA ($($NINJA --version 2>/dev/null))"

cd "$SRC"

if [ "${1:-}" = "--check" ]; then
  echo "==> Compile-checking the Melon embedding source_set (no full link)…"
  # Every overlay translation unit (listed explicitly: the source_set's own stamp would also pull the link deps).
  OBJS=""
  for f in melon_engine.mm melon_main_delegate.mm melon_device_chooser.mm melon_content_browser_client.cc \
           melon_stub_browser_window.cc melon_url_loader_factory.cc melon_content_client.cc \
           melon_content_renderer_client.cc melon_autofill_ui.mm melon_webapps.mm melon_blocklist.cc melon_tab_awake.cc melon_extension_updater.cc melon_tab_sharing.cc; do
    OBJS="$OBJS obj/melon/embedder/melon_embedder/${f%.*}.o"
  done
  # -k 0: keep going so every overlay compile error shows in one pass (they hide behind the first failing TU).
  "$NINJA" ${MELON_NINJA_JOBS:+-j "$MELON_NINJA_JOBS"} -C "out/$OUT_NAME" -k 0 $OBJS
  echo "==> melon_embedder compiles. Re-run without --check for the full framework link."
  exit 0
fi

echo "==> Building Melon.framework + child-process helpers (full link — this takes HOURS)…"
"$NINJA" ${MELON_NINJA_JOBS:+-j "$MELON_NINJA_JOBS"} -C "out/$OUT_NAME" melon/embedder:Melon melon/embedder:melon_helper_app_default \
         melon/embedder:melon_helper_app_renderer melon/embedder:melon_helper_app_gpu

# ── Populate the framework Resources/ + Libraries/ from the already-built Chromium framework ──
# These generic Chromium runtime artifacts (paks, locales, icudtl.dat, v8 snapshot, ANGLE +
# SwiftShader dylibs) are byte-identical to the prior full Chromium build's; copying them avoids
# re-plumbing chrome's restricted-visibility bundle_data into the Melon overlay. See BUILD.gn.
CHROME_FW="$OUT/Chromium Framework.framework/Versions/Current"
MELON_FW="$OUT/Melon.framework/Versions/C"
if [ -d "$CHROME_FW/Resources" ]; then
  echo "==> Copying Resources/ (paks, locales, icudtl.dat, v8 snapshot) into Melon.framework…"
  mkdir -p "$MELON_FW/Resources"
  # Copy every pak (root + 100/200 percent), icu data, and v8 snapshot, plus all locale .lproj.
  cp -R "$CHROME_FW/Resources/"*.pak "$MELON_FW/Resources/" 2>/dev/null || true
  cp -R "$CHROME_FW/Resources/icudtl.dat" "$MELON_FW/Resources/" 2>/dev/null || true
  cp -R "$CHROME_FW/Resources/"*.bin "$MELON_FW/Resources/" 2>/dev/null || true
  # Locale paks (hundreds of <lang>.lproj/locale.pak).
  ( cd "$CHROME_FW/Resources" && find . -name '*.lproj' -type d -print0 \
      | xargs -0 -I{} cp -R "{}" "$MELON_FW/Resources/" ) 2>/dev/null || true
fi
if [ -d "$CHROME_FW/Libraries" ]; then
  echo "==> Copying Libraries/ (ANGLE + SwiftShader dylibs) into Melon.framework…"
  mkdir -p "$MELON_FW/Libraries"
  cp -R "$CHROME_FW/Libraries/"* "$MELON_FW/Libraries/" 2>/dev/null || true
fi
# Crashpad handler: the browser process starts it from <framework>/Helpers/chrome_crashpad_handler
# (components/crash/core/app/crashpad_mac.mm). It's a generic binary; copy it next to the Melon
# helper apps (which GN already placed in Helpers/).
if [ -f "$CHROME_FW/Helpers/chrome_crashpad_handler" ]; then
  echo "==> Copying chrome_crashpad_handler into Melon.framework/Helpers…"
  cp "$CHROME_FW/Helpers/chrome_crashpad_handler" "$MELON_FW/Helpers/" 2>/dev/null || true
fi

echo "==> Melon.framework contents:"
ls -la "$MELON_FW"
echo "    Resources paks:"; ls "$MELON_FW/Resources/"*.pak "$MELON_FW/Resources/icudtl.dat" 2>/dev/null
echo "    Helpers:"; ls "$MELON_FW/Helpers/" 2>/dev/null

# Stage the built framework where the Swift shell looks for it.
DEST="${MELON_FW_DEST:-$ENGINE/build/out}"
mkdir -p "$DEST"
rm -rf "$DEST/Melon.framework"
# -R preserves the framework's Versions/Current symlink structure.
cp -R "$OUT/Melon.framework" "$DEST/Melon.framework"
echo "==> Built + staged $DEST/Melon.framework"
echo "    The Swift shell (EngineContentView) will load it; run with MELON_FORCE_ENGINE=1 to require it."
