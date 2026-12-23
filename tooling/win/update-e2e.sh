#!/usr/bin/env bash
# Tests Melon's own update end to end on the test machine: an installed copy is offered a newer, test-signed release
# from a local feed, downloads it, and swaps it in on "Restart to Update".   tooling/win/update-e2e.sh
source "$(dirname "$0")/common.sh"
KEYS=$(mktemp -d)
node -e '
const c = require("node:crypto"); const { publicKey, privateKey } = c.generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
require("fs").writeFileSync(process.argv[1] + "/pub", der.subarray(der.length - 32).toString("base64url"));
require("fs").writeFileSync(process.argv[1] + "/key.pem", privateKey.export({ type: "pkcs8", format: "pem" }));' "$KEYS"
PUB=$(cat "$KEYS/pub")
NEW="158.0.8127.36-0.9.99"; OLD="158.0.8127.36-0.9.48"
echo "== preparing the installed copy and the release on the test machine"
win_ps "\$e = 'C:/Users/ybouane/melon-e2e'; Remove-Item -Recurse -Force \$e -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force \$e/feed, \$e/rel | Out-Null
robocopy C:/Users/ybouane/melon-port/apps/chrome/out/win \$e/Melon /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
Set-Content -NoNewline \$e/Melon/version.txt '$OLD'
New-Item -ItemType File \$e/Melon/test-overrides | Out-Null
Set-Content \$e/Melon/update.json '{\"feed\":\"http://127.0.0.1:8098\"}'
robocopy \$e/Melon \$e/rel/Melon /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
Set-Content -NoNewline \$e/rel/Melon/version.txt '$NEW'
Remove-Item \$e/rel/Melon/update.json
tar -a -cf \$e/feed/Melon.zip -C \$e/rel Melon
Remove-Item -Recurse -Force \$e/rel
\$h = (Get-FileHash \$e/feed/Melon.zip -Algorithm SHA256).Hash.ToLower(); \$n = (Get-Item \$e/feed/Melon.zip).Length
\"\$h \$n\"" | tr -d '\r' | tail -1 > "$KEYS/zip"
read -r SHA SIZE < "$KEYS/zip"; echo "release: $SHA $SIZE"
node -e '
const c = require("node:crypto"), fs = require("fs"); const [dir, ver, sha, size] = process.argv.slice(1);
const key = c.createPrivateKey(fs.readFileSync(dir + "/key.pem"));
const sig = c.sign(null, Buffer.from(`melon|${ver}|windows|arm64|${sha}`), key).toString("base64url");
fs.writeFileSync(dir + "/melon.json", JSON.stringify({ update: { version: ver, url: "http://127.0.0.1:8098/Melon.zip", size: Number(size), sha256: sha, sig } }));' "$KEYS" "$NEW" "$SHA" "$SIZE"
win_scp "$KEYS/melon.json" "$MELON_WIN_HOST:C:/Users/ybouane/melon-e2e/feed/melon.json"
win_scp "$(dirname "$0")/fixtures/feed.ps1" "$MELON_WIN_HOST:C:/Users/ybouane/feed.ps1"
win_ps 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*feed.ps1*" -and $_.Name -eq "powershell.exe" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/Users/ybouane/feed.ps1" }' >/dev/null
echo "$PUB" > "$KEYS/pub.txt"; echo "public key: $PUB  (keys in $KEYS)"
