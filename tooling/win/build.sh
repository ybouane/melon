#!/usr/bin/env bash
# build:win — cross-compile Windows targets (MELON_WIN_ARCH=x64|arm64) on this Mac. Release or development: see
# tooling/release-build.sh.   tooling/win/build.sh [target ...]
source "$(dirname "$0")/common.sh"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/win/setup.sh"
[ -f "$SRC/.melon_prepared" ] || die "the checkout does not have the Chromium patches yet; run tooling/win/prepare.sh"
tool_env
toolchain_env
TARGETS=("$@")
[ ${#TARGETS[@]} -gt 0 ] || TARGETS=(base_unittests)
mkdir -p "$OUT"
# Melon's Windows/Linux shell, and the engine code it shares with macOS, are copied into the checkout.
mkdir -p "$SRC/melon/desktop_shell" "$SRC/melon/embedder"
rsync -a --checksum --delete "$REPO/engine/overlay/melon/desktop_shell/" "$SRC/melon/desktop_shell/"
rsync -a --checksum --exclude BUILD.gn "$REPO/engine/overlay/melon/embedder/" "$SRC/melon/embedder/"
# The program, its documents and its taskbar entry carry the Melon icon: official builds the watermelon (on transparency),
# a self-build the titanium melon, as on macOS (tooling/build-app.sh), so the two are easy to tell apart.
ICON="$REPO/engine/overlay/melon/desktop_shell/resources/melon-titanium.ico"
[ "${MELON_OFFICIAL:-0}" = "1" ] && ICON="$REPO/engine/overlay/melon/desktop_shell/resources/melon.ico"
for ico in chromium.ico chromium_doc.ico; do cp "$ICON" "$SRC/chrome/app/theme/chromium/win/$ico"; done
# Windows names the program from its version resource (Task Manager, the notifications' sender, file properties) and keeps
# its data under %LOCALAPPDATA%\<product>\User Data: both say Melon, as on macOS. Written only when they differ, so an
# unchanged build does not rebuild what includes them.
BRANDING="COMPANY_FULLNAME=The Melon Authors
COMPANY_SHORTNAME=The Melon Authors
PRODUCT_FULLNAME=Melon
PRODUCT_SHORTNAME=Melon
PRODUCT_INSTALLER_FULLNAME=Melon Installer
PRODUCT_INSTALLER_SHORTNAME=Melon Installer
COPYRIGHT=Copyright @LASTCHANGE_YEAR@ The Melon Authors. All rights reserved.
MAC_BUNDLE_ID=org.chromium.Chromium
MAC_CREATOR_CODE=Cr24
MAC_TEAM_ID="
[ "$(cat "$SRC/chrome/app/theme/chromium/BRANDING")" = "$BRANDING" ] || printf '%s\n' "$BRANDING" > "$SRC/chrome/app/theme/chromium/BRANDING"
MODES="$SRC/chrome/install_static/chromium_install_modes.h"
grep -q 'kProductPathName\[\] = L"Chromium"' "$MODES" &&
  sed -i '' -e 's/kProductPathName\[\] = L"Chromium"/kProductPathName[] = L"Melon"/' \
    -e 's/\.base_app_name = L"Chromium"/.base_app_name = L"Melon"/' -e 's/\.base_app_id = L"Chromium"/.base_app_id = L"Melon"/' "$MODES"
. "$REPO/tooling/release-build.sh"
melon_gn_args "$OUT" "$WIN_TOOLS/args.gn" "$ARCH"
if melon_is_release "$OUT"; then T=win64; [ "$ARCH" != arm64 ] || T=win-arm64; melon_pgo_profiles "$SRC" "$T"; fi
# Output folders made before the setting existed.
grep -q '^v8_use_host_cpu_arm_features' "$OUT/args.gn" || echo 'v8_use_host_cpu_arm_features = false' >> "$OUT/args.gn"
grep -q '^root_extra_deps' "$OUT/args.gn" || grep '^root_extra_deps' "$WIN_TOOLS/args.gn" >> "$OUT/args.gn"
# The shell UI, served from the folder beside the program.
if [ -f "$REPO/apps/shell-ui/dist/index.html" ]; then
  mkdir -p "$OUT/shell_ui"
  rsync -a --checksum "$REPO/apps/shell-ui/dist/" "$OUT/shell_ui/"
  cp "$ICON" "$OUT/shell_ui/melon.ico"
fi
"$REPO/tooling/desktop-brand.sh" "$SRC" "$OUT/shell_ui"
"$REPO/engine/build/restore-quarantine.sh" "$SRC"
cd "$SRC"
# Chromium patches the Windows checkout needs, applied once.
for patch in "$WIN_TOOLS"/patches/*.patch "$REPO"/engine/patches/melon/001[789]-*.patch "$REPO"/engine/patches/melon/002[1234569]-*.patch; do
  git apply --reverse --check "$patch" 2>/dev/null || git apply "$patch" || die "cannot apply $patch"
done
gn gen "$OUT_NAME"
# MELON_NINJA_JOBS caps the parallel jobs (default: ninja's own).
autoninja ${MELON_NINJA_JOBS:+-j "$MELON_NINJA_JOBS"} -C "$OUT_NAME" "${TARGETS[@]}"
