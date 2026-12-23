#!/usr/bin/env bash
# Tests Melon's own update end to end on the VM: an "installed" copy (a tarball-style folder in ~/melon-e2e/melon) is offered a
# newer, test-signed release from a local feed, downloads it, and swaps it in on "Restart to Update", reopening itself.
#   tooling/linux/update-e2e.sh prepare      builds the installed copy, the release and the feed (needs the deployed melon: dev.sh)
#   tooling/linux/update-e2e.sh start        starts the installed copy with DevTools on 9222 (then tunnel.sh, drive.mjs)
#   tooling/linux/update-e2e.sh state        the installed folder's version and the swap helper's log
source "$(dirname "$0")/common.sh"
E=/home/${MELON_LINUX_USER:-ybouane}/melon-e2e
NEW="158.0.8127.36-0.9.99"; OLD="158.0.8127.36-0.9.48"
case "${1:-}" in
prepare)
  KEYS=$(mktemp -d)
  node -e '
const c = require("node:crypto"); const { publicKey, privateKey } = c.generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
require("fs").writeFileSync(process.argv[1] + "/pub", der.subarray(der.length - 32).toString("base64url"));
require("fs").writeFileSync(process.argv[1] + "/key.pem", privateKey.export({ type: "pkcs8", format: "pem" }));' "$KEYS"
  lin_ssh "pkill -u \$(id -u) -x chrome; pkill -f '[f]eed.py'; rm -rf $E; mkdir -p $E/feed $E/rel
    rsync -a $REMOTE/apps/melon/out/linux/ $E/melon/
    printf %s '$OLD' > $E/melon/version.txt
    touch $E/melon/test-overrides
    printf '{\"feed\":\"http://127.0.0.1:8098\"}' > $E/melon/update.json
    rsync -a $E/melon/ $E/rel/melon/
    printf %s '$NEW' > $E/rel/melon/version.txt; rm -f $E/rel/melon/update.json
    tar -czf $E/feed/Melon.tgz -C $E/rel melon; rm -rf $E/rel
    sha256sum $E/feed/Melon.tgz | cut -d' ' -f1 > $E/sha; stat -c %s $E/feed/Melon.tgz > $E/size"
  SHA=$(lin_ssh "cat $E/sha"); SIZE=$(lin_ssh "cat $E/size")
  node -e '
const c = require("node:crypto"), fs = require("fs"); const [dir, ver, sha, size] = process.argv.slice(1);
const key = c.createPrivateKey(fs.readFileSync(dir + "/key.pem"));
const sig = c.sign(null, Buffer.from(`melon|${ver}|linux|arm64|${sha}`), key).toString("base64url");
fs.writeFileSync(dir + "/melon.json", JSON.stringify({ update: { version: ver, url: "http://127.0.0.1:8098/Melon.tgz", size: Number(size), sha256: sha, sig } }));' "$KEYS" "$NEW" "$SHA" "$SIZE"
  lin_rsync "$KEYS/melon.json" "$(lin_target):$E/feed/melon.json"
  lin_rsync "$LIN_TOOLS/fixtures/feed.py" "$(lin_target):$E/feed.py"
  lin_ssh "(setsid python3 $E/feed.py $E/feed >/dev/null 2>&1 </dev/null &); sleep 1; curl -s http://127.0.0.1:8098/v1/updates/melon | head -c 120; echo"
  cp "$KEYS/pub" "$KEYS/../melon-e2e-pub" 2>/dev/null; echo "public key: $(cat "$KEYS/pub")  (keys in $KEYS)"; echo "$(cat "$KEYS/pub")" > /tmp/melon-e2e-pubkey ;;
start)
  PUB=$(cat /tmp/melon-e2e-pubkey)
  MELON_LINUX_HOME="$E/home" MELON_LINUX_ENV="MELON_RELEASE_PUBKEY=$PUB MELON_SHOT_DIR=/tmp/shots" LIN_E2E=1 \
    lin_ssh "pkill -u \$(id -u) -x chrome; true"
  # run.sh starts apps/<name>/out/linux/chrome; this copy lives elsewhere (outside the AppArmor profile's path, hence --no-sandbox), so start it by hand.
  lin_ssh "export XDG_RUNTIME_DIR=/run/user/\$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$(id -u)/bus WAYLAND_DISPLAY=wayland-0 DISPLAY=:0 XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME
    mkdir -p /tmp/shots $E/home; cd $E/melon
    (MELON_RELEASE_PUBKEY=$PUB MELON_SHOT_DIR=/tmp/shots setsid nohup ./chrome --no-sandbox --user-data-dir=$E/home --no-first-run --melon-home=$E/home/melon --remote-debugging-port=9222 >$E/chrome.log 2>&1 </dev/null &)
    sleep 8; pgrep -a chrome | head -1 | cut -c1-120"
  "$LIN_TOOLS/tunnel.sh" ;;
state)
  lin_ssh "cat $E/melon/version.txt; echo; ls $E; cat $E/home/melon/update/update.log 2>/dev/null; pgrep -a chrome | head -1 | cut -c1-140" ;;
*) die "usage: update-e2e.sh prepare|start|state" ;;
esac
