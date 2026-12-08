#!/usr/bin/env bash
# Sync the independent Linux checkout (target_os linux) at the pinned Chromium version, then run Chromium's hooks
# (Debian sysroots, clang, Rust, ...).   tooling/linux/setup.sh [--hooks]
source "$(dirname "$0")/common.sh"
tool_env
VERSION=$(cat "$REPO/engine/ungoogled-chromium-macos/ungoogled-chromium/chromium_version.txt")
mkdir -p "$LIN_ROOT/cache"
[ -f "$LIN_ROOT/.gclient" ] || cat > "$LIN_ROOT/.gclient" <<'G'
solutions = [
  { "name": "src", "url": "https://chromium.googlesource.com/chromium/src.git", "managed": False,
    "custom_deps": {}, "custom_vars": {} },
]
target_os = ["linux"]
G
cd "$LIN_ROOT"
if [ "${1:-}" != "--hooks" ]; then
  gclient sync --nohooks --no-history --shallow -r "src@refs/tags/$VERSION" -j8
fi
[ -f "$SRC/third_party/depot_tools/python3_bin_reldir.txt" ] || "$SRC/third_party/depot_tools/ensure_bootstrap"
tool_env
gclient runhooks
