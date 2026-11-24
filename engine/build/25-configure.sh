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
# The LLVM release ungoogled builds with (lld) can't read the .tbd stubs of Xcode 27's SDK: they list arm64e.x1
# targets, so libSystem resolves to nothing and every link (bindgen first) fails with undefined libc symbols.
# When the selected Xcode's SDK has such stubs, build against the newest Command Line Tools SDK without them
# (upstream's CI builds with Xcode 26.x, i.e. a 26.x SDK, too). MELON_MAC_SDK overrides.
_sdk_readable() { ! grep -q 'arm64e\.x1' "$1/usr/lib/libSystem.B.tbd" 2>/dev/null; }
_sdk="${MELON_MAC_SDK:-}"
if [ -z "$_sdk" ] && ! _sdk_readable "$(xcrun --sdk macosx --show-sdk-path)"; then
  for cand in $(ls -d /Library/Developer/CommandLineTools/SDKs/MacOSX[0-9]*.*.sdk 2>/dev/null | sort -V -r); do
    if _sdk_readable "$cand"; then _sdk="$cand"; break; fi
  done
  [ -n "$_sdk" ] || { echo "Xcode's SDK has arm64e.x1 .tbd stubs lld can't read and no older Command Line Tools SDK was found; set MELON_MAC_SDK."; exit 1; }
  echo "==> Building against $_sdk (Xcode's SDK stubs are unreadable by lld)"
fi
# gn wants the SDK inside the build dir: link it next to the ones Chromium links itself (sdk/xcode_links).
if [ -n "$_sdk" ]; then
  mkdir -p "$OUT/sdk/xcode_links"
  ln -sfn "$_sdk" "$OUT/sdk/xcode_links/$(basename "$_sdk")"
  echo "mac_sdk_path = \"//out/Default/sdk/xcode_links/$(basename "$_sdk")\"" >> "$OUT/args.gn"
  # build_bindgen.py (and Crubit) ask xcrun for the SDK; SDKROOT selects the same one (as upstream's build.sh -s).
  export SDKROOT="$_sdk"
fi

# ANGLE compiles its Metal shaders at build time. Since Xcode 26 the Metal toolchain is a separate download and
# `xcrun metal` fails until it matches the selected Xcode. When it does, reuse a Metal toolchain that is already
# on disk (an earlier Xcode's MobileAsset mount) through ANGLE's angle_metal_toolchain_dir, via a stable link in
# the out dir (the mount's name changes; re-run this script to refresh it). MELON_METAL_TOOLCHAIN overrides.
if ! xcrun metal --version >/dev/null 2>&1 || [ -n "${MELON_METAL_TOOLCHAIN:-}" ]; then
  _mtl="${MELON_METAL_TOOLCHAIN:-$(ls -d /private/var/run/com.apple.security.cryptexd/mnt/com.apple.MobileAsset.MetalToolchain-*/Metal.xctoolchain 2>/dev/null | sort -V | tail -1)}"
  # Last resort: the sha256-checked replay of an earlier build's ANGLE shader outputs (build/metal-replay-toolchain.sh).
  [ -z "$_mtl" ] && [ -x "$HM/build/metal-replay/usr/bin/metal" ] && _mtl="$HM/build/metal-replay"
  [ -x "$_mtl/usr/bin/metal" ] && [ -x "$_mtl/usr/bin/metallib" ] || {
    echo "No usable Metal toolchain (needed for ANGLE's shaders). Install it once with:"
    echo "  xcodebuild -downloadComponent MetalToolchain"
    echo "or replay an earlier build's shaders: ./build/metal-replay-toolchain.sh <old src dir>"
    exit 1; }
  ln -sfn "$_mtl" "$OUT/metal-toolchain"
  echo "angle_metal_toolchain_dir = \"$OUT/metal-toolchain/usr/bin\"" >> "$OUT/args.gn"
  echo "==> Using the Metal toolchain at $_mtl ($("$_mtl/usr/bin/metal" --version 2>/dev/null | head -1))"
fi

# Platform-specific toolchain (clang / rust / node) — ungoogled fetches these via `-p`.
mkdir -p "$SRC/third_party/llvm-build/Release+Asserts" "$SRC/third_party/rust-toolchain/bin"
( cd "$HM" && ./retrieve_and_unpack_resource.py -p "$ARCH" )

