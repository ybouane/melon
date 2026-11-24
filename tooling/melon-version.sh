#!/usr/bin/env bash
# Print a Melon version. Each product has its own MAJOR.MINOR.PATCH in tooling/versions.json (see tooling/versions.mjs,
# which bumps them); the Mac app's full version puts the Chromium version its engine is built from in front.
#
#   tooling/melon-version.sh                    # the Mac app: 158.0.8127.36-0.9.0
#   tooling/melon-version.sh --melon            # its Melon part: 0.9.0
#   tooling/melon-version.sh --server           # Melon Server (melon-service): 0.9.0
#   tooling/melon-version.sh --ios              # Melon Mobile: 0.9.0
#   tooling/melon-version.sh --chromium         # 158.0.8127.36
#   tooling/melon-version.sh --bundle-version [V]   # the app's CFBundleVersion for V (default: the app's version)
#
# MELON_VERSION overrides the app's version (release builds pass the planned one). The Chromium version comes from the
# pinned ungoogled-chromium-macos tag (engine/config.env UC_MACOS_REF, minus its packaging revision), checked against
# the synced source tree's chrome/VERSION when that tree exists.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSIONS="$ROOT/tooling/versions.json"

chromium() {
  local REF CHROMIUM UC_DIFF SRC_VERSION BUILT
  REF="$(sed -n 's/^UC_MACOS_REF="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$ROOT/engine/config.env" | head -1)"
  CHROMIUM="${REF%%-*}"
  # Running ahead of the macOS release (UC_REF moves the ungoogled-chromium submodule): the Chromium version is the
  # submodule's, which the UC_MACOS_DIFF file is named after.
  UC_DIFF="$(sed -n 's/^UC_MACOS_DIFF="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$ROOT/engine/config.env" | head -1)"
  if [ -n "$UC_DIFF" ]; then
    CHROMIUM="$(basename "$UC_DIFF" .diff)"
  fi
  if ! [[ "$CHROMIUM" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    # UC_MACOS_REF=latest/default: fall back to what the checkout says.
    CHROMIUM="$(tr -d '[:space:]' < "$ROOT/engine/ungoogled-chromium-macos/ungoogled-chromium/chromium_version.txt" 2>/dev/null || true)"
  fi
  [[ "$CHROMIUM" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "melon-version: cannot determine the Chromium version" >&2; exit 1; }
  SRC_VERSION="$ROOT/engine/ungoogled-chromium-macos/build/src/chrome/VERSION"
  if [ -f "$SRC_VERSION" ]; then
    BUILT="$(awk -F= '{v[$1]=$2} END {print v["MAJOR"]"."v["MINOR"]"."v["BUILD"]"."v["PATCH"]}' "$SRC_VERSION")"
    [ "$BUILT" = "$CHROMIUM" ] || echo "melon-version: warning: config.env pins $CHROMIUM but the source tree is $BUILT" >&2
  fi
  echo "$CHROMIUM"
}

product() {
  local v
  if command -v plutil >/dev/null 2>&1; then
    v="$(plutil -extract "products.$1.version" raw -o - "$VERSIONS" 2>/dev/null || true)"
  else
    v="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).products[process.argv[2]].version)' "$VERSIONS" "$1" 2>/dev/null || true)"
  fi
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "melon-version: no $1 version in $VERSIONS" >&2; exit 1; }
  echo "$v"
}

app() { echo "${MELON_VERSION:-$(chromium)-$(product desktop)}"; }

case "${1:-}" in
  "") app ;;
  --melon) v="$(app)"; echo "${v##*-}" ;;
  --server) product server ;;
  --ios) product ios ;;
  --chromium) chromium ;;
  --bundle-version)
    # CFBundleVersion orders builds for Launch Services: the Chromium version, then the Melon part as one number
    # (0.9.0 → 9000, 1.2.3 → 1002003), above every old letter-suffixed build of the same Chromium (-a → 1, -b → 2, …).
    v="${2:-$(app)}"
    if [[ "$v" =~ ^([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)-([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
      echo "${BASH_REMATCH[1]}.$((BASH_REMATCH[2] * 1000000 + BASH_REMATCH[3] * 1000 + BASH_REMATCH[4]))"
    else
      echo "melon-version: $v isn't a <chromium>-<MAJOR.MINOR.PATCH> app version" >&2; exit 1
    fi
    ;;
  *) echo "usage: melon-version.sh [--melon|--server|--ios|--chromium|--bundle-version [V]]" >&2; exit 2 ;;
esac
