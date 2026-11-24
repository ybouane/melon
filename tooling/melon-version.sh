#!/usr/bin/env bash
# Print the Melon version: the Chromium version the engine is built from, plus an optional letter suffix for
# re-releases on the same Chromium (156.0.8078.47, then 156.0.8078.47-a, 156.0.8078.47-b, …).
#
#   tooling/melon-version.sh                         # 156.0.8078.47
#   MELON_VERSION_SUFFIX=a tooling/melon-version.sh  # 156.0.8078.47-a
#   tooling/melon-version.sh --bundle-version        # CFBundleVersion form: 156.0.8078.47.1 (suffix a → 1, b → 2, …)
#
# The Chromium version comes from the pinned ungoogled-chromium-macos tag (engine/config.env UC_MACOS_REF, minus its
# packaging revision), checked against the synced source tree's chrome/VERSION when that tree exists.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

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

SUFFIX="${MELON_VERSION_SUFFIX:-}"
SUFFIX="${SUFFIX#-}"
[[ -z "$SUFFIX" || "$SUFFIX" =~ ^[a-z]{1,3}$ ]] || { echo "melon-version: MELON_VERSION_SUFFIX must be 1-3 lowercase letters (got $SUFFIX)" >&2; exit 1; }

if [ "${1:-}" = "--bundle-version" ]; then
  # Letters → a number that orders like the suffix (a=1 … z=26, aa=27 …), so Launch Services sorts builds correctly.
  N=0
  for ((i = 0; i < ${#SUFFIX}; i++)); do N=$((N * 26 + $(printf '%d' "'${SUFFIX:i:1}") - 96)); done
  echo "$CHROMIUM.$N"
else
  echo "$CHROMIUM${SUFFIX:+-$SUFFIX}"
fi
