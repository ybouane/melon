#!/usr/bin/env bash
# Opens the shared surfaces of a Melon started by start.sh (after onboard.sh) and saves a picture of each:
#   tooling/linux/scenarios/surfaces.sh [out dir, default /tmp/lshots]     -> start, command bar, find, Settings, tab menu (native menu
#   painted by the shot watcher), Space editor, private window, devtools dock, maximize/restore, terminal and agent tabs.
D="$(cd "$(dirname "$0")/.." && pwd)"; OUT="${1:-/tmp/lshots}"; mkdir -p "$OUT"
d() { node "$D/drive.mjs" "$@" >/dev/null; }
e() { node "$D/drive.mjs" eval "$1" >/dev/null; }
s() { sleep 1.5; "$D/shot.sh" "$1" "$OUT" >/dev/null; echo "$OUT/$1.png"; }
s start
d key t 2; d type example; s cmdbar; d key Escape
d key f 2; s find; d key Escape
d key , 2; s settings
e '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Spaces")?.click()'; sleep 1
e 'document.querySelector("button[aria-label=Edit]")?.click()'; s space-editor
d key Escape; d key Escape
d key t 2; d type https://example.com; d key Enter; sleep 5; s page
d key F12; sleep 4; s devtools; d key F12
d rclick 120 172; s tab-menu
d key Enter 0 || true
d click 1131 24; sleep 2; s maximized
d key t 2; d type terminal; d key Enter; sleep 5; s terminal
d key t 2; d type agent; d key Enter; sleep 5; s agent
d key n 10; sleep 3; MELON_CDP_URL=window=private node "$D/drive.mjs" key t 2 >/dev/null; s private
MELON_CDP_URL=window=private node "$D/drive.mjs" key w 10 >/dev/null 2>&1 || true
