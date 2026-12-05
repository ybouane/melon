#!/usr/bin/env bash
# Sync the independent Windows checkout, then (once the toolchain zip exists) run Chromium's hooks.
#   tooling/win/setup.sh            sync, and hooks if the toolchain is there
#   tooling/win/setup.sh --hooks    hooks only
source "$(dirname "$0")/common.sh"
tool_env
VERSION=$(cat "$REPO/engine/ungoogled-chromium-macos/ungoogled-chromium/chromium_version.txt")
mkdir -p "$WIN_ROOT/toolchain" "$WIN_ROOT/cache"
# Its own .gclient: the macOS tree under engine/ is never touched.
[ -f "$WIN_ROOT/.gclient" ] || cat > "$WIN_ROOT/.gclient" <<'G'
solutions = [
  { "name": "src", "url": "https://chromium.googlesource.com/chromium/src.git", "managed": False,
    "custom_deps": {}, "custom_vars": {} },
]
target_os = ["win"]
G
cd "$WIN_ROOT"
if [ "${1:-}" != "--hooks" ]; then
  # No hooks here: the win_toolchain hook needs the packaged toolchain.
  DEPOT_TOOLS_WIN_TOOLCHAIN=0 gclient sync --nohooks --no-history --shallow -r "src@refs/tags/$VERSION" -j8
fi
[ -f "$SRC/third_party/depot_tools/python3_bin_reldir.txt" ] || "$SRC/third_party/depot_tools/ensure_bootstrap"
tool_env
if ls "$WIN_ROOT/toolchain"/*.zip >/dev/null 2>&1; then
  toolchain_env
  gclient runhooks
else
  echo "Synced. Hooks wait for the toolchain zip in $WIN_ROOT/toolchain (see tooling/win/README.md)."
fi
