#!/usr/bin/env bash
# Build the native Melon shell into a real, launchable Melon.app bundle.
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
#
# Self-build (the default) vs official build: the hosted-service features (account, sync, announcements) are only in
# an official build, which the maintainers make separately. A self-build has none of them configured.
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
elif [ "${MELON_ARCH:-arm64}" = "x64" ]; then
  APP="$ROOT/dist/Melon-x64.app"
else
  APP="$ROOT/dist/Melon.app"
fi
# MELON_ARCH=x64 builds the Intel app (cross-built here: engine/build/36-build-x64.sh makes its engine); the default is arm64.
MELON_ARCH="${MELON_ARCH:-arm64}"
case "$MELON_ARCH" in arm64) SWIFT_ARCH=() ; ENGINE_FW="$ROOT/engine/build/out/Melon.framework" ;;
  x64) SWIFT_ARCH=(--arch x86_64) ; ENGINE_FW="$ROOT/engine/build/out-x64/Melon.framework" ;;
  *) echo "error: MELON_ARCH is arm64 or x64"; exit 1 ;; esac
# Base bundle id — MUST match the engine's helper bundle ids (surf.melon.browser.helper*) and the
# value MelonMainDelegate pins via SetBaseBundleIDOverride(NSBundle.mainBundle.bundleIdentifier),
# or the browser↔child Mach-port rendezvous fails (bootstrap_look_up Permission denied).
BUNDLE_ID="surf.melon.browser"
# The app version (CFBundleShortVersionString) is the Chromium version the engine is built from, then the app's own
# MAJOR.MINOR.PATCH from tooling/versions.json (158.0.8127.36-0.9.0): see tooling/melon-version.sh and tooling/versions.mjs.
# Official builds are keyed on it and the updater compares its Melon part. Remote hosts are pinned to the Melon Server
# version the app bundles (MelonServerVersion), not to the app's.
APP_VERSION="${MELON_VERSION:-$("$ROOT/tooling/melon-version.sh")}"
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-[0-9]+\.[0-9]+\.[0-9]+$'
if [ "${MELON_OFFICIAL:-0}" = "1" ]; then
  [[ "$APP_VERSION" =~ $VERSION_RE ]] || { echo "error: official builds need a <chromium>-<MAJOR.MINOR.PATCH> version (got $APP_VERSION)"; exit 1; }
else
  [[ "$APP_VERSION" =~ ^[0-9A-Za-z.+-]{1,32}$ ]] || { echo "invalid MELON_VERSION: $APP_VERSION"; exit 1; }
fi
if [[ "$APP_VERSION" =~ $VERSION_RE ]]; then
  BUNDLE_VERSION="$("$ROOT/tooling/melon-version.sh" --bundle-version "$APP_VERSION")"
else
  BUNDLE_VERSION="1"
fi
# The Melon Server version this app's Core runs as (and pins remote hosts to): the bundled artifact's, else
# MELON_SERVER_VERSION, else tooling/versions.json's.
if [ -n "${MELON_CORE_ARTIFACT:-}" ]; then
  SERVER_VERSION="$(basename "$MELON_CORE_ARTIFACT" | sed -n 's/^melon-service-\([0-9][0-9.]*[0-9]\)-darwin-.*$/\1/p')"
  [ -n "$SERVER_VERSION" ] || { echo "error: can't read the version of $MELON_CORE_ARTIFACT"; exit 1; }
else
  SERVER_VERSION="${MELON_SERVER_VERSION:-$("$ROOT/tooling/melon-version.sh" --server)}"
