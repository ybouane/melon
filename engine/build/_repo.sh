# Shared: resolve + checkout the ungoogled-chromium-macos ref (PLAN.md §15).
# Source AFTER config.env, from the engine/ directory. Handles the fact that the repo's default
# branch is `master` (not `main`) and supports the `latest` (auto-update) / `default` policies.

resolve_uc_ref() {
  local want="${UC_MACOS_REF:-latest}"
  case "$want" in
    latest)
      ( cd "$UC_MACOS_DIR" && git tag --sort=-creatordate | head -1 )
      ;;
    default | "")
      ( cd "$UC_MACOS_DIR" \
        && (git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's@^origin/@@') \
        || echo master )
      ;;
    *)
      printf '%s' "$want"
      ;;
  esac
}

checkout_uc() {
  [ -d "$UC_MACOS_DIR/.git" ] || { echo "ungoogled-chromium-macos not cloned yet."; return 1; }
  ( cd "$UC_MACOS_DIR" && git fetch --all --tags --quiet ) || true
  local ref
  ref="$(resolve_uc_ref)"
  [ -n "$ref" ] || { echo "Could not resolve UC_MACOS_REF='${UC_MACOS_REF:-}' (no tags yet?)."; return 1; }
  echo "==> ungoogled-chromium-macos @ $ref"
  ( cd "$UC_MACOS_DIR" && git checkout "$ref" && git submodule update --init --recursive )
}
