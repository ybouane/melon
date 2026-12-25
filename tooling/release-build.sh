# Release builds of the Windows and Linux programs (sourced by tooling/win/build.sh and tooling/linux/build.sh).
# A release build is official, non-component, ThinLTO and PGO, as the macOS engine is; everything else is a fast-linking
# component build. MELON_OFFICIAL=1 or MELON_RELEASE=1 asks for a release build, MELON_RELEASE=0 for a development one;
# with neither, an out folder stays what it already is (a new one is a development build).
# MELON_RELEASE=0 wins over MELON_OFFICIAL=1.

# melon_gn_args <out folder> <base args.gn> <cpu>: writes args.gn when the folder has none or is of the other kind.
melon_gn_args() {
  local out="$1" base="$2" cpu="$3" have="" want=""
  [ ! -f "$out/args.gn" ] || { have=dev; ! grep -q '^is_official_build *= *true' "$out/args.gn" || have=release; }
  if [ "${MELON_RELEASE:-}" = "0" ]; then want=dev
  elif [ "${MELON_OFFICIAL:-0}" = "1" ] || [ "${MELON_RELEASE:-}" = "1" ]; then want=release
  else want="${have:-dev}"; fi
  [ "$want" != "$have" ] || return 0
  [ -z "$have" ] || echo "==> $out was a $have build; rewriting args.gn for a $want build (everything recompiles)"
  # Files staged from the other kind of build (hundreds of component libraries) must not end up in a package.
  rm -rf "$out/stage"
  mkdir -p "$out"
  if [ "$want" = release ]; then
    { sed -e "s/^target_cpu = .*/target_cpu = \"$cpu\"/" \
          -e 's/^is_component_build = .*/is_component_build = false/' \
          -e 's/^chrome_pgo_phase = .*/chrome_pgo_phase = 2/' \
          -e 's/^\(# [A-Za-z]*\) development build/\1 release build (made by tooling\/release-build.sh)/' "$base"
      echo 'is_official_build = true'
      echo 'use_thin_lto = true'
    } > "$out/args.gn"
  else
    sed "s/^target_cpu = .*/target_cpu = \"$cpu\"/" "$base" > "$out/args.gn"
  fi
}

# melon_is_release <out folder>
melon_is_release() { grep -q '^is_official_build *= *true' "$1/args.gn"; }

# _melon_fetch <url> <file>
_melon_fetch() {
  curl -fsSL --proto '=https' --retry 3 -o "$2.part" "$1" || die "cannot download $1"
  mv "$2.part" "$2"
}

# melon_pgo_profiles <chromium src> <win64|win-arm64|linux>: the profiles a release build compiles with (the checkouts are
# synced without them). Chrome's is named by the tree, with its SHA-1 in the name; V8's builtins profile is per V8 version.
melon_pgo_profiles() {
  local src="$1" target="$2" name sum file
  name=$(tr -d '[:space:]' < "$src/chrome/build/$target.pgo.txt")
  case "$name" in *.profdata) ;; *) die "no PGO profile named in chrome/build/$target.pgo.txt" ;; esac
  sum=$(printf '%s' "$name" | grep -oE '[0-9a-f]{40}' | head -1)
  [ -n "$sum" ] || die "no checksum in the PGO profile name $name"
  mkdir -p "$src/chrome/build/pgo_profiles"
  file="$src/chrome/build/pgo_profiles/$name"
  [ -s "$file" ] || _melon_fetch "https://storage.googleapis.com/chromium-optimization-profiles/pgo_profiles/$name" "$file"
  [ "$(shasum "$file" | cut -c1-40)" = "$sum" ] || { rm -f "$file"; die "the PGO profile $name doesn't match its checksum (removed)"; }

  local dir="$src/v8/tools/builtins-pgo/profiles" version url f md5
  version=$(awk '/^#define V8_(MAJOR_VERSION|MINOR_VERSION|BUILD_NUMBER|PATCH_LEVEL) /{v = v (v == "" ? "" : ".") $3} END {print v}' "$src/v8/include/v8-version.h")
  [ "$(cat "$dir/.version" 2>/dev/null)" != "$version" ] || [ ! -s "$dir/x64.profile" ] || return 0
  mkdir -p "$dir"
  url="https://storage.googleapis.com/chromium-v8-builtins-pgo/by-version/$version"
  # The x64 profile serves arm64 targets too (v8/BUILD.gn). Checked against the checksum the storage server states.
  for f in meta.json x64.profile; do
    _melon_fetch "$url/$f" "$dir/$f"
    md5=$(curl -fsSI --proto '=https' "$url/$f" | tr -d '\r' | sed -n 's/^x-goog-hash: md5=//p')
    [ -n "$md5" ] && [ "$(openssl md5 -binary "$dir/$f" | base64)" = "$md5" ] || { rm -f "$dir/$f"; die "V8's $f doesn't match its checksum (removed)"; }
  done
  echo "$version" > "$dir/.version"
}
