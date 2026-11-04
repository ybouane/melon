#!/usr/bin/env bash
# Build the native Melon shell into a real, launchable Melon.app bundle (PLAN.md §16).
#
# This is the ACTUAL Melon application — the native AppKit/SwiftUI browser shell. When the Chromium
# engine has been built (engine/build/out/Melon.framework exists), this script EMBEDS it into
# Contents/Frameworks/ and deep-signs the whole bundle, so web tabs render through Chromium with
# the full //chrome + //extensions MV3 stack (the engine is loaded at launch — see AppDelegate +
# EngineBridge). If the framework is absent, the app still builds and renders pages through its
# WKWebView fallback, so the whole Arc UI stays usable.
#
#   ./tooling/build-app.sh             # release build → dist/Melon.app (embeds engine if present)
#   ./tooling/build-app.sh --debug     # faster debug build
#   MELON_NO_ENGINE=1 ./tooling/...    # force the WKWebView fallback even if the framework exists
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

CONFIG="release"; [ "${1:-}" = "--debug" ] && CONFIG="debug"
# Output bundle. A WebKit-fallback build (MELON_NO_ENGINE=1) ALWAYS goes to dist/Melon-dev.app so
# it can never clobber the real engine app at dist/Melon.app. Override explicitly with MELON_APP_PATH.
if [ -n "${MELON_APP_PATH:-}" ]; then
  APP="$MELON_APP_PATH"
elif [ "${MELON_NO_ENGINE:-0}" = "1" ]; then
  APP="$ROOT/dist/Melon-dev.app"
else
  APP="$ROOT/dist/Melon.app"
fi
ENGINE_FW="$ROOT/engine/build/out/Melon.framework"
# Base bundle id — MUST match the engine's helper bundle ids (com.melon.browser.helper*) and the
# value MelonMainDelegate pins via SetBaseBundleIDOverride(NSBundle.mainBundle.bundleIdentifier),
# or the browser↔child Mach-port rendezvous fails (bootstrap_look_up Permission denied).
BUNDLE_ID="com.melon.browser"

echo "==> swift build ($CONFIG)"
( cd macos && swift build -c "$CONFIG" )
BIN="$(cd macos && swift build -c "$CONFIG" --show-bin-path)/Melon"
[ -x "$BIN" ] || { echo "build produced no Melon binary at $BIN"; exit 1; }

echo "==> assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
cp "$BIN" "$APP/Contents/MacOS/Melon"

# Add an LC_RPATH to the embedded Frameworks dir so @rpath-linked dylibs (the engine framework's
# install_name is @rpath/Melon.framework/Versions/C/Melon) resolve from the app bundle. The shell
# dlopens the framework by absolute path too, but this keeps @rpath references inside the framework
# and its helpers resolvable. (install_name_tool may warn if it already exists — harmless.)
install_name_tool -add_rpath "@executable_path/../Frameworks" "$APP/Contents/MacOS/Melon" 2>/dev/null || true

# App icon: generate AppIcon.icns from the brand logo (the soft-3D transparent mark) so the Dock/Finder
# show the watermelon. Uses sips + iconutil (always present on macOS); best-effort — a missing logo skips.
LOGO="$ROOT/assets/melon-logo-soft3d-transparent.png"
[ -f "$LOGO" ] || LOGO="$ROOT/assets/melon-logo.png"
if [ -f "$LOGO" ]; then
  ICONSET="$(mktemp -d)/AppIcon.iconset"; mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z "$s" "$s"             "$LOGO" --out "$ICONSET/icon_${s}x${s}.png"     >/dev/null 2>&1
    sips -z "$((s*2))" "$((s*2))" "$LOGO" --out "$ICONSET/icon_${s}x${s}@2x.png"  >/dev/null 2>&1
  done
  if iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns" 2>/dev/null; then
    echo "==> app icon: AppIcon.icns generated from ${LOGO#$ROOT/}"
  else
    echo "==> app icon: iconutil failed (skipping)"
  fi
  rm -rf "$(dirname "$ICONSET")"
fi

