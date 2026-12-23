#!/bin/bash
# Stress the engine teardown paths (DevTools, tabs, extension popup) and fail if Melon dies or logs a crash.
# Usage: tooling/stress-teardown.sh [iterations]   (needs Accessibility permission for System Events)
# Launches dist/Melon.app with the Chromium engine, then repeatedly: opens/closes DevTools (⌘⌥I), opens/closes
# a tab (⌘T/⌘W), opens/closes the first extension popup, and re-checks that the process is alive.
set -u
ITER="${1:-25}"
APP="$(cd "$(dirname "$0")/.." && pwd)/dist/Melon.app"
LOG="${TMPDIR:-/tmp}/melon-stress.log"
# A Melon of its own, with its own data: the one the person is using is neither stopped nor typed into.
W="$(mktemp -d "${TMPDIR:-/tmp}/melon-stress.XXXXXX")"
melon_pid() { pgrep -f "Contents/MacOS/Melon .*--melon-stress-run $W" | head -1; }
PROC='(first process whose unix id is 0)'
cleanup() { local pid; pid="$(melon_pid)"; [ -n "$pid" ] && kill "$pid" 2>/dev/null; sleep 1; rm -rf "$W"; }
trap cleanup EXIT
launch() {
  : > "$LOG"
  mkdir -p "$W/ud" "$W/support" "$W/home"
  open -n "$APP" --stderr "$LOG" --env MELON_FORCE_ENGINE=1 --env MELON_USER_DATA_DIR="$W/ud" --env MELON_APP_SUPPORT="$W/support" \
       --env MELON_HOME="$W/home" --env MELON_SKIP_ONBOARDING=1 --env MELON_SECRET_KEY=stress-test-key --env MELON_MOCK_KEYCHAIN=1 \
       --args --melon-stress-run "$W" --melon-open https://example.com
  for _ in $(seq 1 60); do
    PROC="(first process whose unix id is $(melon_pid || true))"
    [ -n "$(melon_pid)" ] && osascript -e "tell application \"System Events\" to tell $PROC to get window 1" >/dev/null 2>&1 && break
    sleep 2
  done
  sleep 5
}
launch
QUITS=0
# A process that vanished WITHOUT a logged NSApplication terminate: is a crash. A clean quit (e.g. the keystroke
# cycle closed the last tab) is relaunched and counted, not failed.
alive() {
  [ -n "$(melon_pid)" ] && return 0
  if grep -q "terminate: foreign NSApp.delegate" "$LOG"; then QUITS=$((QUITS+1)); echo "  (clean quit #$QUITS — relaunching)"; launch; return 0; fi
  return 1
}
key() { osascript -e "tell application \"System Events\" to tell $PROC to $1"; }
front() { osascript -e "tell application \"System Events\" to tell $PROC to set frontmost to true"; }
fail() { echo "STRESS FAIL: $1 (iteration $i)"; grep -iE "fatal|crash|CHECK failed|segv|Check failed" "$LOG" | grep -v "BrowserCrApplication\|AppController" | tail -5; exit 1; }

# Window bounds → extension-popup toolbar icon position (≈ 69 display-px left of the right edge, 22 below top).
bounds() { osascript -e "tell application \"System Events\" to tell $PROC to get {position, size} of window 1" 2>/dev/null | tr -d ' '; }
click() { /usr/bin/swift "$(dirname "$0")/stress-click.swift" "$1" "$2" >/dev/null 2>&1; }

for i in $(seq 1 "$ITER"); do
  front; alive || fail "Melon not running before iteration"
  key 'keystroke "i" using {command down, option down}'; sleep 1.5      # open DevTools
  alive || fail "died opening DevTools"
  key 'keystroke "i" using {command down, option down}'; sleep 1.0      # close DevTools
  key 'keystroke "t" using {command down}'; sleep 1.5                   # one new tab (a 2nd ⌘T only refocuses it)
  key 'keystroke "w" using {command down}'; sleep 1.5                   # close it; the original tab stays
  IFS=',' read -r X Y WIDTH HEIGHT <<< "$(bounds | tr -d '{}')"
  if [ -n "${WIDTH:-}" ]; then click $((X + WIDTH - 88)) $((Y + 28)); sleep 1.2; key 'key code 53'; sleep 0.6; fi  # popup open/close
  alive || fail "died after tab/popup cycle"
  echo "iteration $i ok"
done
if grep -iE "fatal|crash|CHECK failed|Check failed" "$LOG" | grep -vq "BrowserCrApplication\|AppController"; then fail "crash text in log"; fi
echo "STRESS PASS ($ITER iterations)"
