#!/usr/bin/env bash
# Runs a list of bprobe configurations and prints one table row per configuration.
#   matrix.sh <file with lines: name|bprobe args>      Rows: name | measure classes in order
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
while IFS='|' read -r name args; do
  [ -z "$name" ] && continue
  case "$name" in \#*) continue;; esac
  # shellcheck disable=SC2086
  line=$(PROBE_WAIT="${PROBE_WAIT:-34}" bash "$HERE/run.sh" "$name" $args </dev/null 2>&1 | grep -h "RESULT\|no log" | head -1)
  printf '%s\n' "${line:-$name | (no result)}" | sed 's/^t= *[0-9]*ms //'
done < "$1"
