#!/usr/bin/env bash
# deploy:win — send the files of a local folder that differ on the test machine.
#   tooling/win/deploy.sh <local folder> <name>
source "$(dirname "$0")/common.sh"
[ $# -eq 2 ] && [ -d "$1" ] || die "usage: deploy.sh <local folder> <name>"
FROM="$(cd "$1" && pwd)"; NAME="$2"; DEST="$REMOTE/apps/$NAME"
TMP=$(mktemp -d)
# One manifest line per file: "<sha256> <relative path>".
(cd "$FROM" && find . -type f ! -name '.DS_Store' ! -name '._*' -print0 | xargs -0 shasum -a 256 |
  awk '{ h=$1; sub(/^[0-9a-f]+ +\.\//, ""); print h " " $0 }' | LC_ALL=C sort) > "$TMP/local"
win_ps "New-Item -ItemType Directory -Force $(psq "$DEST") | Out-Null
\$r=(Resolve-Path $(psq "$DEST")).Path
Get-ChildItem \$r -Recurse -File -Force | ForEach-Object { (Get-FileHash \$_.FullName -Algorithm SHA256).Hash.ToLower() + ' ' + \$_.FullName.Substring(\$r.Length+1).Replace('\\','/') }" |
  tr -d '\r' | LC_ALL=C sort > "$TMP/remote"
LC_ALL=C comm -23 "$TMP/local" "$TMP/remote" | cut -d' ' -f2- > "$TMP/send"
COUNT=$(wc -l < "$TMP/send" | tr -d ' ')
if [ "$COUNT" != 0 ]; then
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "$TMP/delta.tgz" -C "$FROM" -T "$TMP/send"
  win_scp "$TMP/delta.tgz" "$MELON_WIN_HOST:$REMOTE/delta-$NAME.tgz"
  win_ps "tar -xzf $(psq "$REMOTE/delta-$NAME.tgz") -C $(psq "$DEST"); if (\$LASTEXITCODE) { exit 1 }"
fi
echo "deployed $NAME: $COUNT of $(wc -l < "$TMP/local" | tr -d ' ') files sent"
