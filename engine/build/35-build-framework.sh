#!/usr/bin/env bash
# Build the embeddable Melon.framework (PLAN.md §15, §16) — the Chromium engine the native
# Swift/AppKit shell loads (macos/.../EngineBridge.swift looks up `MelonEngine` inside it, and
# EngineContentView looks for engine/build/out/Melon.framework).
#
# Two phases, both resumable (ninja continues where it left off):
#   * --check  : compile ONLY the embedding source_set (melon/embedder:melon_embedder). Fast;
#                surfaces compile errors in the embedding code without the multi-hour link.
#   * (default): build the full mac_framework_bundle //melon/embedder:Melon (links the whole
#                browser + //extensions stack — HOURS), then copy it to engine/build/out/.
#
# Prereqs: ./build/20-apply.sh (MELON_INTEGRATE=1, so the overlay + patch 0003 are in the tree)
# and ./build/25-configure.sh (gn gen) must have run. A standard ninja is required (the pyenv
# jobserver-pipe ninja no-ops — see _common.sh); we prefer Homebrew's.
set -euxo pipefail
cd "$(dirname "$0")/.."
source ./build/_common.sh

[ -f "$OUT/build.ninja" ] || { echo "Not configured (no build.ninja) — run ./build/25-configure.sh first."; exit 1; }

