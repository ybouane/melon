#!/bin/bash
# Stress the engine teardown paths (DevTools, tabs, extension popup) and fail if Melon dies or logs a crash.
# Usage: tooling/stress-teardown.sh [iterations]   (needs Accessibility permission for System Events)
# Launches dist/Melon.app with the Chromium engine, then repeatedly: opens/closes DevTools (⌘⌥I), opens/closes
# a tab (⌘T/⌘W), opens/closes the first extension popup, and re-checks that the process is alive.
set -u
ITER="${1:-25}"
APP="$(cd "$(dirname "$0")/.." && pwd)/dist/Melon.app"
LOG="${TMPDIR:-/tmp}/melon-stress.log"
pkill -x Melon 2>/dev/null; sleep 2
open -n "$APP" --stderr "$LOG" --env MELON_FORCE_ENGINE=1 --args --melon-open https://example.com
sleep 20
alive() { pgrep -x Melon >/dev/null; }
key() { osascript -e "tell application \"System Events\" to tell process \"Melon\" to $1"; }
front() { osascript -e 'tell application "System Events" to tell process "Melon" to set frontmost to true'; }
fail() { echo "STRESS FAIL: $1 (iteration $i)"; grep -iE "fatal|crash|CHECK failed|segv|Check failed" "$LOG" | grep -v "BrowserCrApplication\|AppController" | tail -5; exit 1; }

# Window bounds → extension-popup toolbar icon position (≈ 69 display-px left of the right edge, 22 below top).
bounds() { osascript -e 'tell application "System Events" to tell process "Melon" to get {position, size} of window 1' 2>/dev/null | tr -d ' '; }
click() { /usr/bin/swift "$(dirname "$0")/stress-click.swift" "$1" "$2" >/dev/null 2>&1; }

for i in $(seq 1 "$ITER"); do
  front; alive || fail "Melon not running before iteration"
  key 'keystroke "i" using {command down, option down}'; sleep 1.5      # open DevTools
  alive || fail "died opening DevTools"
  key 'keystroke "i" using {command down, option down}'; sleep 1.0      # close DevTools
  key 'keystroke "t" using {command down}'; sleep 0.8                   # new tab
  key 'keystroke "w" using {command down}'; sleep 0.8                   # close it
  IFS=',' read -r X Y W H <<< "$(bounds | tr -d '{}')"
  if [ -n "${W:-}" ]; then click $((X + W - 88)) $((Y + 28)); sleep 1.2; key 'key code 53'; sleep 0.6; fi  # popup open/close
  alive || fail "died after tab/popup cycle"
  echo "iteration $i ok"
done
if grep -iE "fatal|crash|CHECK failed|Check failed" "$LOG" | grep -vq "BrowserCrApplication\|AppController"; then fail "crash text in log"; fi
echo "STRESS PASS ($ITER iterations)"
pkill -x Melon
