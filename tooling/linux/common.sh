# Shared settings of the Linux cross-build scripts (sourced). See tooling/linux/README.md.
set -euo pipefail
LIN_TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$LIN_TOOLS/../.." && pwd)"
# Machine settings, never committed: MELON_LINUX_HOST (user@address; an IPv6 link-local address needs %interface),
# MELON_LINUX_PASSWORD or MELON_LINUX_KEY, MELON_LINUX_ROOT (the checkout on this Mac), MELON_LINUX_REMOTE (a folder on the VM).
[ -f "$LIN_TOOLS/vm.env" ] && . "$LIN_TOOLS/vm.env"
LIN_ROOT="${MELON_LINUX_ROOT:-/Volumes/ExternalSSD/chromium-linux}"
SRC="$LIN_ROOT/src"
ARCH="${MELON_LINUX_ARCH:-arm64}"
OUT_NAME="${MELON_LINUX_OUT:-out/linux-$ARCH}"
OUT="$SRC/$OUT_NAME"
REMOTE="${MELON_LINUX_REMOTE:-/home/${MELON_LINUX_USER:-melon}/melon-port}"

die() { echo "error: $*" >&2; exit 1; }

tool_env() {
  local tools="$SRC/third_party/depot_tools"
  [ -f "$tools/python3_bin_reldir.txt" ] || tools="$REPO/engine/.depot_tools"
  export PATH="${MELON_DEPOT_TOOLS:-$tools}:$PATH"
  export DEPOT_TOOLS_UPDATE=0
  export CIPD_CACHE_DIR="$LIN_ROOT/cache/cipd" VPYTHON_VIRTUALENV_ROOT="$LIN_ROOT/cache/vpython" XDG_CACHE_HOME="$LIN_ROOT/cache/xdg"
}

if [ -n "${MELON_LINUX_PASSWORD:-}" ]; then
  export MELON_LINUX_PASSWORD SSH_ASKPASS="$LIN_TOOLS/askpass.sh" SSH_ASKPASS_REQUIRE=force
  SSH_OPTS=(-o ConnectTimeout=20 -o LogLevel=ERROR -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 -o StrictHostKeyChecking=accept-new)
else
  SSH_OPTS=(-o ConnectTimeout=20 -o LogLevel=ERROR -o BatchMode=yes)
fi

# The address goes in as a HostName option under a placeholder name, so rsync's host:path parsing never sees an IPv6
# literal.
[ -n "${MELON_LINUX_HOST:-}" ] && { addr="${MELON_LINUX_HOST#*@}"; SSH_OPTS+=(-o "HostName=${addr//%/%%}"); }
lin_target() { echo "${MELON_LINUX_HOST%%@*}@melon-linux"; }
lin_ssh() {
  [ -n "${MELON_LINUX_HOST:-}" ] || die "set MELON_LINUX_HOST in tooling/linux/vm.env"
  ssh "${SSH_OPTS[@]}" ${MELON_LINUX_KEY:+-i "$MELON_LINUX_KEY"} "$(lin_target)" "$@"
}
lin_rsync() {
  local e="ssh ${SSH_OPTS[*]} ${MELON_LINUX_KEY:+-i $MELON_LINUX_KEY}"
  rsync -e "$e" "$@"
}

results_dir() {
  local d="${MELON_LINUX_RESULTS:-$REPO/engine/build/out/linux-run}/$1/$(date +%Y%m%d-%H%M%S)-$$"
  mkdir -p "$d"
  echo "$d"
}
