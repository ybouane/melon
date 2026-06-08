#!/usr/bin/env bash
# Toolchain + args.gn + gn gen (PLAN.md §15). Mirrors the back half of ungoogled-chromium-macos/
# build.sh: write args.gn, fetch platform resources (clang/rust/node) via `-p`, bootstrap gn,
# build bindgen, then `gn gen`. Idempotent / re-runnable.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh
require_python
raise_limits

[ -d "$SRC" ] || { echo "Source tree not found — run ./build/10-sync.sh + ./build/20-apply.sh first."; exit 1; }
mkdir -p "$OUT"

# Build flags = ungoogled base + macOS platform flags + target_cpu (PGO etc. come from flags.gn).
cat "$MAIN_REPO/flags.gn" > "$OUT/args.gn"
for f in "$HM/flags.macos.gn" "$HM/flags.gn"; do [ -f "$f" ] && cat "$f" >> "$OUT/args.gn"; done
if command -v sccache >/dev/null 2>&1; then
  echo 'cc_wrapper="sccache"' >> "$OUT/args.gn"
elif command -v ccache >/dev/null 2>&1; then
  echo 'cc_wrapper="env CCACHE_COMPILERCHECK=content CCACHE_SLOPPINESS=time_macros ccache"' >> "$OUT/args.gn"
fi
if [ "$ARCH" = "arm64" ]; then echo 'target_cpu = "arm64"' >> "$OUT/args.gn"; else echo 'target_cpu = "x64"' >> "$OUT/args.gn"; fi

# Platform-specific toolchain (clang / rust / node) — ungoogled fetches these via `-p`.
mkdir -p "$SRC/third_party/llvm-build/Release+Asserts" "$SRC/third_party/rust-toolchain/bin"
( cd "$HM" && ./retrieve_and_unpack_resource.sh -p "$ARCH" )

cd "$SRC"
# Build gn, build bindgen (ungoogled needs it), then generate the build.
./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles
./tools/rust/build_bindgen.py --skip-test
./out/Default/gn gen out/Default --fail-on-unused-args

echo "==> Configured (out/Default/build.ninja). Next: ./build/30-build.sh"
