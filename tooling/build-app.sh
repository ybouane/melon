#!/usr/bin/env bash
# Build the native Melon shell into a real, launchable Melon.app bundle (PLAN.md §16).
#
# This is the ACTUAL Melon application — the native AppKit/SwiftUI browser shell. It is NOT the
# engine: the Chromium fork is embedded later via Melon.framework (engine/), at which point web
# tabs render through Chromium with Web-Store extensions. Until then the shell renders real pages
# through its WebKit fallback, so the whole Arc UI is usable.
#
#   ./tooling/build-app.sh           # release build → dist/Melon.app
#   ./tooling/build-app.sh --debug   # faster debug build
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

CONFIG="release"; [ "${1:-}" = "--debug" ] && CONFIG="debug"
APP="$ROOT/dist/Melon.app"

echo "==> swift build ($CONFIG)"
( cd macos && swift build -c "$CONFIG" )
BIN="$(cd macos && swift build -c "$CONFIG" --show-bin-path)/Melon"
[ -x "$BIN" ] || { echo "build produced no Melon binary at $BIN"; exit 1; }

echo "==> assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/Melon"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Melon</string>
  <key>CFBundleDisplayName</key><string>Melon</string>
  <key>CFBundleIdentifier</key><string>com.melon.browser</string>
  <key>CFBundleExecutable</key><string>Melon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticTermination</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
</dict></plist>
PLIST

# Ad-hoc sign so macOS lets the bundle run (WKWebView XPC, notifications, panels need a valid bundle).
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "   (codesign skipped)"

echo "==> built $APP"
echo "    Launch:  open \"$APP\"   (or ./tooling/run-melon.sh to also start the Core)"
