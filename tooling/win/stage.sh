#!/usr/bin/env bash
# Collect what a built target needs to run into $OUT/stage/<name> and print that folder.
#   tooling/win/stage.sh <gn label> <name>
source "$(dirname "$0")/common.sh"
[ $# -eq 2 ] || die "usage: stage.sh <gn label, e.g. //base:base_unittests> <name>"
tool_env
toolchain_env
LABEL="$1"; DEST="$OUT/stage/$2"
# Chromium tests look for source files two folders above the program, so the layout is kept: out/win/ and the sources.
BIN="$DEST/out/win"
mkdir -p "$BIN"
cd "$SRC"
# GN lists runtime files relative to the out folder; files from the source tree (../../x) keep their path.
gn desc "$OUT_NAME" "$LABEL" runtime_deps | while read -r dep; do
  [ -n "$dep" ] || continue
  case "$dep" in
    *.pdb) continue ;;
    ../../*) to="$DEST/${dep#../../}" ;;
    *) to="$BIN/${dep#./}" ;;
  esac
  mkdir -p "$(dirname "$to")"
  rsync -a "$OUT/${dep%/}" "$(dirname "$to")/"
done
# Resource packs a program loads by name are not all listed as runtime deps (views_examples_resources.pak, ui_test.pak).
rsync -a "$OUT"/*.pak "$BIN/"
# The shell's Core (tooling/win/core.sh) and web tools sit beside the program.
if [ "$LABEL" = //chrome:chrome ]; then
  CORE="$REPO/dist/win-runtime-$ARCH/core"
  [ ! -d "$CORE" ] || rsync -a --delete "$CORE/" "$BIN/core/"
  "$REPO/tooling/melon-version.sh" > "$BIN/version.txt"
  # Official builds (MELON_OFFICIAL=1) carry the cloud's configuration beside the program (tooling/cloud-json.sh).
  "$REPO/tooling/cloud-json.sh" "$BIN"
  # The self-updater's feed is that cloud (the Mac's updater does the same); a self-build has none, so its updates stay off.
  rm -f "$BIN/update.json"
  if [ -f "$BIN/cloud.json" ]; then
    python3 -I -c 'import json, sys; print(json.dumps({"feed": json.load(open(sys.argv[1]))["url"]}))' "$BIN/cloud.json" > "$BIN/update.json"
  fi
  [ ! -f "$REPO/apps/browser-chrome/dist/index.html" ] || rsync -a --delete "$REPO/apps/browser-chrome/dist/" "$BIN/webapp/"
fi
echo "$DEST"