# Keep the in-tree embedder sources in sync with the overlay, and TOUCH them so ninja rebuilds.
# rsync -a preserves source mtimes; if the overlay file's mtime is older than the prior .o, ninja
# would (wrongly) skip recompiling it. We rsync (checksum) then bump mtimes to now so any content
# change is always picked up. (This is the same overlay 20-apply.sh rsyncs, scoped to the embedder.)
if [ -d "$ENGINE/overlay/melon/embedder" ] && command -v rsync >/dev/null; then
  rsync -a --checksum "$ENGINE/overlay/melon/embedder/" "$SRC/melon/embedder/"
  touch -m "$SRC"/melon/embedder/*.mm "$SRC"/melon/embedder/*.h "$SRC"/melon/embedder/*.cc 2>/dev/null || true
fi

# Pick a STANDARD ninja (Homebrew), not the depot_tools/pyenv jobserver-pipe variant.
NINJA="$(command -v ninja)"
for cand in "$(brew --prefix 2>/dev/null)/bin/ninja" /opt/homebrew/bin/ninja /usr/local/bin/ninja; do
  if [ -x "$cand" ] && ! "$cand" --version 2>/dev/null | grep -q "jobserver-pipe"; then NINJA="$cand"; break; fi
done
echo "Using ninja: $NINJA ($($NINJA --version 2>/dev/null))"

cd "$SRC"

if [ "${1:-}" = "--check" ]; then
  echo "==> Compile-checking the Melon embedding source_set (no full link)…"
  # Every overlay translation unit (listed explicitly: the source_set's own stamp would also pull the link deps).
  OBJS=""
  for f in melon_engine.mm melon_main_delegate.mm melon_device_chooser.mm melon_content_browser_client.cc \
           melon_stub_browser_window.cc melon_url_loader_factory.cc melon_content_client.cc \
           melon_content_renderer_client.cc melon_autofill_ui.mm melon_webapps.mm melon_blocklist.cc; do
    OBJS="$OBJS obj/melon/embedder/melon_embedder/${f%.*}.o"
  done
  # -k 0: keep going so every overlay compile error shows in one pass (they hide behind the first failing TU).
  "$NINJA" -C out/Default -k 0 $OBJS
  echo "==> melon_embedder compiles. Re-run without --check for the full framework link."
  exit 0
fi

RENDER_TEST=0
if [ "${1:-}" = "--render-test" ]; then RENDER_TEST=1; fi

echo "==> Building Melon.framework + child-process helpers (full link — this takes HOURS)…"
"$NINJA" -C out/Default melon/embedder:Melon melon/embedder:melon_helper_app_default \
         melon/embedder:melon_helper_app_renderer melon/embedder:melon_helper_app_gpu
if [ "$RENDER_TEST" = "1" ]; then
  "$NINJA" -C out/Default melon/embedder:melon_render_test
fi

# ── Populate the framework Resources/ + Libraries/ from the already-built Chromium framework ──
# These generic Chromium runtime artifacts (paks, locales, icudtl.dat, v8 snapshot, ANGLE +
# SwiftShader dylibs) are byte-identical to the prior full Chromium build's; copying them avoids
# re-plumbing chrome's restricted-visibility bundle_data into the Melon overlay. See BUILD.gn.
CHROME_FW="$OUT/Chromium Framework.framework/Versions/Current"
MELON_FW="$OUT/Melon.framework/Versions/C"
if [ -d "$CHROME_FW/Resources" ]; then
  echo "==> Copying Resources/ (paks, locales, icudtl.dat, v8 snapshot) into Melon.framework…"
  mkdir -p "$MELON_FW/Resources"
  # Copy every pak (root + 100/200 percent), icu data, and v8 snapshot, plus all locale .lproj.
  cp -R "$CHROME_FW/Resources/"*.pak "$MELON_FW/Resources/" 2>/dev/null || true
  cp -R "$CHROME_FW/Resources/icudtl.dat" "$MELON_FW/Resources/" 2>/dev/null || true
  cp -R "$CHROME_FW/Resources/"*.bin "$MELON_FW/Resources/" 2>/dev/null || true
  # Locale paks (hundreds of <lang>.lproj/locale.pak).
  ( cd "$CHROME_FW/Resources" && find . -name '*.lproj' -type d -print0 \
      | xargs -0 -I{} cp -R "{}" "$MELON_FW/Resources/" ) 2>/dev/null || true
fi
if [ -d "$CHROME_FW/Libraries" ]; then
  echo "==> Copying Libraries/ (ANGLE + SwiftShader dylibs) into Melon.framework…"
  mkdir -p "$MELON_FW/Libraries"
  cp -R "$CHROME_FW/Libraries/"* "$MELON_FW/Libraries/" 2>/dev/null || true
fi
# Crashpad handler: the browser process starts it from <framework>/Helpers/chrome_crashpad_handler
# (components/crash/core/app/crashpad_mac.mm). It's a generic binary; copy it next to the Melon
# helper apps (which GN already placed in Helpers/).
if [ -f "$CHROME_FW/Helpers/chrome_crashpad_handler" ]; then
  echo "==> Copying chrome_crashpad_handler into Melon.framework/Helpers…"
  cp "$CHROME_FW/Helpers/chrome_crashpad_handler" "$MELON_FW/Helpers/" 2>/dev/null || true
fi

echo "==> Melon.framework contents:"
ls -la "$MELON_FW"
echo "    Resources paks:"; ls "$MELON_FW/Resources/"*.pak "$MELON_FW/Resources/icudtl.dat" 2>/dev/null
echo "    Helpers:"; ls "$MELON_FW/Helpers/" 2>/dev/null

# Stage the built framework where the Swift shell looks for it.
DEST="$ENGINE/build/out"
mkdir -p "$DEST"
rm -rf "$DEST/Melon.framework"
# -R preserves the framework's Versions/Current symlink structure.
cp -R "$OUT/Melon.framework" "$DEST/Melon.framework"
echo "==> Built + staged $DEST/Melon.framework"
echo "    The Swift shell (EngineContentView) will load it; run with MELON_FORCE_ENGINE=1 to require it."

if [ "$RENDER_TEST" = "1" ]; then
  echo ""
  echo "==> Assembling Melon Render Test.app (proper bundle — required for the Mach-port"
  echo "    rendezvous between the browser process and its renderer/GPU/network children)…"
  URL="${MELON_RENDER_URL:-https://example.com}"
  OUTPNG="${MELON_RENDER_OUT:-/tmp/melon-engine-render.png}"
  rm -f "$OUTPNG"

  APP="$OUT/Melon Render Test.app"
  rm -rf "$APP"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks"
  cp "$OUT/melon_render_test" "$APP/Contents/MacOS/melon_render_test"
  cp "$SRC/melon/embedder/render-test-Info.plist" "$APP/Contents/Info.plist"
  # Embed the framework (with its Helpers/Resources/Libraries) under Contents/Frameworks so the
  # child helpers resolve the OUTER app bundle (-> a consistent base bundle id for rendezvous).
  cp -R "$OUT/Melon.framework" "$APP/Contents/Frameworks/Melon.framework"

  # Ad-hoc code-sign everything inside-out, identical authority, so the children pass the parent's
  # MachPortRendezvous lookup (macOS gates it on signing). Helpers first, then dylibs, then the
  # framework, then the app.
  FW="$APP/Contents/Frameworks/Melon.framework"
  for h in "Melon Helper" "Melon Helper (Renderer)" "Melon Helper (GPU)"; do
    codesign --force --sign - --timestamp=none "$FW/Versions/C/Helpers/$h.app" 2>/dev/null || true
  done
  codesign --force --sign - "$FW/Versions/C/Helpers/chrome_crashpad_handler" 2>/dev/null || true
  for lib in "$FW/Versions/C/Libraries/"*.dylib; do codesign --force --sign - "$lib" 2>/dev/null || true; done
  codesign --force --sign - "$FW" 2>/dev/null || true
  codesign --force --sign - "$APP" 2>/dev/null || true

  echo "==> Running $APP …"
  # MELON_CTXMENU_AUTOCANCEL: the harness synthesizes a right-click to exercise the live context
  # menu; this makes the engine auto-dismiss the modal popup so the harness doesn't hang.
  # MELON_USER_DATA_DIR: give the harness an ISOLATED profile dir so it never collides (Chromium
  # ProcessSingleton hands off + exits) with a running production Melon.app on the default dir, and
  # so the persisted-unpacked-extensions list doesn't leak into the user's real profile.
  HARNESS_UDD="${MELON_USER_DATA_DIR:-/tmp/melon-render-test-profile}"
  rm -rf "$HARNESS_UDD"
  # The harness loads a real MV3 unpacked extension (/tmp/melon-test-ext: a <all_urls> content script
  # that injects a green "Melon extension is running" banner), navigates the page, and snapshots it —
  # so this run also PROVES extension content scripts execute in the engine.
  EXT_OUT="${MELON_EXT_OUT:-/tmp/melon-ext-engine-test.png}"
  RT_LOG="$(mktemp -t melon-render-test.XXXXXX.log)"
  MELON_CTXMENU_AUTOCANCEL=1 MELON_USER_DATA_DIR="$HARNESS_UDD" MELON_EXT_OUT="$EXT_OUT" \
    "$APP/Contents/MacOS/melon_render_test" "$URL" "$OUTPNG" 2>&1 \
    | tee "$RT_LOG" | grep -ivE "shared_memory_switch|mach_port_rendezvous" || true
  if [ -f "$OUTPNG" ]; then
    echo "==> RENDER TEST: screenshot at $OUTPNG ($(wc -c < "$OUTPNG") bytes)"
  else
    echo "==> RENDER TEST: NO screenshot produced — see logs above."
  fi
  # Assert the extension content script actually RAN (DOM-level check from the harness) + the proof PNG.
  if grep -q "EXT_BANNER_PRESENT" "$RT_LOG"; then
    echo "==> EXTENSION TEST: ✅ content script RAN on the page (EXT_BANNER_PRESENT). Proof PNG: $EXT_OUT"
  else
    echo "==> EXTENSION TEST: ⚠️  content script did NOT run (no EXT_BANNER_PRESENT) — see logs above + $EXT_OUT"
  fi

  # ── runJavaScript returns REAL values (not nil) — Mode-B fix verification (item 2) ──
  if grep -q 'JS_EVAL_ARITHMETIC = 5' "$RT_LOG"; then
    echo "==> RUNJS TEST: ✅ runJavaScript(2+3) returned 5 (real value, not nil)."
  else
    echo "==> RUNJS TEST: ⚠️  runJavaScript(2+3) did NOT return 5 — see JS_EVAL_ARITHMETIC above."
  fi
  if grep -qE 'JS_EVAL_TITLE = "[^"]+"' "$RT_LOG"; then
    echo "==> RUNJS TEST: ✅ runJavaScript(document.title) returned the page title (not nil):"
    grep 'JS_EVAL_TITLE' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> RUNJS TEST: ⚠️  runJavaScript(document.title) returned nil/empty — see JS_EVAL_TITLE above."
  fi

  # ── favicon now rides in the chrome-state dict (item 1) ──
  if grep -q 'FAVICON_IN_STATE = YES' "$RT_LOG"; then
    echo "==> FAVICON TEST: ✅ favicon present in the state dict:"
    grep 'FAVICON_IN_STATE' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> FAVICON TEST: ⚠️  no favicon arrived in the state dict (FAVICON_IN_STATE) — see logs."
  fi

  # ── KEY-EQUIVALENT crash fix: key events over the web view no longer hit the AppController CHECK ──
  # The harness reproduces the Mode-B condition (a non-AppController NSApp.delegate) and synthesizes
  # Cmd+A/Cmd+C/Cmd+F + arrow key-equivalents to the RenderWidgetHostViewCocoa, the exact path that
  # used to crash via +[AppController sharedController]. Surviving + reaching KEYEQ_CRASH_CHECK_OK is
  # the proof (a crash would abort the harness before it could log that or write the screenshot).
  if grep -q 'KEYEQ_CRASH_CHECK_OK' "$RT_LOG" && \
     grep -q 'all key-equivalents dispatched WITHOUT a' "$RT_LOG"; then
    echo "==> KEY-EVENT TEST: ✅ Cmd+A/Cmd+C/Cmd+F + arrows synthesized to the web view with a"
    echo "    foreign (Mode-B) NSApp.delegate — NO crash (AppController key-equivalent hook neutralized)."
  else
    echo "==> KEY-EVENT TEST: ⚠️  key-equivalent crash check did not complete — see KEYEQ_CRASH_CHECK logs."
  fi
  # Confirm the neutralization actually ran during bring-up.
  if grep -q 'neutralized AppController NSMenu key-equivalent hook' "$RT_LOG"; then
    echo "==> KEY-EVENT TEST: ✅ AppController NSMenu key-equivalent hook was neutralized at bring-up."
  fi

  # ── TERMINATE crash fix (the SECOND AppController crash): Quit / chrome::AttemptExit no longer ──
  # crash through +[AppController sharedController] when a foreign (Mode-B) delegate owns NSApp.
  # The harness reproduces the Mode-B delegate and drives -[BrowserCrApplication terminate:] (the
  # exact selector Cmd+Q / Quit route to); surviving + logging TERMINATE_CRASH_CHECK_OK is the proof.
  if grep -q 'TERMINATE_CRASH_CHECK_OK' "$RT_LOG"; then
    echo "==> TERMINATE TEST: ✅ -[BrowserCrApplication terminate:] under a foreign (Mode-B) delegate"
    echo "    did NOT crash (swizzle routes to standard NSApplication terminate; Quit works)."
  else
    echo "==> TERMINATE TEST: ⚠️  terminate crash check did not complete — see TERMINATE_CRASH_CHECK logs."
  fi
  # Confirm the terminate swizzle + process keep-alive actually installed at bring-up.
  if grep -q 'swizzled -\[BrowserCrApplication terminate:\]' "$RT_LOG"; then
    echo "==> TERMINATE TEST: ✅ -[BrowserCrApplication terminate:] was swizzled at bring-up."
  fi
  if grep -q 'installed process-lifetime ScopedKeepAlive' "$RT_LOG"; then
    echo "==> TERMINATE TEST: ✅ process-lifetime ScopedKeepAlive(BROWSER) installed at bring-up."
  fi

  # ── INSPECT ELEMENT no longer terminates / crashes the app (the headline second-crash trigger) ──
  # The harness opens Inspect Element's undocked DevTools under a foreign (Mode-B) delegate, then
  # pumps the run loop so any DevTools-open-posted chrome::AttemptExit → [NSApp terminate:] would
  # fire (and pre-fix SIGTRAP). Reaching INSPECT_NO_TERMINATE_OK proves Inspect opened DevTools
  # without quitting/crashing.
  if grep -q 'INSPECT_NO_TERMINATE_OK' "$RT_LOG"; then
    echo "==> INSPECT TEST: ✅ Inspect Element opened DevTools WITHOUT posting a terminate / crashing"
    echo "    (app still alive after pumping the run loop under a Mode-B delegate)."
  else
    echo "==> INSPECT TEST: ⚠️  Inspect-Element no-terminate check did not complete — see INSPECT_NO_TERMINATE logs."
  fi

  # ── DEVTOOLS ELEMENTS DOM populates (Task 1): the front-end attaches its session to the tab target ──
  # so the Elements tree gets the page DOM (vs. the old empty-DOM bug). The harness opens Inspect
  # Element via the canonical DevToolsWindow::InspectElement, pumps the run loop, and logs DEVTOOLS_DOM
  # with the tab-target agent attach state + that a DevToolsWindow exists. tab_agent_attached=YES is
  # the proof the DOM session is live.
  if grep -q 'DEVTOOLS_DOM .*tab_agent_attached=YES' "$RT_LOG"; then
    echo "==> DEVTOOLS DOM TEST: ✅ DevTools front-end attached its session to the inspected page"
    echo "    (tab_agent_attached=YES) — the Elements DOM tree is being populated:"
    grep 'DEVTOOLS_DOM' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> DEVTOOLS DOM TEST: ⚠️  DevTools session did not attach (DOM may be empty) — see DEVTOOLS_DOM:"
    grep 'DEVTOOLS_DOM' "$RT_LOG" | head -1 | sed 's/^/      /' || true
  fi

  # ── DOCKED DEVTOOLS (TASK 2): a Melon-hosted DevTools front-end NSView, no chrome Browser ──
  # makeDevToolsViewForInspectedView:dockSide: creates a self-owned devtools:// front-end WebContents
  # wired (via DevToolsUIBindings) to the inspected page's tab agent host and returns its NSView for
  # the Swift split. The engine logs "DEVTOOLS_DOCK created … tab_agent_attached=YES" when the
  # front-end's session attaches. tab_agent_attached=YES is the proof the docked front-end is live.
  if grep -q 'DEVTOOLS_DOCK created .*tab_agent_attached=YES' "$RT_LOG"; then
    echo "==> DEVTOOLS DOCK TEST: ✅ docked DevTools front-end created + attached to the inspected page"
    echo "    (Mode B, no chrome Browser — Melon hosts the front-end NSView in its split):"
    grep 'DEVTOOLS_DOCK created' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> DEVTOOLS DOCK TEST: ⚠️  docked DevTools front-end not proven — see DEVTOOLS_DOCK logs:"
    grep -E 'DEVTOOLS_DOCK' "$RT_LOG" | head -4 | sed 's/^/      /' || true
  fi

  # ── PRINT TO PDF (Task 2): the new -printToPDF:completionHandler: produces non-empty PDF bytes ──
  # for the loaded page. The engine logs "PRINT_PDF <bytes>"; the harness writes the PDF and logs
  # PRINT_PDF_OK with the %PDF header check. A non-empty byte count + %PDF header is the proof.
  if grep -q 'PRINT_PDF_OK' "$RT_LOG"; then
    echo "==> PRINT TEST: ✅ printToPDF produced a non-empty PDF for the loaded page:"
    grep -E 'PRINT_PDF_OK|PRINT_PDF [0-9]' "$RT_LOG" | head -2 | sed 's/^/      /'
  else
    echo "==> PRINT TEST: ⚠️  printToPDF did not produce a PDF — see PRINT_PDF logs:"
    grep -E 'PRINT_PDF' "$RT_LOG" | head -3 | sed 's/^/      /' || true
  fi

  # ── extension action onClicked dispatch ran (item 3) ──
  if grep -q 'dispatched onClicked (tabId=' "$RT_LOG"; then
    echo "==> ACTION-CLICK TEST: ✅ no-popup onClicked dispatched with a real tab id:"
    grep 'dispatched onClicked' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> ACTION-CLICK TEST: ⚠️  onClicked was not dispatched — see performExtensionAction logs."
  fi

  # ── PER-SPACE PROFILE ISOLATION (PLAN.md §1.2): two Spaces -> two distinct Chromium profiles ──
  # The harness resolves "default", "spaceA", "spaceB" and "incognito" via -profileInfoForIdForTest:
  # and logs PROFILE_ISOLATION (the four paths + OTR flag) + PROFILE_ISOLATION_OK when spaceA/spaceB
  # are DISTINCT from each other and from default, default resolves, incognito is OTR, and re-resolving
  # spaceA is stable. The two distinct profile paths are the evidence of cookie/storage isolation.
  if grep -q 'PROFILE_ISOLATION_OK' "$RT_LOG"; then
    echo "==> PROFILE ISOLATION TEST: ✅ per-Space profiles isolate (spaceA≠spaceB≠default, incognito OTR):"
    grep 'PROFILE_ISOLATION ' "$RT_LOG" | head -1 | sed 's/^/      /'
  else
    echo "==> PROFILE ISOLATION TEST: ⚠️  isolation not proven — see PROFILE_ISOLATION logs:"
    grep 'PROFILE_ISOLATION' "$RT_LOG" | head -4 | sed 's/^/      /' || true
  fi

  # ── PROFILE-DESTRUCTION CRASH GUARD (TASK 1): ScopedProfileKeepAlive prevents the destroyer ──
  # The harness creates + destroys WebContents across spaceA/spaceB/incognito and pumps PAST
  # ProfileDestroyer's 1s timeout. With the per-profile ScopedProfileKeepAlive held in profileForId:,
  # the profiles survive and the process does NOT abort via ~WebContentsOfBrowserContext (the
  # EXC_BREAKPOINT crash). PROFILE_KEEPALIVE markers prove the keep-alives were actually acquired.
  if grep -q 'PROFILE_DESTROYER_CHURN_OK' "$RT_LOG"; then
    echo "==> PROFILE KEEPALIVE TEST: ✅ profiles survived create/destroy + destroyer-timeout churn"
    echo "    (ScopedProfileKeepAlive held; no ~WebContentsOfBrowserContext abort):"
    grep 'PROFILE_KEEPALIVE ' "$RT_LOG" | head -4 | sed 's/^/      /' || true
  else
    echo "==> PROFILE KEEPALIVE TEST: ⚠️  profile-destruction guard not proven — see logs:"
    grep -E 'PROFILE_DESTROYER_CHURN|PROFILE_KEEPALIVE' "$RT_LOG" | head -8 | sed 's/^/      /' || true
  fi
  rm -f "$RT_LOG"
fi
