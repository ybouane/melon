#!/usr/bin/env bash
# dev:win — incremental build, stage, deploy, run.   tooling/win/dev.sh <gn label> <program> [args ...]
#   e.g. tooling/win/dev.sh //ui/views/examples:views_examples_with_content views_examples_with_content.exe
source "$(dirname "$0")/common.sh"
[ $# -ge 2 ] || die "usage: dev.sh <gn label> <program> [args ...]"
LABEL="$1"; PROG="$2"; shift 2
NAME="${LABEL##*:}"
"$WIN_TOOLS/build.sh" "$NAME"
STAGE=$("$WIN_TOOLS/stage.sh" "$LABEL" "$NAME" | tail -1)
"$WIN_TOOLS/deploy.sh" "$STAGE" "$NAME"
"$WIN_TOOLS/run.sh" "$NAME" "$PROG" "$@"
