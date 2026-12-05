#!/usr/bin/env bash
# test:win — run a deployed test program over SSH (no desktop needed), keep its output, return its exit code.
#   tooling/win/test.sh <name> <program in the app folder> [args ...]
source "$(dirname "$0")/common.sh"
[ $# -ge 2 ] || die "usage: test.sh <name> <program> [args ...]"
NAME="$1"; PROG="$2"; shift 2
OUTDIR=$(results_dir "$NAME")
ARGS=""
for a in "$@"; do ARGS="$ARGS $(psq "$a")"; done
set +e
win_ps "Set-Location $(psq "$REMOTE/apps/$NAME"); \$p = $(psq "./out/win/$PROG"); if (-not (Test-Path \$p)) { \$p = $(psq "./$PROG") }; & \$p $ARGS 2>&1 | ForEach-Object { \"\$_\" }; exit \$LASTEXITCODE" | tee "$OUTDIR/test.log"
code=${PIPESTATUS[0]}
echo "exit $code; log in $OUTDIR/test.log"
exit "$code"
