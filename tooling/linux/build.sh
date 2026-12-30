#!/usr/bin/env bash
# build:linux — cross-compile Linux arm64 or x64 targets (MELON_LINUX_ARCH=x64) on this Mac.   tooling/linux/build.sh [target ...]   (default: chrome)
source "$(dirname "$0")/common.sh"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/linux/setup.sh"
[ -f "$SRC/.melon_prepared" ] || die "the checkout does not have the Chromium patches yet; run tooling/linux/prepare.sh"
tool_env
TARGETS=("$@")
[ ${#TARGETS[@]} -gt 0 ] || TARGETS=(chrome)
mkdir -p "$OUT"
mkdir -p "$SRC/melon/desktop_shell" "$SRC/melon/embedder"
rsync -a --checksum --delete "$REPO/engine/overlay/melon/desktop_shell/" "$SRC/melon/desktop_shell/"
rsync -a --checksum --exclude BUILD.gn "$REPO/engine/overlay/melon/embedder/" "$SRC/melon/embedder/"
# The program is called Melon and keeps its data in ~/.config/melon (same branding file as the Windows build).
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
. "$REPO/tooling/release-build.sh"
melon_gn_args "$OUT" "$LIN_TOOLS/args.gn" "$ARCH"
if melon_is_release "$OUT"; then melon_pgo_profiles "$SRC" linux; fi
# Output folders made before the setting existed.
grep -q '^v8_use_host_cpu_arm_features' "$OUT/args.gn" || echo 'v8_use_host_cpu_arm_features = false' >> "$OUT/args.gn"
# The profile folder: Linux takes its name from the source, not from the branding file.
PATHS="$SRC/chrome/common/chrome_paths_linux.cc"
if grep -q 'data_dir_basename = "chromium";' "$PATHS"; then sed -i '' -e 's/data_dir_basename = "chromium";/data_dir_basename = "melon";/' "$PATHS"; fi
grep -q 'data_dir_basename = "melon";' "$PATHS" || die "the profile folder name moved in $PATHS"
# Chromium's Debian bullseye sysroot for the target (setup.sh's hooks fetch arm64's; x64 is amd64's).
SYSROOT_ARCH=arm64; [ "$ARCH" = x64 ] && SYSROOT_ARCH=amd64
[ -d "$SRC/build/linux/debian_bullseye_$SYSROOT_ARCH-sysroot/usr" ] || (cd "$SRC" && python3 build/linux/sysroot_scripts/install-sysroot.py --arch="$SYSROOT_ARCH")
# The shell UI, served from the folder beside the program.
if [ -f "$REPO/apps/shell-ui/dist/index.html" ]; then
  mkdir -p "$OUT/shell_ui"
  rsync -a --checksum "$REPO/apps/shell-ui/dist/" "$OUT/shell_ui/"
fi
"$REPO/tooling/desktop-brand.sh" "$SRC" "$OUT/shell_ui"
"$REPO/engine/build/restore-quarantine.sh" "$SRC"
cd "$SRC"
for patch in "$LIN_TOOLS"/patches/*.patch "$REPO"/engine/patches/melon/001[789]-*.patch "$REPO"/engine/patches/melon/002[1234569]-*.patch; do
  git apply --reverse --check "$patch" 2>/dev/null || git apply "$patch" || die "cannot apply $patch"
done
gn gen "$OUT_NAME"
# MELON_NINJA_JOBS caps the parallel jobs (default: ninja's own).
autoninja ${MELON_NINJA_JOBS:+-j "$MELON_NINJA_JOBS"} -C "$OUT_NAME" "${TARGETS[@]}"
