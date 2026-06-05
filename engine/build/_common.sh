# Shared setup for the engine build scripts (PLAN.md §15). Source AFTER `cd engine`.
# Resolves paths and — critically — selects a Python >= 3.11.4. gclient (depot_tools) calls
# tarfile.extractall(filter=...), which only exists in 3.11.4+/3.12+. A pyenv 3.11.3 (common
# default) fails the sync with "unexpected keyword argument 'filter'". ungoogled-chromium recommends
# Homebrew python@3.13; we prepend it so every child `python3` (incl. gclient's) uses it.

source ./config.env
ENGINE="$PWD"
HM="$ENGINE/$UNGOOGLED_MACOS_DIR"
SRC="$HM/build/src"
OUT="$SRC/out/Default"
MAIN_REPO="$HM/ungoogled-chromium-chromium"
DL_CACHE="$HM/build/download_cache"
ARCH="${ARCH:-$TARGET_CPU}"

_select_python() {
  local cand
  for cand in \
      "$(brew --prefix python@3.13 2>/dev/null)/libexec/bin" \
      "$(brew --prefix python@3.12 2>/dev/null)/libexec/bin"; do
    if [ -n "${cand%/libexec/bin}" ] && [ -x "$cand/python3" ]; then
      PATH="$cand:$PATH"
      return 0
    fi
  done
  return 1
}
_select_python || true

# depot_tools + selected python ahead of everything (incl. pyenv shims).
export PATH="$ENGINE/$DEPOT_TOOLS_DIR:$PATH"

require_python() {
  local ok
  ok=$(python3 -c 'import sys; print(1 if sys.version_info >= (3,11,4) else 0)' 2>/dev/null || echo 0)
  if [ "$ok" != "1" ]; then
    echo "ERROR: python3 is '$(python3 -V 2>&1)' at $(command -v python3)" >&2
    echo "       gclient needs Python >= 3.11.4 (tarfile extractall filter=)." >&2
    echo "       Fix: brew install python@3.13   then re-run ./build/00-bootstrap.sh --install" >&2
    exit 1
  fi
}
