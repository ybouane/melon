#!/usr/bin/env bash
# Prepare the tree: prune + ungoogled patches + domain substitution.
# Mirrors ungoogled-chromium-macos/build.sh (the toolchain `-p` fetch + gn happen in 25-configure,
# matching upstream order). Then optionally applies the Melon layer (MELON_INTEGRATE=1).
#
# Order matters: ungoogled's patch series + domain-substitution run FIRST (they disable the Web
# Store and rewrite google.com → *.qjz9zk); Melon's patches re-enable extensions on top.
#
# NOT cleanly re-runnable after substitutions (they edit in place). If it fails partway, redo
# from a clean tree: CLEAN=1 ./build/10-sync.sh && ./build/20-apply.sh
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh
require_python

[ -d "$SRC" ] || { echo "Source tree not found — run ./build/10-sync.sh first."; exit 1; }
mkdir -p "$OUT"

# ungoogled-chromium's own pipeline (utils live in the submodule we drive).
# MELON_STAGE=ungoogled stops after this stage (used by bump-chromium.sh to dry-run Melon's patches against the
# exact tree they will be applied to); MELON_STAGE=melon runs only the Melon layer (implies MELON_INTEGRATE=1).
if [ "${MELON_STAGE:-all}" != "melon" ]; then
python3 "$MAIN_REPO/utils/prune_binaries.py" "$SRC" "$MAIN_REPO/pruning.list"
python3 "$MAIN_REPO/utils/patches.py" apply "$SRC" "$MAIN_REPO/patches" "$HM/patches"
./build/restore-quarantine.sh "$SRC"
python3 "$MAIN_REPO/utils/domain_substitution.py" apply -r "$MAIN_REPO/domain_regex.list" -f "$MAIN_REPO/domain_substitution.list" "$SRC"
fi
[ "${MELON_STAGE:-all}" = "melon" ] && MELON_INTEGRATE=1
if [ "${MELON_STAGE:-all}" = "ungoogled" ]; then
  echo "==> ungoogled stage done (Melon layer not applied). Next: ./build/check-patches.sh, then MELON_STAGE=melon ./build/20-apply.sh"
  exit 0
fi

# ── Melon layer (chrome://melon + keyless Web-Store extensions) ──────────────────────────────
if [ "${MELON_INTEGRATE:-0}" = "1" ]; then
  echo "==> Injecting Melon overlay + patches (on top of ungoogled)"
  command -v rsync >/dev/null && rsync -a --exclude README.md overlay/ "$SRC/"
  # Web tools (served by chrome://melon). pnpm when installed, else the app's own npm script (same build).
  if command -v pnpm >/dev/null; then ( cd "$ENGINE/.." && pnpm --filter @melon/browser-chrome build )
  else ( cd "$ENGINE/../apps/browser-chrome" && npm run build ); fi
  ./build/gen-melon-resources.sh
  # Apply Melon patches ALL-OR-NOTHING and NON-INTERACTIVELY: dry-run first; only apply if it
  # would apply fully; never prompt (`-f` + stdin from /dev/null). Patches that don't fit this
  # Chromium are skipped with a clear note (refresh them per patches/melon/README.md) — the build
  # still proceeds (use vanilla, MELON_INTEGRATE=0, for a guaranteed-clean tree).
  for p in patches/melon/*.patch patches/*.patch; do
    [ -e "$p" ] || continue
    if patch -d "$SRC" -p1 -f --dry-run -i "$ENGINE/$p" </dev/null >/dev/null 2>&1; then
      patch -d "$SRC" -p1 -f -i "$ENGINE/$p" </dev/null
      echo "   ✓ applied $p"
    else
      echo "   ! skipped $p — needs a context refresh against this Chromium (see patches/melon/README.md)"
    fi
  done
fi

touch "$SRC/.melon_applied"
echo "==> Tree prepared (pruned, ungoogled-patched, domain-substituted). Next: ./build/25-configure.sh"
