#!/usr/bin/env bash
# Prepare the tree: prune + toolchain + ungoogled-chromium patches + substitutions + resources + version +
# args.gn + gn gen (PLAN.md §15). Mirrors the middle of ungoogled-chromium-macos/build.sh with explicit
# paths. Optionally injects Commander's overlay/patches (COMMANDER_INTEGRATE=1) AFTER ungoogled-chromium's
# patches — keep it off for the first build so the base engine is verified vanilla first (§20).
#
# NOT cleanly re-runnable after substitutions (they edit in place). If it fails partway, remove
# ungoogled-chromium-macos/build/src and redo from ./build/10-sync.sh (upstream's guidance).
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./config.env
ENGINE="$PWD"
HM="$ENGINE/$UNGOOGLED_MACOS_DIR"
SRC="$HM/build/src"
OUT="$SRC/out/Default"
MAIN_REPO="$HM/ungoogled-chromium-chromium"
export PATH="$ENGINE/$DEPOT_TOOLS_DIR:$PATH"
ARCH="${1:-$TARGET_CPU}"

[ -d "$SRC" ] || { echo "Source tree not found — run ./build/10-sync.sh first."; exit 1; }
mkdir -p "$OUT"

# Prune bundled binaries, fetch toolchain (clang/rust/node), apply ungoogled-chromium patches + subs.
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

# Optional: Commander integration (chrome://commander WebUI host, embedding seam). EXPERIMENTAL —
# apply on top of ungoogled-chromium's patches once the vanilla base build is verified.
if [ "${COMMANDER_INTEGRATE:-0}" = "1" ]; then
  echo "==> Injecting Commander overlay + patches"
  if command -v rsync >/dev/null; then rsync -a --exclude README.md overlay/ "$SRC/"; fi
  for p in patches/*.patch; do
    [ -e "$p" ] || continue
    patch -d "$SRC" -p1 < "$p" || echo "   ! $p did not apply cleanly (refresh context for the pinned Chromium)"
  done
fi

# Build flags = ungoogled-chromium base + macOS + cc_wrapper + target_cpu + PGO (matches build.sh).
cat "$MAIN_REPO/flags.gn" "$HM/flags.macos.gn" > "$OUT/args.gn"
if command -v sccache >/dev/null 2>&1; then
  echo 'cc_wrapper="sccache"' >> "$OUT/args.gn"
elif command -v ccache >/dev/null 2>&1; then
  echo 'cc_wrapper="env CCACHE_COMPILERCHECK=content CCACHE_SLOPPINESS=time_macros ccache"' >> "$OUT/args.gn"
fi
if [ "$ARCH" = "arm64" ]; then echo 'target_cpu = "arm64"' >> "$OUT/args.gn"; else echo 'target_cpu = "x64"' >> "$OUT/args.gn"; fi
echo 'chrome_pgo_phase=2' >> "$OUT/args.gn"

# Bootstrap gn and generate the build.
cd "$SRC"
./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles
./out/Default/gn gen out/Default --fail-on-unused-args

echo "==> Prepared. Next: ./build/30-build.sh"
