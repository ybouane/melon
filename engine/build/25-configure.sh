#!/usr/bin/env bash
# Write args.gn + bootstrap gn + gn gen (PLAN.md §15). Split out of 20-apply so it's IDEMPOTENT
# and re-runnable: prune/patches/substitutions edit the tree in place (not safe to repeat), but
# this configure step is, so you can resume here after fixing resource limits etc.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh
require_python
raise_limits

[ -d "$SRC" ] || { echo "Source tree not found — run ./build/10-sync.sh + ./build/20-apply.sh first."; exit 1; }
mkdir -p "$OUT"

# Build flags = ungoogled-chromium base + macOS + cc_wrapper + target_cpu + PGO (matches build.sh).
cat "$MAIN_REPO/flags.gn" "$HM/flags.macos.gn" > "$OUT/args.gn"
if command -v sccache >/dev/null 2>&1; then
  echo 'cc_wrapper="sccache"' >> "$OUT/args.gn"
elif command -v ccache >/dev/null 2>&1; then
  echo 'cc_wrapper="env CCACHE_COMPILERCHECK=content CCACHE_SLOPPINESS=time_macros ccache"' >> "$OUT/args.gn"
fi
if [ "$ARCH" = "arm64" ]; then echo 'target_cpu = "arm64"' >> "$OUT/args.gn"; else echo 'target_cpu = "x64"' >> "$OUT/args.gn"; fi
echo 'chrome_pgo_phase=2' >> "$OUT/args.gn"

cd "$SRC"
# Build the bundled gn, then generate ninja files. (Re-runnable.)
./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles
./out/Default/gn gen out/Default --fail-on-unused-args

echo "==> Configured (out/Default/build.ninja). Next: ./build/30-build.sh"
