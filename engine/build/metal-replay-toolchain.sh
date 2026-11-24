#!/usr/bin/env bash
# Stand-in Metal toolchain for ANGLE's internal shaders when no real one is installed (Xcode 26+ unbundled it; the
# proper fix is `xcodebuild -downloadComponent MetalToolchain`). ANGLE compiles exactly one Metal source at build
# time (mtl_internal_shaders_autogen.metal -> .air -> .metallib). This captures those outputs from an earlier,
# finished build and replays them, but ONLY for byte-identical inputs (sha256-checked): any shader change upstream
# makes `metal`/`metallib` fail loudly instead of embedding stale shaders.
#
# Usage: ./build/metal-replay-toolchain.sh <old src dir> [dest]   (dest default: ungoogled-chromium-macos/build/metal-replay)
#   then: MELON_METAL_TOOLCHAIN=<dest> ./build/25-configure.sh
set -euo pipefail
cd "$(dirname "$0")/.."
source ./config.env
OLD="${1:?old Chromium src dir with a finished out/Default}"
DEST="${2:-$PWD/$UC_MACOS_DIR/build/metal-replay}"
SRCF="third_party/angle/src/libANGLE/renderer/metal/shaders/mtl_internal_shaders_autogen.metal"
GEN="$OLD/out/Default/gen/angle"
for f in "$OLD/$SRCF" "$GEN/mtl_internal_shaders_autogen.air" "$GEN/mtl_internal_shaders_autogen.metallib"; do
  [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
done
mkdir -p "$DEST/usr/bin" "$DEST/cache"
cp "$GEN/mtl_internal_shaders_autogen.air" "$GEN/mtl_internal_shaders_autogen.metallib" "$DEST/cache/"
shasum -a 256 "$OLD/$SRCF" | cut -d' ' -f1 > "$DEST/cache/metal.sha256"
shasum -a 256 "$GEN/mtl_internal_shaders_autogen.air" | cut -d' ' -f1 > "$DEST/cache/air.sha256"

# Both tools: find the input (first non-flag arg after -c, or the first positional) and the -o output.
write_tool() {  # name, cached-input-sha-file, cached-output
  cat > "$DEST/usr/bin/$1" <<EOF
#!/usr/bin/env bash
set -euo pipefail
in=""; out=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    -c) in="\$2"; shift 2 ;;
    --version) echo "Melon Metal replay toolchain (replays cached ANGLE shader outputs)"; exit 0 ;;
    -*) shift ;;
    *) [ -z "\$in" ] && in="\$1"; shift ;;
  esac
done
[ -n "\$in" ] && [ -n "\$out" ] || { echo "metal-replay: need an input and -o" >&2; exit 2; }
want="\$(cat "$DEST/cache/$2")"; got="\$(shasum -a 256 "\$in" | cut -d' ' -f1)"
if [ "\$want" != "\$got" ]; then
  echo "metal-replay: \$in changed since the cached build (\$got != \$want); install the real toolchain:" >&2
  echo "  xcodebuild -downloadComponent MetalToolchain" >&2
  exit 1
fi
cp "$DEST/cache/$3" "\$out"
EOF
  chmod +x "$DEST/usr/bin/$1"
}
write_tool metal metal.sha256 mtl_internal_shaders_autogen.air
write_tool metallib air.sha256 mtl_internal_shaders_autogen.metallib
echo "Metal replay toolchain at $DEST. Configure with: MELON_METAL_TOOLCHAIN=$DEST ./build/25-configure.sh"
