#!/usr/bin/env bash
# One-command Chromium bump driver (see .claude/skills/updating-chromium/SKILL.md).
#
#   1. resolve the newest ungoogled-chromium-macos tag (same logic as update-engine.sh) and pin it
#   2. bootstrap (checkout tag + submodule) and re-sync Chromium (CLEAN=1; tens of GB)
#   3. apply ONLY the ungoogled stage (prune + ungoogled patches + domain substitution)
#   4. DRY-RUN every Melon patch against that exact tree (check-patches.sh) and list rejects / .rej hunks.
#      Stops here (exit 1) if any reject, so you fix patches before anything else is touched.
#   5. apply the Melon layer (overlay + patches), run api-churn-report.sh (missing overlay headers)
#   6. configure (gn gen), then the fast overlay compile-check (35-build-framework.sh --check)
#
# Usage: ./build/bump-chromium.sh [TAG] [--plan] [--skip-sync] [--no-check]
#   TAG          explicit ungoogled-chromium-macos tag (default: newest)
#   --plan       only resolve + print the tag and the steps; change nothing
#   --skip-sync  tree is already synced (and ungoogled stage already applied if you pass --skip-ungoogled)
#   --skip-ungoogled  tree already has the ungoogled stage applied; start at the Melon dry-run
#   --no-check   stop after configure (don't run the compile-check)
# The heavy steps (sync, configure, --check) are long; the full relink (35-build-framework.sh) is NEVER run here.
set -euo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

TAG=""; PLAN=0; SKIP_SYNC=0; SKIP_UG=0; DO_CHECK=1
for a in "$@"; do
  case "$a" in
    --plan) PLAN=1 ;;
    --skip-sync) SKIP_SYNC=1 ;;
    --skip-ungoogled) SKIP_UG=1; SKIP_SYNC=1 ;;
    --no-check) DO_CHECK=0 ;;
    -*) echo "unknown flag $a" >&2; exit 2 ;;
    *) TAG="$a" ;;
  esac
done

[ -d "$HM/.git" ] || { echo "Run ./build/00-bootstrap.sh first."; exit 1; }
( cd "$HM" && git fetch --all --tags >/dev/null )
# Newest *release* tag (<chromium>-<rev>, e.g. 156.0.8078.47-1.1), by version — bare Chromium-version tags are skipped.
TAG="${TAG:-$(cd "$HM" && git tag -l --sort=-v:refname | grep -E -- '^[0-9.]+-[0-9.]+$' | head -1)}"
[ -n "$TAG" ] || { echo "No tags found on $UC_MACOS_DIR; pass one explicitly."; exit 1; }
echo "==> Target ungoogled-chromium-macos tag: $TAG (currently pinned: $UC_MACOS_REF)"
if [ "$PLAN" = 1 ]; then
  echo "plan: pin -> bootstrap -> sync -> 20-apply (ungoogled stage) -> check-patches -> 20-apply (melon stage) -> api-churn-report -> configure -> --check"
  exit 0
fi

step() { echo; echo "==> [$1]"; }

step "pin"
perl -pi -e "s/^UC_MACOS_REF=.*/UC_MACOS_REF=\"$TAG\"/" config.env
export UC_MACOS_REF="$TAG"
# A ref ahead of the macOS release (UC_REF + UC_MACOS_DIFF) belongs to the previous macOS ref: an official macOS
# release replaces it. To run ahead again, set both by hand (see the updating-chromium skill, "ahead of macOS").
if [ "${KEEP_UC_REF:-0}" != 1 ]; then
  perl -pi -e 's/^UC_REF=.*/UC_REF=""/; s/^UC_MACOS_DIFF=.*/UC_MACOS_DIFF=""/' config.env
  export UC_REF="" UC_MACOS_DIFF=""
fi

if [ "$SKIP_SYNC" = 0 ]; then
  step "bootstrap + sync"
  ./build/00-bootstrap.sh
  CLEAN=1 ./build/10-sync.sh
fi
if [ "$SKIP_UG" = 0 ]; then
  step "apply ungoogled stage"
  MELON_STAGE=ungoogled ./build/20-apply.sh
fi

step "dry-run Melon patches"
if ! ./build/check-patches.sh; then
  cat <<MSG

Some Melon patches reject against $TAG (hunks above). Refresh them (see patches/melon/README.md and the
updating-chromium skill, step 4), then resume with:  ./build/bump-chromium.sh $TAG --skip-ungoogled
MSG
  exit 1
fi

step "apply Melon layer"
MELON_STAGE=melon ./build/20-apply.sh

step "overlay header existence"
./build/api-churn-report.sh || { echo "Fix the missing headers in engine/overlay/melon/embedder, then rerun api-churn-report.sh."; exit 1; }

step "configure"
./build/25-configure.sh

if [ "$DO_CHECK" = 1 ]; then
  step "overlay compile-check"
  ./build/35-build-framework.sh --check
fi
echo; echo "Bump to $TAG ready. Next: ./build/35-build-framework.sh (full relink), ./tooling/build-app.sh, then the smoke checklist."
