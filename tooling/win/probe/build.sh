#!/usr/bin/env bash
# Cross-builds bprobe.exe (ARM64) with the Chromium toolchain already on this Mac. Output: $OUT (default /Volumes/ExternalSSD/tmp/probe/bprobe.exe)
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
CR=/Volumes/ExternalSSD/chromium-win/src
SR=$CR/third_party/depot_tools/win_toolchain/vs_files/498a2e3c34
OUT="${OUT:-/Volumes/ExternalSSD/tmp/probe/bprobe.exe}"
mkdir -p "$(dirname "$OUT")"
PATH="$CR/third_party/llvm-build/Release+Asserts/bin:$PATH" clang-cl --target=aarch64-pc-windows-msvc /winsysroot"$SR" /std:c++20 /EHsc /O1 /W3 \
  /DWIN32_LEAN_AND_MEAN /DUNICODE /D_UNICODE /I"$SR/Windows Kits/10/Include/10.0.28000.0/cppwinrt" "$SRC/bprobe.cpp" /Fe:"$OUT" -fuse-ld=lld \
  /link /subsystem:windows windowsapp.lib d3d11.lib dxgi.lib dcomp.lib dwmapi.lib user32.lib gdi32.lib shell32.lib CoreMessaging.lib runtimeobject.lib
