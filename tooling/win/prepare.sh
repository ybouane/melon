#!/usr/bin/env bash
# Give the Windows checkout the same Chromium changes the macOS engine builds with (engine/build/20-apply.sh):
# ungoogled-chromium's patches and domain substitution, then Melon's cross-platform patches. Run once, after setup.sh.
# macOS-only patches are left out. ungoogled-chromium-windows' patches come last. Binaries are not pruned: ungoogled's list also covers files a cross-build runs.
source "$(dirname "$0")/common.sh"
UC="$REPO/engine/ungoogled-chromium-macos/ungoogled-chromium"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/win/setup.sh"
[ ! -f "$SRC/.melon_prepared" ] || die "$SRC is already prepared"
# Patches apply in place and are not re-runnable: fail on the first one that does not fit.
python3 "$UC/utils/patches.py" apply "$SRC" "$UC/patches"
python3 "$UC/utils/domain_substitution.py" apply -r "$UC/domain_regex.list" -f "$UC/domain_substitution.list" \
  -c "$WIN_ROOT/cache/domsub-$(date +%Y%m%d%H%M%S).tar.gz" "$SRC"
for patch in melon/0003 melon/0006 melon/0007 melon/0008 melon/0009 melon/0012 melon/0013 melon/0014 melon/0015 melon/0016 melon/0028 melon/0029 0004 0005 0007; do
  file=("$REPO/engine/patches/$patch"-*.patch)
  patch -d "$SRC" -p1 -f --dry-run -i "${file[0]}" </dev/null >/dev/null || die "${file[0]} does not apply"
  patch -d "$SRC" -p1 -f -i "${file[0]}" </dev/null
done
# ungoogled-chromium-windows' fixes for building the de-Googled tree for Windows. Those left out only matter when the
# build machine runs Windows (they do not apply to a Mac cross-build's checkout).
UC_WIN="$WIN_ROOT/uc-windows"
VERSION=$(cat "$UC/chromium_version.txt")
# A point release (UC_CHROMIUM_VERSION) uses the Windows patches of the tag it sits on.
UC_WIN_TAG="$(sed -n 's/^UC_MACOS_REF="\(.*\)"$/\1/p' "$REPO/engine/config.env")"
[ -d "$UC_WIN" ] || git clone -q --depth 1 -b "$UC_WIN_TAG" \
  https://github.com/ungoogled-software/ungoogled-chromium-windows.git "$UC_WIN"
while read -r patch; do
  case "$patch" in
    ''|'#'*|*windows-fix-building-gn*|*windows-fix-building-with-rust*|*windows-fix-unsupported-llvm-flags*|*windows-fix-typescript-lib-dom*|*windows-fix-complex-builtins*|*windows-disable-rcpy*|*windows-fix-rc*) continue ;;
  esac
  patch -d "$SRC" -p1 -f -i "$UC_WIN/patches/$patch" </dev/null
done < "$UC_WIN/patches/series"
touch "$SRC/.melon_prepared"
echo "prepared $SRC"
