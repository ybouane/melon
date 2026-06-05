#!/usr/bin/env bash
# Fetch the toolchain + fork sources AND verify build dependencies (PLAN.md §15).
# ungoogled-chromium-macos's build.sh / retrieve / sign scripts all begin with `greadlink -f "$0"` and use
# wget/gnu-sed/ninja + Python libs + the Metal toolchain — so a missing dep fails the multi-hour
# build immediately. We check them here (and can install via Homebrew with --install).
#
# Usage: ./build/00-bootstrap.sh [--install]
set -euo pipefail
cd "$(dirname "$0")/.."
source ./config.env
INSTALL=false
[ "${1:-}" = "--install" ] && INSTALL=true

echo "==> Checking core prerequisites"
command -v git >/dev/null || { echo "git required"; exit 1; }
command -v python3 >/dev/null || { echo "python3 required"; exit 1; }
xcode-select -p >/dev/null 2>&1 || { echo "Xcode command line tools required (xcode-select --install)"; exit 1; }

# Build deps ungoogled-chromium-macos needs (docs/building.md). greadlink=coreutils, gsed=gnu-sed.
missing_brew=()
need_brew() { command -v "$1" >/dev/null 2>&1 || missing_brew+=("$2"); }
need_brew greadlink coreutils
need_brew gsed gnu-sed
need_brew wget wget
need_brew ninja ninja
need_brew perl perl   # for .dmg packaging (usually present)

if $INSTALL && [ ${#missing_brew[@]} -gt 0 ]; then
  command -v brew >/dev/null || { echo "Homebrew required for --install (https://brew.sh)"; exit 1; }
  echo "==> brew install ${missing_brew[*]}"
  brew install "${missing_brew[@]}"
  missing_brew=()
fi

# Python >= 3.11.4 is REQUIRED — gclient uses tarfile.extractall(filter=), added in 3.11.4/3.12.
# A pyenv 3.11.3 fails the sync. Prefer Homebrew python@3.13 (ungoogled-chromium's recommendation) and put
# the build's pip deps into THAT interpreter (not whatever python3 is first on PATH).
echo "==> Python (>= 3.11.4; ungoogled-chromium recommends python@3.13)"
PYBIN=""
for c in "$(brew --prefix python@3.13 2>/dev/null)/libexec/bin/python3" \
         "$(brew --prefix python@3.12 2>/dev/null)/libexec/bin/python3"; do
  [ -x "$c" ] && { PYBIN="$c"; break; }
done
if [ -z "$PYBIN" ]; then
  if $INSTALL; then
    command -v brew >/dev/null || { echo "Homebrew required for --install"; exit 1; }
    brew install python@3.13
    PYBIN="$(brew --prefix python@3.13)/libexec/bin/python3"
  else
    echo "   ! python@3.13 not found — needed for gclient. Install: brew install python@3.13"
    missing_brew+=("python@3.13")
  fi
fi

if [ -n "$PYBIN" ]; then
  echo "   using $PYBIN ($("$PYBIN" -V 2>&1))"
  echo "==> Python build deps (httplib2, requests, pillow) into that interpreter"
  if ! "$PYBIN" -c "import httplib2, requests, PIL" >/dev/null 2>&1; then
    if $INSTALL; then
      "$PYBIN" -m pip install httplib2==0.22.0 requests pillow 2>/dev/null \
        || "$PYBIN" -m pip install --break-system-packages httplib2==0.22.0 requests pillow
    else
      echo "   ! missing — run: $PYBIN -m pip install httplib2==0.22.0 requests pillow"
    fi
  fi
fi

echo "==> Metal toolchain (required by recent Chromium)"
if $INSTALL; then
  xcodebuild -downloadComponent MetalToolchain || true
else
  echo "   ensure installed once: xcodebuild -downloadComponent MetalToolchain"
fi

# binutils on PATH shadows Xcode's tools and breaks the build (docs/building.md).
if brew list binutils >/dev/null 2>&1 && [ -L "$(brew --prefix 2>/dev/null)/bin/ld" ] 2>/dev/null; then
  echo "   ! Homebrew binutils is linked — run: brew unlink binutils"
fi

if [ ${#missing_brew[@]} -gt 0 ]; then
  echo ""
  echo "MISSING build tools: ${missing_brew[*]}"
  echo "Install them (brew install ${missing_brew[*]}) or re-run: ./build/00-bootstrap.sh --install"
  echo "Then re-run bootstrap."
  exit 1
fi

echo "==> depot_tools"
if [ ! -d "$DEPOT_TOOLS_DIR" ]; then
  git clone --depth 1 "$DEPOT_TOOLS_URL" "$DEPOT_TOOLS_DIR"
else
  git -C "$DEPOT_TOOLS_DIR" pull --ff-only || true
fi

echo "==> ungoogled-chromium-macos (the maintained macOS build + notarization pipeline we inherit)"
if [ ! -d "$UNGOOGLED_MACOS_DIR" ]; then
  git clone "$UNGOOGLED_MACOS_URL" "$UNGOOGLED_MACOS_DIR"
fi
git -C "$UNGOOGLED_MACOS_DIR" fetch --all --tags
git -C "$UNGOOGLED_MACOS_DIR" checkout "$UNGOOGLED_MACOS_REF"
git -C "$UNGOOGLED_MACOS_DIR" submodule update --init --recursive

mkdir -p "$OUT_DIR"

cat <<'NEXT'

Bootstrap complete (deps OK).

Next (each step is resumable; mirrors ungoogled-chromium-macos/build.sh's phases):
  ./build/10-sync.sh      # clone the Chromium source + resources (large; tens of GB)
  ./build/20-apply.sh     # prune + toolchain + ungoogled-chromium patches (+ optional Commander overlay)
  ./build/30-build.sh     # ninja chrome chromedriver (hours)
  ./build/40-package.sh   # sign + package .dmg

Or run ungoogled-chromium-macos's one-shot directly:  (cd ungoogled-chromium-macos && ./build.sh arm64)

Note: PIN UNGOOGLED_MACOS_REF / UNGOOGLED_CHROMIUM_REF in config.env to exact tags before a
reproducible build (ungoogled-chromium is a fast-moving beta).
NEXT