# Melon Cloud (accounts, sync, announcements): the server and its pinned signing key are baked in at build time.
# Unset = every cloud feature stays off. MELON_CLOUD_PUBKEY comes from `npm run pubkey` in melon-cloud.
CLOUD_PLIST=""
[ -n "${MELON_CLOUD_URL:-}" ] && CLOUD_PLIST+="  <key>MelonCloudURL</key><string>${MELON_CLOUD_URL}</string>"$'\n'
[ -n "${MELON_CLOUD_PUBKEY:-}" ] && CLOUD_PLIST+="  <key>MelonCloudPublicKey</key><string>${MELON_CLOUD_PUBKEY}</string>"$'\n'
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Melon</string>
  <key>CFBundleDisplayName</key><string>Melon</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>Melon</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticTermination</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
${CLOUD_PLIST}  <!-- Declare Melon as a WEB BROWSER (handles http/https) so macOS lets it be the default browser AND so
       system services that gate on "is a real browser" recognize it — notably iCloud Passwords' native-
       messaging helper (com.apple.passwordmanager), which only talks to apps it accepts as browsers. A
       RELEASE build must ALSO be Developer-ID-signed + notarized + carry the web-browser entitlement
       (tooling/melon.entitlements) — exactly what Arc/Chrome do — for the iCloud helper to connect. -->
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>Web site URL</string>
      <key>CFBundleTypeRole</key><string>Viewer</string>
      <key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeRole</key><string>Viewer</string>
      <key>CFBundleTypeName</key><string>HTML document</string>
      <key>LSItemContentTypes</key><array><string>public.html</string><string>public.xhtml</string></array>
    </dict>
  </array>
  <!-- TCC usage strings: macOS BLOCKS camera/mic/screen capture without these, so getUserMedia and the
       recorder silently fail. Required even for a self-signed dev build. -->
  <key>NSCameraUsageDescription</key><string>Melon needs camera access for video calls and sites you use it on.</string>
  <key>NSMicrophoneUsageDescription</key><string>Melon needs microphone access for calls, recording, and sites you use it on.</string>
  <!-- Declare the custom drag UTI so tab drag-and-drop (sidebar reorder) is recognized by the OS;
       an undeclared UTType(exportedAs:) makes SwiftUI drop type-matching silently fail. -->
  <key>UTExportedTypeDeclarations</key>
  <array>
    <dict>
      <key>UTTypeIdentifier</key><string>com.melon.tab</string>
      <key>UTTypeDescription</key><string>Melon Tab</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
    <dict>
      <key>UTTypeIdentifier</key><string>com.melon.space</string>
      <key>UTTypeDescription</key><string>Melon Space</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
  </array>
</dict></plist>
PLIST

# ── Embed the Chromium engine framework (if built) ────────────────────────────────────────────
# The framework carries Helpers/ (renderer/gpu/utility child apps + crashpad), Libraries/ (ANGLE +
# SwiftShader), and Resources/ (paks, locales, icudtl.dat, v8 snapshot). It MUST live in
# Contents/Frameworks/ so the child processes resolve OuterAppBundle() (-> a consistent base bundle
# id for the Mach-port rendezvous — the same reason the render harness needed a real .app).
EMBEDDED_ENGINE=0
if [ -d "$ENGINE_FW" ] && [ "${MELON_NO_ENGINE:-0}" != "1" ]; then
  echo "==> embedding engine: $ENGINE_FW -> $APP/Contents/Frameworks/Melon.framework"
  # -R preserves the framework's Versions/Current symlink structure (and Helpers/Libraries/Resources).
  cp -R "$ENGINE_FW" "$APP/Contents/Frameworks/Melon.framework"
  EMBEDDED_ENGINE=1
else
  echo "==> engine framework not embedded (missing $ENGINE_FW or MELON_NO_ENGINE=1) — WKWebView fallback."
fi

