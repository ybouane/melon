# Shared settings of the Windows cross-build scripts (sourced). See tooling/win/README.md.
set -euo pipefail
WIN_TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$WIN_TOOLS/../.." && pwd)"
# Machine settings, never committed: MELON_WIN_HOST (user@address), MELON_WIN_KEY, MELON_WIN_ROOT (the Windows
# checkout on this Mac), MELON_WIN_REMOTE (a folder on the test machine).
[ -f "$WIN_TOOLS/vm.env" ] && . "$WIN_TOOLS/vm.env"
WIN_ROOT="${MELON_WIN_ROOT:-$(dirname "$REPO")/chromium-win}"
SRC="$WIN_ROOT/src"
# The target CPU of build, stage and dev: x64 or arm64.
ARCH="${MELON_WIN_ARCH:-x64}"
OUT_NAME="${MELON_WIN_OUT:-out/win-$ARCH}"
OUT="$SRC/$OUT_NAME"
REMOTE="${MELON_WIN_REMOTE:-C:/melon-dev}"

die() { echo "error: $*" >&2; exit 1; }

# depot_tools and its caches stay beside the checkout, off the system disk.
tool_env() {
  # The checkout's own depot_tools once it is there (bootstrapped by setup.sh); the engine's one for the first sync.
  local tools="$SRC/third_party/depot_tools"
  [ -f "$tools/python3_bin_reldir.txt" ] || tools="$REPO/engine/.depot_tools"
  export PATH="${MELON_DEPOT_TOOLS:-$tools}:$PATH"
  export DEPOT_TOOLS_UPDATE=0
  export CIPD_CACHE_DIR="$WIN_ROOT/cache/cipd" VPYTHON_VIRTUALENV_ROOT="$WIN_ROOT/cache/vpython" XDG_CACHE_HOME="$WIN_ROOT/cache/xdg"
}

# Windows SDK includes only resolve on a case-insensitive file system. On a case-sensitive checkout volume, the folder
# depot_tools unpacks the toolchain into becomes a link to one on a case-insensitive volume (the system disk by
# default; MELON_WIN_TOOLCHAIN_FS to choose). About 5 GB.
link_toolchain_dir() {
  local parent="$SRC/third_party/depot_tools/win_toolchain"
  local dir="$parent/vs_files" store="${MELON_WIN_TOOLCHAIN_FS:-$HOME/Library/Caches/melon-win-toolchain}"
  [ -d "$parent" ] || die "the checkout is not synced: run tooling/win/setup.sh"
  [ -L "$dir" ] && return 0
  printf x > "$WIN_ROOT/.CaseProbe"
  [ -e "$WIN_ROOT/.caseprobe" ] && return 0
  mkdir -p "$store"
  printf x > "$store/.CaseProbe"
  [ -e "$store/.caseprobe" ] || die "$store is case-sensitive too; set MELON_WIN_TOOLCHAIN_FS"
  [ ! -d "$dir" ] || rmdir "$dir" || die "$dir already has files; move it away"
  ln -s "$store" "$dir"
}

# The packaged MSVC/SDK toolchain (docs/win_cross.md): <hash>.zip in $WIN_ROOT/toolchain.
toolchain_env() {
  link_toolchain_dir
  local want zip
  want=$(sed -n "s/^TOOLCHAIN_HASH = '\([0-9a-f]*\)'.*/\1/p" "$SRC/build/vs_toolchain.py")
  [ -n "$want" ] || die "no TOOLCHAIN_HASH in $SRC/build/vs_toolchain.py (is the checkout synced?)"
  zip=$(ls -t "$WIN_ROOT/toolchain"/*.zip 2>/dev/null | head -1 || true)
  [ -n "$zip" ] || die "no toolchain zip in $WIN_ROOT/toolchain; see tooling/win/README.md"
  export DEPOT_TOOLS_WIN_TOOLCHAIN=1
  export DEPOT_TOOLS_WIN_TOOLCHAIN_BASE_URL="$WIN_ROOT/toolchain"
  export "GYP_MSVS_HASH_${want}=$(basename "$zip" .zip)"
}

# Key login by default. With MELON_WIN_PASSWORD (kept in vm.env only), ssh asks askpass.sh for it.
if [ -n "${MELON_WIN_PASSWORD:-}" ]; then
  export MELON_WIN_PASSWORD SSH_ASKPASS="$WIN_TOOLS/askpass.sh" SSH_ASKPASS_REQUIRE=force
  SSH_OPTS=(-o ConnectTimeout=20 -o LogLevel=ERROR -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1)
else
  SSH_OPTS=(-o ConnectTimeout=20 -o LogLevel=ERROR -o BatchMode=yes)
fi

# When the IPv4 route to the test machine is not usable (a UTM host network moved), MELON_WIN_HOSTNAME in vm.env gives another
# address (an IPv6 one works) that ssh/scp use instead of the one in MELON_WIN_HOST.
[ -n "${MELON_WIN_HOSTNAME:-}" ] && SSH_OPTS+=(-o "HostName=${MELON_WIN_HOSTNAME}" -o "HostKeyAlias=${MELON_WIN_HOST#*@}")

win_ssh() {
  [ -n "${MELON_WIN_HOST:-}" ] || die "set MELON_WIN_HOST in tooling/win/vm.env"
  ssh "${SSH_OPTS[@]}" ${MELON_WIN_KEY:+-i "$MELON_WIN_KEY"} "$MELON_WIN_HOST" "$@"
}
win_scp() {
  scp -q "${SSH_OPTS[@]}" ${MELON_WIN_KEY:+-i "$MELON_WIN_KEY"} "$@"
}
# Run PowerShell source on the test machine without any quoting games.
win_ps() {
  local b64
  b64=$(printf '%s' "\$ProgressPreference='SilentlyContinue'; $1" | iconv -f utf-8 -t utf-16le | base64 | tr -d '\n')
  # OpenSSH's default shell on Windows is cmd, which passes the exit code on. A server set to use PowerShell does not.
  local tail=""
  [ "${MELON_WIN_SHELL:-cmd}" = powershell ] && tail='; exit $LASTEXITCODE'
  win_ssh "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $b64$tail" 2> >(grep -v -e CLIXML -e '^<Objs' >&2)
}
# A PowerShell single-quoted literal. (sed: macOS's bash 3.2 keeps the backslashes of a quoted ${x//'/''}.)
psq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }
# A program argument for Start-Process -ArgumentList, which joins them with spaces and quotes nothing itself.
winarg() { printf '"%s"' "$(printf '%s' "$1" | sed 's/"/\\"/g')"; }

# A new folder for one run's logs and screenshot (nothing is ever cleared).
results_dir() {
  local d="${MELON_WIN_RESULTS:-$REPO/engine/build/out/win-run}/$1/$(date +%Y%m%d-%H%M%S)-$$"
  mkdir -p "$d"
  echo "$d"
}
