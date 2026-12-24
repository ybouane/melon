#!/bin/bash
# Builds the Swift library and copies it, with the runtime libraries it needs, into app/src/main/jniLibs.
#   ./build-native.sh [aarch64|x86_64]
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ARCH="${1:-aarch64}"
ABI=$([ "$ARCH" = aarch64 ] && echo arm64-v8a || echo x86_64)
SWIFT_VERSION=6.4.4
SDK_NAME="swift-$SWIFT_VERSION-RELEASE_android"
NDK="${ANDROID_NDK_HOME:-$HOME/Library/Android/sdk/ndk/30.0.16248370}"
SCRATCH="${SCRATCH:-$DIR/native/.build}"
export SWIFTLY_HOME_DIR="$HOME/.swiftly" SWIFTLY_BIN_DIR="$HOME/.swiftly/bin" MELON_ANDROID=1
CONFIG="${CONFIG:-release}"

"$SWIFTLY_BIN_DIR/swiftly" run swift build --package-path "$DIR/native" --swift-sdk "$SDK_NAME" \
  --triple "$ARCH-unknown-linux-android28" -c "$CONFIG" --scratch-path "$SCRATCH" ${SWIFT_FLAGS:-} "+$SWIFT_VERSION"

LIB="$(find "$SCRATCH/out/Products" -maxdepth 2 -name libMelonAndroid.so -ipath "*$CONFIG-android*$ARCH*" | head -1)"
[ -n "$LIB" ] || { echo "libMelonAndroid.so not found" >&2; exit 1; }
RUNTIME="$HOME/Library/org.swift.swiftpm/swift-sdks/$SDK_NAME.artifactbundle/swift-android/swift-resources/usr/lib/swift-$ARCH/android"
CXX="$(echo "$NDK"/toolchains/llvm/prebuilt/*/sysroot/usr/lib/$ARCH-linux-android)"
TOOLS="$(echo "$NDK"/toolchains/llvm/prebuilt/*/bin)"
OUT="$DIR/app/src/main/jniLibs/$ABI"
rm -rf "$OUT"; mkdir -p "$OUT"

# The closure of NEEDED libraries (system ones are not in either folder, so they are left out).
queue=("$LIB")
while [ ${#queue[@]} -gt 0 ]; do
  lib="${queue[0]}"; queue=("${queue[@]:1}")
  name="$(basename "$lib")"
  [ -e "$OUT/$name" ] && continue
  cp "$lib" "$OUT/$name"
  for dep in $("$TOOLS/llvm-readelf" -d "$lib" | sed -n 's/.*(NEEDED).*\[\(.*\)\].*/\1/p'); do
    for dir in "$RUNTIME" "$CXX"; do
      if [ -e "$dir/$dep" ] && [ ! -e "$OUT/$dep" ]; then
        case "$dep" in libc.so|libm.so|libdl.so|liblog.so|libandroid.so) ;; *) queue+=("$dir/$dep") ;; esac
        break
      fi
    done
  done
done
# Not stripped here: Gradle strips what goes into the app and keeps the symbols for the store's crash reports.
du -sh "$OUT"; ls -lS "$OUT" | awk 'NR>1 {printf "  %6.1f MB  %s\n", $5/1048576, $NF}' | head -8