# ── Code-sign ─────────────────────────────────────────────────────────────────────────────────
# DEV (default): a STABLE self-signed identity ("Melon Dev", from tooling/setup-signing.sh) so the app's
# designated requirement is constant across rebuilds → macOS/TCC keeps granted permissions (accept disk
# access etc. ONCE). Falls back to ad-hoc ("-") if not set up.
#
# RELEASE: set MELON_RELEASE_IDENTITY="Developer ID Application: <You> (TEAMID)" to sign with the hardened
# runtime + the browser entitlements (tooling/melon.entitlements). That + notarization is what makes
# iCloud Passwords' helper accept Melon (it only talks to a real, signed web browser — Arc/Chrome work for
# exactly this reason). The web-browser entitlement is MANAGED: request "WebBrowserPublicKeyCredential"
# for your App ID and sign with a provisioning profile that grants it. After building: notarize + staple.
#
# The Mach-port rendezvous between the browser process and its renderer/GPU/utility children is gated on
# code signing; sign inside-out (helpers, dylibs, framework, then the app) with one identity.
ENT_MAIN="$ROOT/tooling/melon.entitlements"
ENT_HELPER="$ROOT/tooling/melon.helper.entitlements"
if [ -n "${MELON_RELEASE_IDENTITY:-}" ]; then
  SIGN_ID="$MELON_RELEASE_IDENTITY"; RELEASE=1; RT=(--options runtime --timestamp)
  echo "==> RELEASE signing with: $SIGN_ID (hardened runtime + entitlements)"
else
  SIGN_ID="-"; RELEASE=0; RT=(--timestamp=none)
  # Prefer a Team-ID identity (MELON_DEV_IDENTITY, else the first valid "Developer ID Application"): keychain ACL
  # partitions then pin to `teamid:XXXX`, which is constant across rebuilds. A self-signed identity has no Team ID,
  # so macOS pins each build by cdhash and re-prompts for every keychain item after every rebuild.
  DEV_ID="${MELON_DEV_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)}"
  if [ -n "$DEV_ID" ]; then
    SIGN_ID="$DEV_ID"; echo "==> signing (dev, no hardened runtime) with Team-ID identity: $SIGN_ID"
  elif security find-certificate -c "Melon Dev" >/dev/null 2>&1; then
    SIGN_ID="Melon Dev"; echo "==> signing with stable identity: $SIGN_ID"
  else
    echo "==> signing ad-hoc (run ./tooling/setup-signing.sh once for stable permissions)"
  fi
fi
if [ "$EMBEDDED_ENGINE" = "1" ]; then
  FW="$APP/Contents/Frameworks/Melon.framework"
  V="$FW/Versions/C"
  echo "==> signing engine helpers + libraries + framework"
  for h in "Melon Helper" "Melon Helper (Renderer)" "Melon Helper (GPU)"; do
    [ -d "$V/Helpers/$h.app" ] || continue
    if [ "$RELEASE" = "1" ]; then
      codesign --force "${RT[@]}" --entitlements "$ENT_HELPER" --sign "$SIGN_ID" "$V/Helpers/$h.app"
    else
      codesign --force --sign "$SIGN_ID" --timestamp=none "$V/Helpers/$h.app" 2>/dev/null || true
    fi
  done
  [ -f "$V/Helpers/chrome_crashpad_handler" ] && codesign --force "${RT[@]}" --sign "$SIGN_ID" "$V/Helpers/chrome_crashpad_handler" 2>/dev/null || true
  for lib in "$V/Libraries/"*.dylib; do [ -f "$lib" ] && codesign --force "${RT[@]}" --sign "$SIGN_ID" "$lib" 2>/dev/null || true; done
  codesign --force "${RT[@]}" --sign "$SIGN_ID" "$FW" 2>/dev/null || true
fi
if [ "$RELEASE" = "1" ]; then
  # Sign inside-out (no --deep, which Apple discourages + would push the main entitlements onto helpers).
  codesign --force "${RT[@]}" --entitlements "$ENT_MAIN" --sign "$SIGN_ID" "$APP/Contents/MacOS/Melon"
  codesign --force "${RT[@]}" --entitlements "$ENT_MAIN" --sign "$SIGN_ID" "$APP"
  echo "    Next: xcrun notarytool submit + xcrun stapler staple \"$APP\""
else
  # DEV: --deep re-signs the SwiftPM binary + nested resources with the same id (no entitlements).
  codesign --force --deep --sign "$SIGN_ID" "$APP" >/dev/null 2>&1 || echo "   (codesign skipped)"
fi

echo "==> built $APP  (engine embedded: $EMBEDDED_ENGINE)"
echo "    Launch:  open \"$APP\"   (or ./tooling/run-melon.sh to also start the Core)"
echo "    Engine:  set MELON_FORCE_ENGINE=1 to REQUIRE the Chromium engine (fail loudly if absent)."
