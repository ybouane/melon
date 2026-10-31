#!/usr/bin/env bash
# Dry-run every Melon Chromium patch against the CURRENT synced tree and list the ones that reject.
# Read-only: uses `patch --dry-run` only, never modifies the tree.
#
# Each patch is classified by state:
#   applied   `patch -R --dry-run` succeeds  -> already in the tree (the normal state after 20-apply.sh)
#   clean     `patch --dry-run` succeeds     -> not applied yet, would apply cleanly
#   REJECT    neither works                  -> needs a context refresh; the failing hunks are printed
# Exit status: 0 if no patch rejects, 1 otherwise. Mirrors the patch set 20-apply.sh applies:
# patches/melon/*.patch and patches/*.patch (skipping files that start with "# TEMPLATE PATCH").
#
# Usage: ./build/check-patches.sh [SRC_DIR]      (default: engine/ungoogled-chromium-macos/build/src)
set -uo pipefail
cd "$(dirname "$0")/.."
ENGINE="$PWD"
source ./config.env
SRC="${1:-$ENGINE/$UC_MACOS_DIR/build/src}"
[ -d "$SRC" ] || { echo "Source tree not found: $SRC (run ./build/10-sync.sh first)" >&2; exit 2; }

# Print every hunk of file $1 found in patch $2.
show_hunks() {
  awk -v want_file="$1" '
    /^\+\+\+ / { f = $2; sub(/^[ab]\//, "", f); sub(/^[^\/]*\//, "", f); cur = (index(want_file, f) > 0 || index(f, want_file) > 0); next }
    /^--- /    { next }
    /^@@/      { show = cur; if (show) print "      " $0; next }
    show       { print "      " $0 }
  ' "$2"
}

rejects=0; total=0
for p in patches/melon/*.patch patches/*.patch; do
  [ -e "$p" ] || continue
  if head -1 "$p" | grep -q "TEMPLATE PATCH"; then continue; fi
  total=$((total + 1))
  abs="$ENGINE/$p"
  if patch -d "$SRC" -p1 -R -f -s --dry-run -i "$abs" </dev/null >/dev/null 2>&1; then
    printf '  applied  %s\n' "$p"; continue
  fi
  out="$(patch -d "$SRC" -p1 -f --dry-run -i "$abs" </dev/null 2>&1)"; rc=$?
  if [ $rc -eq 0 ]; then
    printf '  clean    %s\n' "$p"; continue
  fi
  rejects=$((rejects + 1))
  printf '  REJECT   %s\n' "$p"
  # Apple/BSD patch: "N out of M hunks failed|ignored while patching 'FILE'"; GNU: "Hunk #N FAILED at L." after
  # "patching file FILE". Neither reports hunk text, so we print every hunk of each affected file from the patch.
  files="$(printf '%s\n' "$out" | sed -nE "s/.*hunks? (failed|ignored) while patching '?([^']*)'?.*/\2/p")"
  gnu_file=""
  while IFS= read -r line; do
    case "$line" in
      "patching file "*) gnu_file="${line#patching file }" ;;
      *"Hunk #"*FAILED*) files="$files"$'\n'"$gnu_file" ;;
      *"can't find file"*|*"No such file"*) printf '      %s\n' "$line" ;;
    esac
  done <<<"$out"
  printf '%s\n' "$files" | sort -u | while IFS= read -r f; do
    [ -n "$f" ] || continue
    printf '      %s: hunks that did not apply (from the patch):\n' "$f"
    show_hunks "$f" "$abs"
  done
done

echo "check-patches: $total patch(es), $rejects reject(s)  [tree: $SRC]"
[ "$rejects" -eq 0 ]
