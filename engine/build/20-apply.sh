#!/usr/bin/env bash
# Prepare the tree: prune + toolchain + ungoogled-chromium patches + substitutions + resources + version +
# args.gn + gn gen (PLAN.md §15). Mirrors the middle of ungoogled-chromium-macos/build.sh. Optionally injects
# Melon's overlay/patches (MELON_INTEGRATE=1) AFTER ungoogled-chromium's patches — keep it off for
# the first build so the base engine is verified vanilla first (§20).
#
# NOT cleanly re-runnable after substitutions (they edit in place). If it fails partway, redo
# from a clean tree: CLEAN=1 ./build/10-sync.sh && ./build/20-apply.sh
# (gn config is the separate, idempotent ./build/25-configure.sh so you can resume there.)
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh
require_python

[ -d "$SRC" ] || { echo "Source tree not found — run ./build/10-sync.sh first."; exit 1; }
mkdir -p "$OUT"

python3 "$MAIN_REPO/utils/prune_binaries.py" "$SRC" "$MAIN_REPO/pruning.list"
( cd "$HM" && ./retrieve_and_unpack_resource.sh -t )
python3 "$MAIN_REPO/utils/patches.py" apply "$SRC" "$MAIN_REPO/patches" "$HM/patches"
python3 "$MAIN_REPO/utils/domain_substitution.py" apply -r "$MAIN_REPO/domain_regex.list" -f "$MAIN_REPO/domain_substitution.list" "$SRC"
python3 "$MAIN_REPO/utils/name_substitution.py" --sub -t "$SRC"
python3 "$MAIN_REPO/utils/i18n_apply.py" -t "$SRC"
python3 "$MAIN_REPO/utils/ungoogled-chromium_version.py" --tree "$MAIN_REPO" --platform-tree "$HM" --chromium-tree "$SRC"
python3 "$MAIN_REPO/utils/generate_resources.py" "$MAIN_REPO/resources/generate_resources.txt" "$MAIN_REPO/resources"
python3 "$MAIN_REPO/utils/replace_resources.py" "$HM/resources/platform_resources.txt" "$HM/resources" "$SRC"
python3 "$MAIN_REPO/utils/replace_resources.py" "$MAIN_REPO/resources/ungoogled-chromium_resources.txt" "$MAIN_REPO/resources" "$SRC"

# Optional Melon integration (chrome://melon WebUI host serving the web app). EXPERIMENTAL.
if [ "${MELON_INTEGRATE:-0}" = "1" ]; then
  echo "==> Injecting Melon overlay + patches"
  command -v rsync >/dev/null && rsync -a --exclude README.md overlay/ "$SRC/"
  # Build the web app and pack it into the grit bundle chrome://melon serves.
  ( cd "$ENGINE/.." && pnpm --filter @melon/browser-chrome build )
  ./build/gen-melon-resources.sh
  for p in patches/*.patch; do
    [ -e "$p" ] || continue
    patch -d "$SRC" -p1 < "$p" || echo "   ! $p did not apply cleanly (refresh context for the pinned Chromium)"
  done
fi

echo "==> Tree prepared (pruned, patched, substituted, resourced). Next: ./build/25-configure.sh"
