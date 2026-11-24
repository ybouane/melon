#!/bin/zsh
# Build Melon Mobile with its version kept up to date:
#   - MARKETING_VERSION (CFBundleShortVersionString) is the iOS Melon version in tooling/versions.json. When the app's
#     inputs changed since it was last built, it moves to the next PATCH first (tooling/versions.mjs bump ios, which
#     also rewrites ios/Version.xcconfig). Commit tooling/versions.json + ios/Version.xcconfig with the change.
#   - CFBundleVersion is a timestamp build number (202611241130).
#
#   tooling/ios-build.sh [--no-bump] [xcodebuild arguments…]
#   tooling/ios-build.sh -destination 'id=<device>' -derivedDataPath /tmp/mm build
#   tooling/ios-build.sh archive -archivePath /tmp/MelonMobile.xcarchive -allowProvisioningUpdates
#
# Prints `MELON_IOS_VERSION=<version> MELON_IOS_BUILD=<build>` before building. Signed-in Melon Cloud builds also need the
# build key of `ios-<version>` in ios/CloudSecrets.xcconfig.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUMP=1
if [ "${1:-}" = "--no-bump" ]; then BUMP=0; shift; fi
if [ $BUMP = 1 ]; then
  VERSION="$(node "$ROOT/tooling/versions.mjs" bump ios)"
else
  VERSION="$(node "$ROOT/tooling/versions.mjs" xcconfig)"
fi
BUILD="${MELON_IOS_BUILD:-$(date +%Y%m%d%H%M)}"
echo "MELON_IOS_VERSION=$VERSION MELON_IOS_BUILD=$BUILD"
exec xcodebuild -project "$ROOT/ios/MelonMobile.xcodeproj" -scheme MelonMobile CURRENT_PROJECT_VERSION="$BUILD" "$@"
