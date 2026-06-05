#!/usr/bin/env bash
# Sign + package (PLAN.md §16). Delegates to ungoogled-chromium-macos/sign_and_package_app.sh — the
# notarization pipeline we inherit. It builds an (optionally signed) .dmg in ungoogled-chromium-macos/build.
#
# Unsigned local build: just run it (it skips codesign when MACOS_CERTIFICATE_NAME is unset).
# Signed + notarized release: export the Apple credentials first (see docs/building.md):
#   MACOS_CERTIFICATE_NAME, PROD_MACOS_NOTARIZATION_APPLE_ID,
#   PROD_MACOS_NOTARIZATION_TEAM_ID, PROD_MACOS_NOTARIZATION_PWD
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./config.env
ENGINE="$PWD"
HM="$ENGINE/$UNGOOGLED_MACOS_DIR"
export PATH="$ENGINE/$DEPOT_TOOLS_DIR:$PATH"

[ -d "$HM/build/src/out/Default" ] || { echo "Nothing built — run ./build/30-build.sh first."; exit 1; }

cd "$HM"
./sign_and_package_app.sh

echo "==> Done. Look for the .app/.dmg under $HM/build (and out/Default/ungoogled-chromium.app)."
echo "    The native shell auto-detects a built engine framework and switches the content"
echo "    surface from the WKWebView dev host to the real engine (macos/.../WebContent.swift)."
