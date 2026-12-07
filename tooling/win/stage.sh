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
  # Melon Cloud (as tooling/build-app.sh for the Mac): an official build (MELON_OFFICIAL=1) must carry the cloud's
  # origin, its message-signing key and this version's build key, written to cloud.json beside the program for the
  # Core. A self-build carries none, and its cloud features are off. The values only come from the environment.
  rm -f "$BIN/cloud.json"
  if [ "${MELON_OFFICIAL:-0}" = "1" ] && [ "${MELON_WIN_SELF_BUILD:-0}" != "1" ]; then
    [ -n "${MELON_CLOUD_URL:-}" ] || die "official build: set MELON_CLOUD_URL (https://…), or MELON_WIN_SELF_BUILD=1"
    [[ "$MELON_CLOUD_URL" =~ ^https://[^/]+/?$ ]] || die "official build: MELON_CLOUD_URL must be an https origin (got $MELON_CLOUD_URL)"
    [ -n "${MELON_CLOUD_PUBKEY:-}" ] || die "official build: set MELON_CLOUD_PUBKEY"
    [ "$(printf '%s' "$MELON_CLOUD_PUBKEY" | base64 -d 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
      || [ "$(printf '%s' "$MELON_CLOUD_PUBKEY" | base64 -D 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
      || die "official build: MELON_CLOUD_PUBKEY must be a base64 raw 32-byte Ed25519 key"
    [ -n "${MELON_CLOUD_BUILD_KEY:-}" ] || die "official build: set MELON_CLOUD_BUILD_KEY"
    [ "${#MELON_CLOUD_BUILD_KEY}" -ge 32 ] || die "official build: MELON_CLOUD_BUILD_KEY is too short"
    MELON_CLOUD_URL="${MELON_CLOUD_URL%/}" python3 -I -c 'import json, os; e = os.environ
print(json.dumps({"url": e["MELON_CLOUD_URL"], "publicKey": e["MELON_CLOUD_PUBKEY"], "buildKey": e["MELON_CLOUD_BUILD_KEY"]}))' \
      > "$BIN/cloud.json"
    echo "==> official build: Melon Cloud at ${MELON_CLOUD_URL%/}" >&2
  elif [ -n "${MELON_CLOUD_URL:-}${MELON_CLOUD_PUBKEY:-}${MELON_CLOUD_BUILD_KEY:-}" ]; then
    echo "==> self-build: ignoring MELON_CLOUD_* (set MELON_OFFICIAL=1 for an official build)" >&2
  fi
  [ ! -f "$REPO/apps/browser-chrome/dist/index.html" ] || rsync -a --delete "$REPO/apps/browser-chrome/dist/" "$BIN/webapp/"
fi
echo "$DEST"
