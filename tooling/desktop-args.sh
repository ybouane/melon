#!/usr/bin/env bash
# GN args of the Windows and Linux builds.
#   desktop-args.sh write <args.gn template> <arch> <out folder>   writes args.gn there when it has none
#   desktop-args.sh check <out folder>                             fails when an official build has development args
# An official build (MELON_OFFICIAL=1) is one optimized program. The templates are for development: a component build is
# hundreds of small libraries, quick to link again and slow to start and run.
set -euo pipefail
official() { [ "${MELON_OFFICIAL:-0}" = 1 ]; }
is_set() { grep -Eq "^[[:space:]]*$1[[:space:]]*=[[:space:]]*true([[:space:]]|#|\$)" "$2"; }

check() {
  official || return 0
  local args="$1/args.gn"
  [ -f "$args" ] || { echo "error: no $args" >&2; exit 1; }
  if is_set is_component_build "$args" || is_set is_debug "$args" || is_set dcheck_always_on "$args" || ! is_set is_official_build "$args"; then
    echo "error: $args is a development build's: an official build needs its own out folder (MELON_WIN_OUT / MELON_LINUX_OUT, for example out/win-x64-release)" >&2
    exit 1
  fi
}

case "${1:-}" in
  write)
    template="$2" arch="$3" out="$4"
    if [ ! -f "$out/args.gn" ]; then
      edits=(-e "s/^target_cpu = .*/target_cpu = \"$arch\"/")
      official && edits+=(-e "s/^is_component_build = .*/is_component_build = false/" -e "s/^is_debug = .*/is_debug = false\\
is_official_build = true/")
      sed "${edits[@]}" "$template" > "$out/args.gn.tmp"
      mv "$out/args.gn.tmp" "$out/args.gn"
    fi
    check "$out" ;;
  check) check "$2" ;;
  *) echo "usage: desktop-args.sh write <template> <arch> <out> | check <out>" >&2; exit 2 ;;
esac
