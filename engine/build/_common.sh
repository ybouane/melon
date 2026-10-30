# Shared setup for the engine build scripts (PLAN.md §15). Source AFTER `cd engine`.
# Resolves paths and — critically — selects a Python >= 3.11.4. gclient (depot_tools) calls
# tarfile.extractall(filter=...), which only exists in 3.11.4+/3.12+. A pyenv 3.11.3 (common
# default) fails the sync with "unexpected keyword argument 'filter'". ungoogled-chromium uses
# Homebrew python@3.13; we prepend it so every child `python3` (incl. gclient's) uses it.

source ./config.env
ENGINE="$PWD"
# HM = the macOS packaging repo (ungoogled-chromium-macos); MAIN_REPO = the ungoogled-chromium
# submodule inside it (carries the de-Google patch series + utils we drive).
HM="$ENGINE/$UC_MACOS_DIR"
SRC="$HM/build/src"
OUT="$SRC/out/Default"
MAIN_REPO="$HM/ungoogled-chromium"
DL_CACHE="$HM/build/download_cache"
ARCH="${ARCH:-$TARGET_CPU}"

# Select the build toolchain and put it ahead of everything (incl. pyenv shims):
#   • depot_tools           — gclient
#   • Homebrew python@3.13  — gclient needs Python >= 3.11.4 (tarfile filter=)
#   • a STANDARD ninja      — pyenv ships a Kitware "jobserver-pipe" ninja that prints
#                             "Resource temporarily unavailable" and silently no-ops the gn
#                             bootstrap (build.ninja generated, but `gn` never compiled). We put
#                             Homebrew's ninja ahead of it.
_pydir=""
for cand in "$(brew --prefix python@3.13 2>/dev/null)/libexec/bin" \
            "$(brew --prefix python@3.12 2>/dev/null)/libexec/bin"; do
  if [ -x "$cand/python3" ]; then _pydir="$cand"; break; fi
done
_brewbin="$(brew --prefix 2>/dev/null)/bin"
# Order matters: python@3.13 and Homebrew's STANDARD ninja must come BEFORE depot_tools (which
# ships the same jobserver-pipe ninja that no-ops the gn bootstrap). gclient/gn/cipd/vpython3
# exist only in depot_tools, so they still resolve.
# Go (needed by upstream's Dawn setup since 156): a project-local toolchain under build/go, else whatever is on PATH.
[ -x "$HM/build/go/bin/go" ] && export PATH="$HM/build/go/bin:$PATH"
export PATH="${_pydir:+$_pydir:}${_brewbin:+$_brewbin:}$ENGINE/$DEPOT_TOOLS_DIR:$PATH"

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

# Chromium builds spawn many parallel processes + open many files. Raise the soft limits toward
# the hard cap — but ONLY ever raise, never lower (some shells already set very high soft limits).
raise_limits() {
  local cur hard
  cur=$(ulimit -Sn); hard=$(ulimit -Hn)
  if [ "$hard" != "unlimited" ] && [ "${hard:-0}" -gt "${cur:-0}" ] 2>/dev/null; then
    ulimit -Sn "$hard" 2>/dev/null || true
  fi
  cur=$(ulimit -Su); hard=$(ulimit -Hu)
  if [ "$hard" != "unlimited" ] && [ "${hard:-0}" -gt "${cur:-0}" ] 2>/dev/null; then
    ulimit -Su "$hard" 2>/dev/null || true
  fi
  echo "limits: open-files=$(ulimit -Sn) max-procs=$(ulimit -Su)"
}
raise_limits
