#!/bin/bash
# Prettier check for the source files added since a commit (default: main).
#   tooling/check-new-files-format.sh [base]
set -euo pipefail
cd "$(dirname "$0")/.."
base="${1:-}"
# A new branch's first push names no commit, a force-push one that may be gone.
git rev-parse -q --verify "${base:-none}^{commit}" >/dev/null || base=$(git rev-parse -q --verify origin/main || git rev-parse main)
files=()
while IFS= read -r f; do files+=("$f"); done < <(git diff --name-only --diff-filter=A "$base...HEAD" -- core apps packages | grep -E '\.(ts|tsx|js|css)$' || true)
[ ${#files[@]} -eq 0 ] && { echo "no new files"; exit 0; }
pnpm exec prettier --check "${files[@]}"
