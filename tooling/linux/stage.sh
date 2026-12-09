#!/usr/bin/env bash
# Collect what a built target needs to run into $OUT/stage/<name> and print that folder.
#   tooling/linux/stage.sh <gn label> <name>        e.g. //chrome:chrome melon
source "$(dirname "$0")/common.sh"
[ $# -eq 2 ] || die "usage: stage.sh <gn label, e.g. //chrome:chrome> <name>"
tool_env
LABEL="$1"; DEST="$OUT/stage/$2"
BIN="$DEST/out/linux"
mkdir -p "$BIN"
cd "$SRC"
gn desc "$OUT_NAME" "$LABEL" runtime_deps | while read -r dep; do
  [ -n "$dep" ] || continue
  case "$dep" in
    *.o|*.a|*.TOC) continue ;;
    ../../*) to="$DEST/${dep#../../}" ;;
    *) to="$BIN/${dep#./}" ;;
  esac
  mkdir -p "$(dirname "$to")"
  rsync -a "$OUT/${dep%/}" "$(dirname "$to")/"
done
rsync -a "$OUT"/*.pak "$BIN/" 2>/dev/null || true
if [ "$LABEL" = //chrome:chrome ]; then
  CORE="$REPO/dist/linux-runtime-$ARCH/core"
  [ ! -d "$CORE" ] || rsync -a --delete "$CORE/" "$BIN/core/"
  "$REPO/tooling/melon-version.sh" > "$BIN/version.txt"
  # Official builds (MELON_OFFICIAL=1) carry the cloud's configuration beside the program (tooling/cloud-json.sh).
  "$REPO/tooling/cloud-json.sh" "$BIN"
  # The self-updater's feed is that cloud (the Windows build does the same; a package install only reads it); a self-build has
  # none, so its updates stay off. MELON_UPDATE_FEED points a test build at a local feed (tooling/linux/update-e2e.sh).
  rm -f "$BIN/update.json"
  if [ -n "${MELON_UPDATE_FEED:-}" ]; then
    python3 -I -c 'import json, sys; print(json.dumps({"feed": sys.argv[1]}))' "$MELON_UPDATE_FEED" > "$BIN/update.json"
  elif [ -f "$BIN/cloud.json" ]; then
    python3 -I -c 'import json, sys; print(json.dumps({"feed": json.load(open(sys.argv[1]))["url"]}))' "$BIN/cloud.json" > "$BIN/update.json"
  fi
  [ ! -f "$REPO/apps/browser-chrome/dist/index.html" ] || rsync -a --delete "$REPO/apps/browser-chrome/dist/" "$BIN/webapp/"
  # Unneeded weight on the VM: debug info, unit-test data.
  find "$BIN" -name '*.dwp' -delete 2>/dev/null || true
  # Cross-built binaries keep the Mac's strip out of the way: shrink with the toolchain's.
  STRIP="$SRC/third_party/llvm-build/Release+Asserts/bin/llvm-strip"
  find "$BIN" -maxdepth 1 \( -name '*.so' -o -name chrome -o -name chrome_sandbox -o -name chrome_crashpad_handler \) -type f -exec "$STRIP" --strip-unneeded {} + 2>/dev/null || true
fi
echo "$DEST"
