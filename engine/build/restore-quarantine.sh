#!/usr/bin/env bash
# ungoogled-chromium's series removes download quarantining (macOS com.apple.quarantine, Windows Mark-of-the-Web), which
# leaves Gatekeeper and SmartScreen blind to what was downloaded. Melon keeps it: this takes that one patch back out of a
# prepared source tree. Safe to run again, on every platform's checkout.
#
#   restore-quarantine.sh <chromium src>
set -euo pipefail
SRC="${1:?usage: restore-quarantine.sh <chromium src>}"
PATCH="$(cd "$(dirname "$0")/.." && pwd)/ungoogled-chromium-macos/ungoogled-chromium/patches/extra/ungoogled-chromium/disable-download-quarantine.patch"
# Already in place: nothing removed it, or this ran before.
grep -q 'components/services/quarantine/quarantine.h' "$SRC/components/download/internal/common/base_file.cc" && exit 0
patch -d "$SRC" -p1 -R -f --dry-run -i "$PATCH" </dev/null >/dev/null ||
  { echo "restore-quarantine: the quarantine patch no longer reverses cleanly in $SRC" >&2; exit 1; }
patch -d "$SRC" -p1 -R -f -i "$PATCH" </dev/null
echo "==> Download quarantine restored in $SRC"
