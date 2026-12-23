#!/usr/bin/env bash
# Capture the live Melon window to a PNG via `screencapture` (needs Screen Recording permission,
# granted to the IDE). Works even when the window is on another macOS Space (uses optionAll +
# `screencapture -l <windowid>`). Captures the REAL on-screen pixels incl. native traffic lights.
#   ./tooling/screenshot.sh [outfile]        MELON_PID=<pid>: that Melon's window, when several run
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-/tmp/melon-cap.png}"

cat > /tmp/_melonwinid.swift <<'SW'
import Cocoa
let info = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String:Any]] ?? []
var best = (num: 0, area: 0.0)
for w in info {
  guard ((w[kCGWindowOwnerName as String] as? String) ?? "") == "Melon" else { continue }
  if let pid = ProcessInfo.processInfo.environment["MELON_PID"].flatMap(Int.init), (w[kCGWindowOwnerPID as String] as? Int) != pid { continue }
  guard ((w[kCGWindowLayer as String] as? Int) ?? -1) == 0 else { continue }
  guard let num = w[kCGWindowNumber as String] as? Int, let b = w[kCGWindowBounds as String] as? [String:Any] else { continue }
  let a = ((b["Width"] as? Double) ?? 0) * ((b["Height"] as? Double) ?? 0)
  if a > best.area { best = (num, a) }   // main window = largest layer-0
}
print(best.num)
SW
ID="$(swift /tmp/_melonwinid.swift 2>/dev/null | tr -d '[:space:]')"
[ "${ID:-0}" != "0" ] && [ -n "$ID" ] || { echo "no Melon window (is it running?)"; exit 1; }
screencapture -x -o -l"$ID" "$OUT"
echo "shot → $OUT ($(stat -f%z "$OUT" 2>/dev/null) bytes, win $ID)"
