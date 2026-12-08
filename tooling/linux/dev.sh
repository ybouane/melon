#!/usr/bin/env bash
# dev:linux — incremental build, stage, deploy.   tooling/linux/dev.sh [//chrome:chrome]   (then run.sh melon chrome)
source "$(dirname "$0")/common.sh"
LABEL="${1:-//chrome:chrome}"; NAME=melon
"$LIN_TOOLS/build.sh" "${LABEL##*:}"
STAGE=$("$LIN_TOOLS/stage.sh" "$LABEL" "$NAME" | tail -1)
"$LIN_TOOLS/deploy.sh" "$STAGE" "$NAME"
