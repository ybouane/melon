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
# Chromium's bundled lld can't read the .tbd stubs of an SDK newer than the one it targets (Xcode 27's SDK lists
# arm64e.x1 targets). When the selected Xcode's SDK is a newer major than mac_sdk_official_version, build against the
# Command Line Tools' SDK of the expected major instead. MELON_MAC_SDK overrides.
_want_sdk="$(sed -n 's/^ *mac_sdk_official_version = "\([0-9]*\)\..*/\1/p' "$SRC/build/config/mac/mac_sdk.gni")"
_have_sdk="$(xcrun --sdk macosx --show-sdk-version | cut -d. -f1)"
_sdk="${MELON_MAC_SDK:-}"
if [ -z "$_sdk" ] && [ -n "$_want_sdk" ] && [ "$_have_sdk" -gt "$_want_sdk" ]; then
  _sdk="$(ls -d /Library/Developer/CommandLineTools/SDKs/MacOSX"$_want_sdk".*.sdk 2>/dev/null | sort -V | tail -1)"
  [ -n "$_sdk" ] || { echo "Xcode's SDK ($_have_sdk) is newer than Chromium expects ($_want_sdk) and no MacOSX$_want_sdk SDK was found; set MELON_MAC_SDK."; exit 1; }
fi
# gn wants the SDK inside the build dir: link it next to the ones Chromium links itself (sdk/xcode_links).
if [ -n "$_sdk" ]; then
  mkdir -p "$OUT/sdk/xcode_links"
  ln -sfn "$_sdk" "$OUT/sdk/xcode_links/$(basename "$_sdk")"
  echo "mac_sdk_path = \"//out/Default/sdk/xcode_links/$(basename "$_sdk")\"" >> "$OUT/args.gn"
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
# Build gn, build bindgen (ungoogled needs it), then generate the build.
./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles
./tools/rust/build_bindgen.py --skip-test
./out/Default/gn gen out/Default --fail-on-unused-args

echo "==> Configured (out/Default/build.ninja). Next: ./build/30-build.sh"
