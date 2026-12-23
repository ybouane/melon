#!/bin/bash
# Builds the Swift library and the app. `debug` (default) keeps the demo mode and test switches; `release` does not.
# `bundle` is the release as an .aab for the Play Console, with every ABI.
#   ./build.sh [debug|release|bundle]   SCRATCH= moves the Swift build folder, ABIS="aarch64 x86_64" adds emulator/Chromebook.
# At most two of these run on a machine at once.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
KIND="${1:-debug}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}"

slot=""
while [ -z "$slot" ]; do
  for n in 1 2; do
    lock="/tmp/melon-android-build-$n"
    if mkdir "$lock" 2>/dev/null; then echo $$ > "$lock/pid"; slot="$lock"; break; fi
    owner="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -f "$lock/pid"; rmdir "$lock" 2>/dev/null || true; fi
  done
  [ -n "$slot" ] || sleep 5
done
trap 'rm -f "$slot/pid"; rmdir "$slot"' EXIT

FLAGS=""
[ "$KIND" = debug ] && FLAGS="-Xswiftc -DDEBUG"
case "$KIND" in
  debug) TASK=assembleDebug; OUT="apk/debug/*.apk"; DEFAULT_ABIS=aarch64 ;;
  release) TASK=assembleRelease; OUT="apk/release/*.apk"; DEFAULT_ABIS=aarch64 ;;
  bundle) TASK=bundleRelease; OUT="bundle/release/*.aab"; DEFAULT_ABIS="aarch64 x86_64" ;;
  *) echo "usage: build.sh [debug|release|bundle]" >&2; exit 2 ;;
esac
# A library built for another ABI earlier must not end up in this one.
rm -rf "${DIR:?}/app/src/main/jniLibs"
for arch in ${ABIS:-$DEFAULT_ABIS}; do SWIFT_FLAGS="$FLAGS" nice "$DIR/build-native.sh" "$arch"; done
nice "$DIR/gradlew" -p "$DIR" ":app:$TASK" --console=plain -q
ls -l "$DIR/app/build/outputs/"$OUT | awk '{printf "%.1f MB  %s\n", $5/1048576, $NF}'
