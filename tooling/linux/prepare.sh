#!/usr/bin/env bash
# Give the Linux checkout the same Chromium changes the macOS engine builds with: ungoogled-chromium's patches and domain
# substitution, then Melon's cross-platform patches. Run once, after setup.sh.
source "$(dirname "$0")/common.sh"
UC="$REPO/engine/ungoogled-chromium-macos/ungoogled-chromium"
[ -d "$SRC/chrome" ] || die "no checkout at $SRC; run tooling/linux/setup.sh"
[ ! -f "$SRC/.melon_prepared" ] || die "$SRC is already prepared"
python3 "$UC/utils/patches.py" apply "$SRC" "$UC/patches"
python3 "$UC/utils/domain_substitution.py" apply -r "$UC/domain_regex.list" -f "$UC/domain_substitution.list" \
  -c "$LIN_ROOT/cache/domsub-$(date +%Y%m%d%H%M%S).tar.gz" "$SRC"
for patch in melon/0003 melon/0006 melon/0007 melon/0008 melon/0009 melon/0012 melon/0013 melon/0014 melon/0015 melon/0016 melon/0028 melon/0029 0004 0005 0007; do
  file=("$REPO/engine/patches/$patch"-*.patch)
  patch -d "$SRC" -p1 -f --dry-run -i "${file[0]}" </dev/null >/dev/null || die "${file[0]} does not apply"
  patch -d "$SRC" -p1 -f -i "${file[0]}" </dev/null
done
touch "$SRC/.melon_prepared"
echo "prepared $SRC"
