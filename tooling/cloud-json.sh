#!/usr/bin/env bash
# Melon Cloud for an official Windows/Linux build (as tooling/build-app.sh does for the Mac's Info.plist): writes
# cloud.json (origin, message-signing key, this version's build key) beside the program for the Core, from the
# environment only. A self-build carries none, and its cloud features are off.
#   MELON_OFFICIAL=1 MELON_CLOUD_URL=https://… MELON_CLOUD_PUBKEY=… MELON_CLOUD_BUILD_KEY=… tooling/cloud-json.sh <program folder>
set -euo pipefail
BIN="$1"
die() { echo "error: official build: $*" >&2; exit 1; }
rm -f "$BIN/cloud.json"
if [ "${MELON_OFFICIAL:-0}" = "1" ] && [ "${MELON_SELF_BUILD:-${MELON_WIN_SELF_BUILD:-0}}" != "1" ]; then
  [ -n "${MELON_CLOUD_URL:-}" ] || die "set MELON_CLOUD_URL (https://…), or MELON_SELF_BUILD=1"
  [[ "$MELON_CLOUD_URL" =~ ^https://[^/]+/?$ ]] || die "MELON_CLOUD_URL must be an https origin (got $MELON_CLOUD_URL)"
  [ -n "${MELON_CLOUD_PUBKEY:-}" ] || die "set MELON_CLOUD_PUBKEY"
  [ "$(printf '%s' "$MELON_CLOUD_PUBKEY" | base64 -d 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
    || [ "$(printf '%s' "$MELON_CLOUD_PUBKEY" | base64 -D 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
    || die "MELON_CLOUD_PUBKEY must be a base64 raw 32-byte Ed25519 key"
  [ -n "${MELON_CLOUD_BUILD_KEY:-}" ] || die "set MELON_CLOUD_BUILD_KEY"
  [ "${#MELON_CLOUD_BUILD_KEY}" -ge 32 ] || die "MELON_CLOUD_BUILD_KEY is too short"
  VERSION="$(head -1 "$BIN/version.txt" 2>/dev/null | tr -d ' \n')"
  [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-[0-9]+\.[0-9]+\.[0-9]+$ ]] \
    || die "needs a <chromium>-<MAJOR.MINOR.PATCH> version in $BIN/version.txt (got '$VERSION')"
  MELON_CLOUD_URL="${MELON_CLOUD_URL%/}" python3 -I -c 'import json, os; e = os.environ
print(json.dumps({"url": e["MELON_CLOUD_URL"], "publicKey": e["MELON_CLOUD_PUBKEY"], "buildKey": e["MELON_CLOUD_BUILD_KEY"]}))' \
    > "$BIN/cloud.json"
  chmod 600 "$BIN/cloud.json"
  echo "==> official build $VERSION: Melon Cloud at ${MELON_CLOUD_URL%/}" >&2
elif [ -n "${MELON_CLOUD_URL:-}${MELON_CLOUD_PUBKEY:-}${MELON_CLOUD_BUILD_KEY:-}" ]; then
  echo "==> self-build: ignoring MELON_CLOUD_* (set MELON_OFFICIAL=1 for an official build)" >&2
fi