fi
[[ "$SERVER_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: the Melon Server version must be MAJOR.MINOR.PATCH (got $SERVER_VERSION)"; exit 1; }

# ── Melon Cloud: official build or self-build (decided before compiling, so a misconfigured official build fails fast) ──
xml() { local s="${1//&/&amp;}"; s="${s//</&lt;}"; printf '%s' "${s//>/&gt;}"; }
CLOUD_PLIST=""
if [ "${MELON_OFFICIAL:-0}" = "1" ]; then
  die() { echo "error: official build: $*" >&2; exit 1; }
  [ -n "${MELON_CLOUD_URL:-}" ] || die "set MELON_CLOUD_URL (https://…)"
  [[ "$MELON_CLOUD_URL" =~ ^https://[^/]+/?$ ]] || die "MELON_CLOUD_URL must be an https origin (got $MELON_CLOUD_URL)"
  [ -n "${MELON_CLOUD_PUBKEY:-}" ] || die "set MELON_CLOUD_PUBKEY"
  [ "$(printf '%s' "$MELON_CLOUD_PUBKEY" | base64 -D 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
    || die "MELON_CLOUD_PUBKEY must be a base64 raw 32-byte Ed25519 key"
  BUILD_KEY="${MELON_CLOUD_BUILD_KEY:-}"
  [ -n "$BUILD_KEY" ] || die "set MELON_CLOUD_BUILD_KEY"
  [ "${#BUILD_KEY}" -ge 32 ] || die "the build key for $APP_VERSION is too short"
  CLOUD_PLIST+="  <key>MelonCloudURL</key><string>$(xml "${MELON_CLOUD_URL%/}")</string>"$'\n'
  CLOUD_PLIST+="  <key>MelonCloudPublicKey</key><string>$(xml "$MELON_CLOUD_PUBKEY")</string>"$'\n'
  CLOUD_PLIST+="  <key>MelonCloudBuildKey</key><string>$(xml "$BUILD_KEY")</string>"$'\n'
  # Updates: the app checks Melon Cloud for newer releases and only installs ones signed by this release key.
  if [ -n "${MELON_RELEASE_PUBKEY:-}" ]; then
    # base64url has no padding; base64 -D needs it (a 32-byte key is 43 chars + "=").
    [ "$(printf '%s=' "$MELON_RELEASE_PUBKEY" | tr '_-' '/+' | base64 -D 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
      || die "MELON_RELEASE_PUBKEY must be the base64url raw 32-byte Ed25519 release key "
    CLOUD_PLIST+="  <key>MelonReleasePublicKey</key><string>$(xml "$MELON_RELEASE_PUBKEY")</string>"$'\n'
  else
    echo "    note: no MELON_RELEASE_PUBKEY — this build won't update itself"
  fi
  echo "==> OFFICIAL build $APP_VERSION: Melon Cloud at ${MELON_CLOUD_URL%/} (build key for $APP_VERSION embedded)"
  [ -n "${MELON_RELEASE_IDENTITY:-}" ] || echo "    note: no MELON_RELEASE_IDENTITY — dev-signed (fine for testing, not for distribution)"
else
  if [ -n "${MELON_CLOUD_URL:-}${MELON_CLOUD_PUBKEY:-}${MELON_CLOUD_BUILD_KEY:-}" ]; then
    echo "==> self-build: ignoring MELON_CLOUD_* (set MELON_OFFICIAL=1 for an official build)"
  fi
  echo "==> self-build $APP_VERSION: Melon Cloud features (account, sync, announcements, relay) are off"
fi
# Google Safe Browsing (Settings ▸ Privacy) is offered only in a build that carries a Safe Browsing API key, from the
# builder's own Google Cloud project. Any build can have one; it lands only in the built app's Info.plist.
if [ -n "${MELON_SAFE_BROWSING_KEY:-}" ]; then
  CLOUD_PLIST+="  <key>MelonSafeBrowsingKey</key><string>$(xml "$MELON_SAFE_BROWSING_KEY")</string>"$'\n'
  echo "    Google Safe Browsing key embedded"
fi
# A release build ignores the development environment overrides (update feed and key, cloud, Core and engine paths). A
# test copy of one keeps them (macos/Sources/Melon/Support/ReleaseOverrides.swift); never one signed for distribution.
if [ "${MELON_TEST_OVERRIDES:-0}" = "1" ]; then
  [ -z "${MELON_RELEASE_IDENTITY:-}" ] || { echo "error: MELON_TEST_OVERRIDES is for test copies, not for a build signed for distribution" >&2; exit 1; }
  CLOUD_PLIST+="  <key>MelonTestOverrides</key><true/>"$'\n'
  echo "    test copy: environment overrides stay on"
fi

echo "==> swift build ($CONFIG)"
( cd macos && swift build -c "$CONFIG" ${SWIFT_ARCH[@]+"${SWIFT_ARCH[@]}"} )
BIN="$(cd macos && swift build -c "$CONFIG" ${SWIFT_ARCH[@]+"${SWIFT_ARCH[@]}"} --show-bin-path)/Melon"
[ -x "$BIN" ] || { echo "build produced no Melon binary at $BIN"; exit 1; }

echo "==> assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
cp "$BIN" "$APP/Contents/MacOS/Melon"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$APP/Contents/Resources/"
# The read-only AppleScript dictionary (NSAppleScriptEnabled + OSAScriptingDefinition in Info.plist below).
cp "$ROOT/macos/Melon.sdef" "$APP/Contents/Resources/"
# The site's typefaces (Instrument Serif, Inter; OFL), registered at launch for the first-run guide.
cp -R "$ROOT/assets/fonts" "$APP/Contents/Resources/Fonts"

# Add an LC_RPATH to the embedded Frameworks dir so @rpath-linked dylibs (the engine framework's
# install_name is @rpath/Melon.framework/Versions/C/Melon) resolve from the app bundle. The shell
# dlopens the framework by absolute path too, but this keeps @rpath references inside the framework
# and its helpers resolvable. (install_name_tool may warn if it already exists — harmless.)
install_name_tool -add_rpath "@executable_path/../Frameworks" "$APP/Contents/MacOS/Melon" 2>/dev/null || true

# App icon. Official builds wear the watermelon; a self-build wears the titanium melon, so the two are easy to tell apart.
# macOS 26+ shrinks any icon that isn't a full rounded square onto a grey plate, so the mark is laid on a background as an
# Icon Composer icon and compiled by actool into Assets.car (CFBundleIconName, used by macOS 26+) plus AppIcon.icns (the
# same composition, for macOS 13-15). Without actool it falls back to a plain .icns made from the mark with sips.
if [ "${MELON_OFFICIAL:-0}" = "1" ]; then
  LOGO="$ROOT/assets/melon-logo-soft3d-transparent.png"
  ICON_FILL='{"linear-gradient":["srgb:1.00000,1.00000,1.00000,1.00000","srgb:0.92000,0.94000,0.92000,1.00000"]}'
  ICON_SCALE=0.88; ICON_Y=-10
else
  LOGO="$ROOT/assets/melon-logo-titanium.png"
  ICON_FILL='{"solid":"srgb:0.85500,0.85400,0.86000,1.00000"}'   # the titanium artwork's own backdrop
  ICON_SCALE=0.90; ICON_Y=0
fi
if [ -f "$LOGO" ]; then
  ICONTMP="$(mktemp -d)"
  mkdir -p "$ICONTMP/AppIcon.icon/Assets" "$ICONTMP/out"
  cp "$LOGO" "$ICONTMP/AppIcon.icon/Assets/mark.png"
  cat > "$ICONTMP/AppIcon.icon/icon.json" <<ICONJSON
{"fill":$ICON_FILL,
 "groups":[{"layers":[{"glass":false,"image-name":"mark.png","name":"mark","position":{"scale":$ICON_SCALE,"translation-in-points":[0,$ICON_Y]}}],
   "shadow":{"kind":"neutral","opacity":0.5},"translucency":{"enabled":false,"value":0.5},"specular":false,"lighting":"individual"}],
 "supported-platforms":{"squares":["macOS"]}}
ICONJSON
  if xcrun actool --compile "$ICONTMP/out" --platform macosx --minimum-deployment-target 13.0 --app-icon AppIcon \
       --output-partial-info-plist "$ICONTMP/partial.plist" "$ICONTMP/AppIcon.icon" >/dev/null 2>&1 \
     && [ -f "$ICONTMP/out/Assets.car" ] && [ -f "$ICONTMP/out/AppIcon.icns" ]; then
    cp "$ICONTMP/out/Assets.car" "$ICONTMP/out/AppIcon.icns" "$APP/Contents/Resources/"
    echo "==> app icon: Assets.car + AppIcon.icns compiled from ${LOGO#$ROOT/}"
  else
    ICONSET="$ICONTMP/AppIcon.iconset"; mkdir -p "$ICONSET"
    for s in 16 32 128 256 512; do
      sips -z "$s" "$s"             "$LOGO" --out "$ICONSET/icon_${s}x${s}.png"     >/dev/null 2>&1
      sips -z "$((s*2))" "$((s*2))" "$LOGO" --out "$ICONSET/icon_${s}x${s}@2x.png"  >/dev/null 2>&1
    done
    if iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns" 2>/dev/null; then
      echo "==> app icon: actool unavailable; plain AppIcon.icns from ${LOGO#$ROOT/}"
    else
      echo "==> app icon: iconutil failed (skipping)"
    fi
  fi
  rm -rf "$ICONTMP"
  # The same mark for everything drawn inside the app (chrome:// page logos, About, Melon's own pages), so a build
  # never shows the other build's logo.
  sips -z 192 192 "$LOGO" --out "$APP/Contents/Resources/BrandLogo.png" >/dev/null 2>&1 \
    && echo "==> brand logo: BrandLogo.png from ${LOGO#$ROOT/}"
fi

# Melon Cloud keys (official builds only) and a Safe Browsing key (any build) were resolved above into CLOUD_PLIST.
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Melon</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleLocalizations</key>
  <array><string>en</string><string>fr</string><string>es</string><string>pt-BR</string><string>de</string><string>ru</string><string>zh-Hans</string><string>ja</string><string>ar</string></array>
  <key>CFBundleDisplayName</key><string>Melon</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>Melon</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIconName</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${APP_VERSION}</string>
  <key>CFBundleVersion</key><string>${BUNDLE_VERSION}</string>
  <key>MelonServerVersion</key><string>${SERVER_VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Copyright © 2026 The Melon Authors. Apache License 2.0.</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSAppleScriptEnabled</key><true/>
  <key>OSAScriptingDefinition</key><string>Melon.sdef</string>
  <key>NSSupportsAutomaticTermination</key><false/>
  <key>NSSupportsSuddenTermination</key><false/>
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
  <key>NSCameraUseContinuityCameraDeviceType</key><true/>
  <key>NSCameraUsageDescription</key><string>Melon needs camera access for video calls and sites you use it on.</string>
  <key>NSMicrophoneUsageDescription</key><string>Melon needs microphone access for calls, recording, and sites you use it on.</string>
  <key>NSContactsUsageDescription</key><string>Melon fills forms with your contact card when you choose AutoFill ▸ Contact.</string>
  <key>NSLocationUsageDescription</key><string>Once Melon has access, websites can ask you for your location.</string>
  <key>NSLocationWhenInUseUsageDescription</key><string>Once Melon has access, websites can ask you for your location.</string>
  <key>NSBluetoothAlwaysUsageDescription</key><string>Once Melon has access, websites can ask to connect to your Bluetooth devices.</string>
  <key>NSBluetoothPeripheralUsageDescription</key><string>Once Melon has access, websites can ask to connect to your Bluetooth devices.</string>
  <key>NSAudioCaptureUsageDescription</key><string>Once Melon has access, websites can ask to share your computer's sound with a screen share.</string>
  <key>NSLocalNetworkUsageDescription</key><string>Melon finds devices on your network to cast tabs to them and to reach your other computers, and lets commands in its terminals reach devices on your network.</string>
  <key>NSWebBrowserPublicKeyCredentialUsageDescription</key><string>Once Melon has access, websites can ask you to sign in with your passkeys.</string>
  <key>NSDesktopFolderUsageDescription</key><string>Melon opens the Desktop when a Space's folder, a download or a file you pick is there, and when your other devices use this Mac's files, terminals and agents.</string>
  <key>NSDocumentsFolderUsageDescription</key><string>Melon opens the Documents folder when a Space's folder or a file you pick is there, and when your other devices use this Mac's files, terminals and agents.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>Melon saves your downloads to the Downloads folder, and opens it when your other devices use this Mac's files, terminals and agents.</string>
  <key>NSRemovableVolumesUsageDescription</key><string>Melon opens external drives when a Space's folder, a download or a file you pick is there, and when your other devices use this Mac's files, terminals and agents.</string>
  <key>NSNetworkVolumesUsageDescription</key><string>Melon opens network drives when a Space's folder, a download or a file you pick is there, and when your other devices use this Mac's files, terminals and agents.</string>
  <!-- Scripts in Melon's terminals and agents (also run from another device) that use AppleScript are attributed to
       Melon; without this key macOS refuses them without asking (Settings ▸ Remote Access asks for System Events). -->
  <key>NSAppleEventsUsageDescription</key><string>Scripts and agents you run in Melon's terminals, here or from your other devices, can control this app once you allow it.</string>
  <!-- Declare the custom drag UTI so tab drag-and-drop (sidebar reorder) is recognized by the OS;
       an undeclared UTType(exportedAs:) makes SwiftUI drop type-matching silently fail. -->
  <key>UTExportedTypeDeclarations</key>
  <array>
    <dict>
      <key>UTTypeIdentifier</key><string>surf.melon.tab</string>
      <key>UTTypeDescription</key><string>Melon Tab</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
    <dict>
      <key>UTTypeIdentifier</key><string>surf.melon.space</string>
      <key>UTTypeDescription</key><string>Melon Space</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
    <dict>
      <key>UTTypeIdentifier</key><string>surf.melon.splitgroup</string>
      <key>UTTypeDescription</key><string>Melon Split View</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
    <dict>
      <key>UTTypeIdentifier</key><string>surf.melon.folder</string>
      <key>UTTypeDescription</key><string>Melon Folder</string>
      <key>UTTypeConformsTo</key><array><string>public.data</string></array>
      <key>UTTypeTagSpecification</key><dict/>
    </dict>
  </array>
</dict></plist>
PLIST

node "$ROOT/tooling/l10n-plist.mjs" "$APP"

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
  # (Unused since engine patch 0027, which posts every web notification from the app itself.)
  # Chromium shows web notifications that stay until clicked (requireInteraction, progress) from an "(Alerts)" helper
  # whose Info.plist asks macOS for the alert style, as Chrome's does. It's the default helper under that name, wearing
  # Melon's name and icon (macOS shows them on the notification).
  HELPERS="$APP/Contents/Frameworks/Melon.framework/Versions/C/Helpers"
  if [ -d "$HELPERS/Melon Helper.app" ] && [ ! -d "$HELPERS/Melon Helper (Alerts).app" ]; then
    ALERTS="$HELPERS/Melon Helper (Alerts).app"
    cp -R "$HELPERS/Melon Helper.app" "$ALERTS"
    mv "$ALERTS/Contents/MacOS/Melon Helper" "$ALERTS/Contents/MacOS/Melon Helper (Alerts)"
    PB=/usr/libexec/PlistBuddy
    $PB -c "Set :CFBundleExecutable Melon Helper (Alerts)" \
        -c "Set :CFBundleIdentifier surf.melon.browser.framework.AlertNotificationService" \
        -c "Set :CFBundleName Melon" -c "Set :CFBundleDisplayName Melon" \
        -c "Add :NSUserNotificationAlertStyle string alert" \
        -c "Add :CFBundleIconFile string AppIcon" -c "Add :CFBundleIconName string AppIcon" "$ALERTS/Contents/Info.plist"
    mkdir -p "$ALERTS/Contents/Resources"
    for f in AppIcon.icns Assets.car; do
      [ -f "$APP/Contents/Resources/$f" ] && cp "$APP/Contents/Resources/$f" "$ALERTS/Contents/Resources/"
    done
  fi
else
  echo "==> engine framework not embedded (missing $ENGINE_FW or MELON_NO_ENGINE=1) — WKWebView fallback."
fi

# ── Bundle the Core + web tools (official builds, or MELON_BUNDLE_CORE=1) ───────────────────────────────────────
# A dev build runs the repo's core/dist with the system Node. A distributed app can't: it carries a self-contained
# melon-service runtime (official Node + the Core + its native addons, from tooling/package-core.mjs) in
# Resources/melon-service and the built web tools in Resources/webapp. Pass MELON_CORE_ARTIFACT=<melon-service-…-darwin-*-node.tar.gz>
# to embed an artifact that is already built (the release script does), otherwise one is built for this Mac. The app's Core
# stays on Node (--runtime node: node-pty terminals, OpenSSL's ChaCha20 for every remote session, CoreProcess.swift runs
# node app/dist/index.js); the single Bun binary is for Melon Server hosts.
BUNDLED_CORE=0
if [ "${MELON_BUNDLE_CORE:-${MELON_OFFICIAL:-0}}" = "1" ]; then
  ART="${MELON_CORE_ARTIFACT:-}"
  if [ -z "$ART" ]; then
    echo "==> packaging melon-service $SERVER_VERSION for this Mac"
    PACK_OUT="$(mktemp -d)"
    MELON_CORE_VERSION="$SERVER_VERSION" node "$ROOT/tooling/package-core.mjs" --runtime node --os darwin --arch "$MELON_ARCH" --out "$PACK_OUT" >/dev/null
    ART="$(ls "$PACK_OUT"/melon-service-*-darwin-*.tar.gz | head -1)"
  fi
  [ -f "$ART" ] || { echo "error: no melon-service artifact at $ART"; exit 1; }
  [ -f "$ROOT/apps/browser-chrome/dist/index.html" ] || { echo "error: build the web tools first (cd apps/browser-chrome && npm run build)"; exit 1; }
  echo "==> bundling $(basename "$ART") + web tools"
  mkdir -p "$APP/Contents/Resources/melon-service"
  tar -xzf "$ART" -C "$APP/Contents/Resources/melon-service" --strip-components=1
  [ -x "$APP/Contents/Resources/melon-service/node/bin/node" ] || { echo "error: $(basename "$ART") isn't a Node build (the app bundles melon-service-…-darwin-<arch>-node.tar.gz)"; exit 1; }
  # The MCP stdio bridge (docs/AGENT-SESSIONS.md §14.1): Settings ▸ Agents shows it for `claude mcp add` / Codex's config.toml,
  # and Melon's own Codex sessions run it. An artifact built before it existed still works, without MCP for those.
  [ -x "$APP/Contents/Resources/melon-service/bin/melon-mcp" ] || echo "warning: $(basename "$ART") has no bin/melon-mcp (rebuild it with tooling/package-core.mjs): MCP clients can't connect to this build"
  # cloudflared ships with the app (tooling/fetch-cloudflared.mjs): a Mac that can't reach github.com still publishes its tunnel.
  case "$(basename "$ART")" in *-darwin-arm64*) CF_ARCH=arm64 ;; *) CF_ARCH=x64 ;; esac
  node "$ROOT/tooling/fetch-cloudflared.mjs" "darwin-$CF_ARCH" "$APP/Contents/Resources/melon-service"
  cp -R "$ROOT/apps/browser-chrome/dist" "$APP/Contents/Resources/webapp"
  find "$APP/Contents/Resources" -name '._*' -delete
  BUNDLED_CORE=1
fi

# ── Code-sign ─────────────────────────────────────────────────────────────────────────────────
# DEV (default): a STABLE self-signed identity ("Melon Dev", from tooling/setup-signing.sh) so the app's
# designated requirement is constant across rebuilds → macOS/TCC keeps granted permissions (accept disk
# access etc. ONCE). Falls back to ad-hoc ("-") if not set up.
#
# RELEASE: set MELON_RELEASE_IDENTITY="Developer ID Application: <You> (TEAMID)" to sign with the hardened
# runtime + the browser entitlements (tooling/melon.entitlements). The web-browser entitlement is MANAGED and
# needs a provisioning profile that grants it (see docs/PASSKEYS.md).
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
  for h in "Melon Helper" "Melon Helper (Renderer)" "Melon Helper (GPU)" "Melon Helper (Alerts)"; do
    [ -d "$V/Helpers/$h.app" ] || continue
    if [ "$RELEASE" = "1" ]; then
      ent="$ENT_HELPER"
      case "$h" in *"(Renderer)"|*"(GPU)") ent="$ROOT/tooling/melon.helper.renderer.entitlements";; esac
      # The Alerts helper only hands notifications to macOS: no compiler and no outside library, so no exemptions.
      case "$h" in
        *"(Alerts)") codesign --force "${RT[@]}" --sign "$SIGN_ID" "$V/Helpers/$h.app" ;;
        *) codesign --force "${RT[@]}" --entitlements "$ent" --sign "$SIGN_ID" "$V/Helpers/$h.app" ;;
      esac
    else
      codesign --force --sign "$SIGN_ID" --timestamp=none "$V/Helpers/$h.app" 2>/dev/null || true
    fi
  done
  [ -f "$V/Helpers/chrome_crashpad_handler" ] && codesign --force "${RT[@]}" --sign "$SIGN_ID" "$V/Helpers/chrome_crashpad_handler" 2>/dev/null || true
  for lib in "$V/Libraries/"*.dylib; do [ -f "$lib" ] && codesign --force "${RT[@]}" --sign "$SIGN_ID" "$lib" 2>/dev/null || true; done
  codesign --force "${RT[@]}" --sign "$SIGN_ID" "$FW" 2>/dev/null || true
fi
if [ "$BUNDLED_CORE" = "1" ]; then
  # Every Mach-O in the bundled runtime (node, the .node addons, ripgrep, spawn-helper) is signed with the app's identity.
  # Node needs JIT under the hardened runtime and loads addons, so it gets the runtime entitlements.
  echo "==> signing the bundled Core runtime"
  ENT_NODE="$ROOT/tooling/melon.node.entitlements"
  while IFS= read -r -d '' f; do
    if file -b "$f" | grep -q 'Mach-O'; then
      if [ "$RELEASE" = "1" ]; then codesign --force "${RT[@]}" --entitlements "$ENT_NODE" --sign "$SIGN_ID" "$f"
      else codesign --force --sign "$SIGN_ID" --timestamp=none "$f" 2>/dev/null || true; fi
    fi
  done < <(find "$APP/Contents/Resources/melon-service" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' \) -print0)
fi
if [ "$RELEASE" = "1" ]; then
  # A managed (com.apple.developer.*) entitlement without a provisioning profile that grants it gets the app killed
  # at launch. Embed MELON_PROVISIONING_PROFILE (default ~/.melon-release/Melon.provisionprofile) when there is one;
  # otherwise sign without the managed keys.
  PROFILE="${MELON_PROVISIONING_PROFILE:-$HOME/.melon-release/Melon.provisionprofile}"
  if [ -f "$PROFILE" ]; then
    # Like Arc and Chrome: a "Developer ID" profile for this App ID that grants the web-browser entitlement, plus the
    # application and team identifiers it is checked against.
    PROF_PLIST="$(mktemp -t melon-prof).plist"
    security cms -D -i "$PROFILE" > "$PROF_PLIST" 2>/dev/null || { echo "ERROR: $PROFILE is not a provisioning profile" >&2; exit 1; }
    TEAM=$(/usr/libexec/PlistBuddy -c "Print :TeamIdentifier:0" "$PROF_PLIST")
    PROF_APPID=$(/usr/libexec/PlistBuddy -c "Print :Entitlements:com.apple.application-identifier" "$PROF_PLIST" 2>/dev/null)
    [ "$PROF_APPID" = "$TEAM.$BUNDLE_ID" ] || { echo "ERROR: $PROFILE is for '$PROF_APPID', not $TEAM.$BUNDLE_ID" >&2; exit 1; }
    case "$SIGN_ID" in *"($TEAM)"*) ;; *) echo "ERROR: $PROFILE belongs to team $TEAM but signing with '$SIGN_ID'" >&2; exit 1;; esac
    [ "$(/usr/libexec/PlistBuddy -c "Print :Entitlements:com.apple.developer.web-browser.public-key-credential" "$PROF_PLIST" 2>/dev/null)" = "true" ] \
      || { echo "ERROR: $PROFILE doesn't grant com.apple.developer.web-browser.public-key-credential (enable it on the App ID, then regenerate the profile)" >&2; exit 1; }
    cp "$PROFILE" "$APP/Contents/embedded.provisionprofile"
    ENT_PROF="$(mktemp -t melon-ent).plist"
    cp "$ENT_MAIN" "$ENT_PROF"
    /usr/libexec/PlistBuddy -c "Add :com.apple.application-identifier string $TEAM.$BUNDLE_ID" "$ENT_PROF"
    /usr/libexec/PlistBuddy -c "Add :com.apple.developer.team-identifier string $TEAM" "$ENT_PROF"
    # With Keychain Sharing on the App ID the profile allows "<team>.*": claim the groups the engine builds from its
    # BRANDING bundle + team ids (Touch ID passkeys, device-bound session keys, secure payment confirmation).
    if /usr/libexec/PlistBuddy -c "Print :Entitlements:keychain-access-groups" "$PROF_PLIST" >/dev/null 2>&1; then
      /usr/libexec/PlistBuddy -c "Add :keychain-access-groups array" "$ENT_PROF"
      for g in webauthn unexportable-keys secure-payment-confirmation; do
        /usr/libexec/PlistBuddy -c "Add :keychain-access-groups: string $TEAM.$BUNDLE_ID.$g" "$ENT_PROF"
      done
      echo "    keychain groups: $TEAM.$BUNDLE_ID.{webauthn,unexportable-keys,secure-payment-confirmation}"
    fi
    ENT_MAIN="$ENT_PROF"
    echo "    provisioning profile: $(/usr/libexec/PlistBuddy -c 'Print :Name' "$PROF_PLIST") — iCloud Passwords enabled"
  else
    ENT_STRIPPED="$(mktemp -t melon-ent).plist"
    cp "$ENT_MAIN" "$ENT_STRIPPED"
    for k in $(/usr/libexec/PlistBuddy -c Print "$ENT_MAIN" | sed -n 's/^ *\(com\.apple\.developer\.[^ ]*\) = .*/\1/p'); do
      /usr/libexec/PlistBuddy -c "Delete :$k" "$ENT_STRIPPED"
    done
    ENT_MAIN="$ENT_STRIPPED"
    echo "    note: no provisioning profile at $PROFILE — managed entitlements dropped (iCloud Passwords stays unavailable)"
  fi
  # Sign inside-out (no --deep, which Apple discourages + would push the main entitlements onto helpers).
  codesign --force "${RT[@]}" --entitlements "$ENT_MAIN" --sign "$SIGN_ID" "$APP/Contents/MacOS/Melon"
  codesign --force "${RT[@]}" --entitlements "$ENT_MAIN" --sign "$SIGN_ID" "$APP"
  echo "    Next: xcrun notarytool submit + xcrun stapler staple \"$APP\""
else
  # DEV: --deep re-signs the SwiftPM binary + nested resources with the same id (no entitlements).
  codesign --force --deep --sign "$SIGN_ID" "$APP" >/dev/null 2>&1 || echo "   (codesign skipped)"
fi

echo "==> built $APP  version $APP_VERSION, Melon Server $SERVER_VERSION  (engine embedded: $EMBEDDED_ENGINE, Core bundled: $BUNDLED_CORE)"
echo "    Launch:  open \"$APP\"   (or ./tooling/run-melon.sh to also start the Core)"
echo "    Engine:  set MELON_FORCE_ENGINE=1 to REQUIRE the Chromium engine (fail loudly if absent)."
