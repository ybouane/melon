#!/bin/zsh
# Melon — build, sign, notarize and STAGE a release from the Mac Studio. Run it in Terminal on the Mac (not over SSH,
# where the login keychain holding the Developer ID key is locked):
#   ./tooling/release-mac.sh [--suffix a] [--notes notes.md] [--skip-build]
# It signs with the Developer ID Application certificate in your login keychain and notarizes through a notarytool
# keychain profile. The first run asks for your Apple ID's app-specific password once and stores it in the keychain
# (never in a file). The release is uploaded to R2 through Melon Cloud and staged; installed apps see nothing until
# you press "Issue update" in https://melon.surf/admin ▸ Releases.
set -u
export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
PROFILE="${MELON_NOTARY_PROFILE:-melon-notary}"
CFG=~/.melon-release/config.json
VER=$(MELON_VERSION_SUFFIX="$(echo "$*" | sed -n 's/.*--suffix \([^ ]*\).*/\1/p')" tooling/melon-version.sh)
LOG="$ROOT/dist/release/release-$VER.log"
mkdir -p "$ROOT/dist/release"

[ -f "$CFG" ] || { echo "Missing $CFG (see the header of tooling/release.mjs)."; exit 1; }
if ! xcrun notarytool history --keychain-profile "$PROFILE" >/dev/null 2>&1; then
  print "\nOne-time setup: paste the app-specific password from account.apple.com when asked.\n"
  xcrun notarytool store-credentials "$PROFILE" --apple-id yassine@bouanane.com --team-id XVSWBMK947 || exit 1
fi

{
  echo "=== Melon $VER  $(date)"
  MELON_NOTARY_PROFILE="$PROFILE" node tooling/release.mjs "$@"; rc=$?
  echo "release.mjs exit $rc"
  if [ $rc = 0 ]; then
    dmg="$ROOT/dist/release/$VER/Melon-$VER-darwin-arm64.dmg"
    zip="$ROOT/dist/release/$VER/Melon-$VER-darwin-arm64.zip"
    check="$(mktemp -d)"
    ditto -x -k "$zip" "$check"
    echo "--- verify the update zip's app"
    codesign --verify --deep --strict --verbose=2 "$check/Melon.app"
    spctl -a -t exec -vv "$check/Melon.app"
    xcrun stapler validate "$check/Melon.app"
    rm -rf "$check"
    echo "--- verify the disk image"
    spctl -a -t open --context context:primary-signature -vv "$dmg"
    xcrun stapler validate "$dmg"
    ls -la "$ROOT/dist/release/$VER"
  fi
  echo "=== end $(date)"
} 2>&1 | tee "$LOG"
print "\nDone. Log: $LOG"