cd "$SRC"
# esbuild for devtools-frontend (upstream's build.sh does this from Homebrew's esbuild; we install the exact version
# devtools-frontend pins, project-locally via npm — no system install).
_esbuild_version="$(node -p 'require("./third_party/devtools-frontend/src/package.json").devDependencies.esbuild')"
_esbuild_module="$HM/build/esbuild-node/node_modules/esbuild"
if [ ! -f "$_esbuild_module/package.json" ] || [ "$(node -p 'require(process.argv[1]).version' "$_esbuild_module/package.json")" != "$_esbuild_version" ]; then
  npm install --prefix "$HM/build/esbuild-node" --no-save --package-lock=false --no-bin-links --ignore-scripts --omit=optional --no-audit --no-fund "esbuild@$_esbuild_version"
fi
rm -rf third_party/devtools-frontend/src/node_modules/esbuild
ln -s "$_esbuild_module" third_party/devtools-frontend/src/node_modules/esbuild
# ungoogled's fix-esbuild/fix-typescript patches hard-code Homebrew's esbuild + tsc. Install the pinned versions
# project-locally (full npm install: needs the native @esbuild/darwin-arm64 binary) and repoint those paths, so no
# `brew install esbuild typescript` is needed.
_ts_version="$(node -p 'require("./third_party/devtools-frontend/src/package.json").devDependencies.typescript')"
if [ ! -x "$HM/build/esbuild-node/node_modules/@esbuild/darwin-arm64/bin/esbuild" ] || [ ! -f "$HM/build/esbuild-node/node_modules/typescript/bin/tsc6" ]; then
  npm install --prefix "$HM/build/esbuild-node" --no-save --package-lock=false --no-audit --no-fund "esbuild@$_esbuild_version" "typescript@$_ts_version"
  rm -rf third_party/devtools-frontend/src/node_modules/esbuild
  ln -s "$_esbuild_module" third_party/devtools-frontend/src/node_modules/esbuild
fi
_esb_bin="$HM/build/esbuild-node/node_modules/@esbuild/darwin-arm64/bin/esbuild"
_tsc_bin="$HM/build/esbuild-node/node_modules/typescript/bin/tsc6"
for f in third_party/devtools-frontend/src/scripts/devtools_paths.py third_party/devtools-frontend/src/scripts/build/ninja/bundle.gni third_party/devtools-frontend/src/scripts/build/typescript/typescript_vars.gni; do
  sed -i '' -e "s|/opt/homebrew/bin/esbuild|$_esb_bin|g" -e "s|/opt/homebrew/bin/tsc|$_tsc_bin|g" "$f"
done
# Chromium's node_modules ships some @typescript-eslint packages without their .d.ts. Outside Melon that import just
# stays unresolved, but here TypeScript's upward node_modules lookup escapes the tree and finds Melon's own
# repo-root node_modules, which ts_library then rejects as undeclared definitions. Give each such package an
# empty type entry point so resolution stops inside the tree (same result as unresolved: skipLibCheck is on).
for pkg in third_party/node/node_modules/@typescript-eslint/*/; do
  _types="$(node -p 'const p = require(process.argv[1]); const e = p.exports && p.exports["."]; p.types || p.typings || (e && e.types) || ""' "$PWD/${pkg}package.json" 2>/dev/null || true)"
  if [ -n "$_types" ] && [ ! -e "$pkg$_types" ]; then
    mkdir -p "$(dirname "$pkg$_types")"
    echo 'export {};  // Melon: placeholder, the package ships without types in Chromium' > "$pkg$_types"
  fi
done
# Build gn, build bindgen (ungoogled needs it) + Crubit, then generate the build.
./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles
./tools/rust/build_bindgen.py --skip-test
# Since 157 upstream also builds Crubit's cc_bindings_from_rs (flags.macos.gn sets rust_crubit_root to it).
[ -x "$HM/build_crubit.sh" ] && "$HM/build_crubit.sh"
./out/Default/gn gen out/Default --fail-on-unused-args

echo "==> Configured (out/Default/build.ninja). Next: ./build/30-build.sh"
