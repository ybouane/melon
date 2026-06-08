#!/usr/bin/env bash
# Sign + package (PLAN.md §16). Delegates to ungoogled-chromium-macos/sign_and_package_app.sh — the
# packaging pipeline we inherit. It produces an (optionally signed) app/.dmg.
#
# Unsigned local build: just run it (it skips codesign when MACOS_CERTIFICATE_NAME is unset).
# Signed + notarized release: export the Apple credentials first (see ungoogled-chromium-macos/docs/building.md):
#   MACOS_CERTIFICATE_NAME, PROD_MACOS_NOTARIZATION_APPLE_ID,
#   PROD_MACOS_NOTARIZATION_TEAM_ID, PROD_MACOS_NOTARIZATION_PWD
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

# The packaging script uses paths relative to the Chromium tree and needs the built app present.
if ! ls "$OUT/"*.app >/dev/null 2>&1; then
  echo "No built .app in $OUT — run ./build/30-build.sh (ninja) to completion first."
  exit 1
fi

# Run from build/src (cwd that sign_and_package_app.sh expects), invoking the script by abs path.
cd "$SRC"
"$HM/sign_and_package_app.sh"

echo "==> Packaged. App/.dmg under $HM/build and $OUT."
echo "    Run ./branding/apply-branding.sh to produce Melon.app (renamed + ad-hoc signed)."
