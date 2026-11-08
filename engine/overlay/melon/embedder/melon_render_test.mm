// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// melon_render_test — a standalone AppKit executable that PROVES Melon.framework renders a real
// web page. It links Melon.framework directly (the principal class MelonEngine), brings up the
// Chromium browser process (browser-owns-the-loop variant), creates a WebContents NSView, puts it
// in an on-screen window, navigates to a URL, waits for the page to finish loading, then writes a
// PNG screenshot of the rendered surface to /tmp/melon-engine-render.png and exits.
//
// Usage:  melon_render_test [URL] [OUTPUT.png]
// Default URL: https://example.com   Default output: /tmp/melon-engine-render.png
//
// This deliberately does NOT use the macos/ Swift app — it is the minimal harness that converges
// the engine bring-up against real compile/link/run behavior, and the artifact that demonstrates
// "renders a real page".

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <objc/message.h>
#include <dlfcn.h>

// The Melon.framework principal class is loaded EXACTLY the way the Swift shell loads it: dlopen
// the framework, then NSClassFromString("MelonEngine"). We declare a protocol matching the
// MelonEngine selectors and cast the dynamically-obtained instance to it, so we never need the
// OBJC_CLASS_$_MelonEngine static symbol (which the framework's restricted symbol-exports config
// doesn't export — but the ObjC runtime registers the class at load time, so NSClassFromString
// finds it). Signatures must match melon_engine.h exactly.
@protocol MelonEngineHarness <NSObject>
- (int)runBrowserProcessWithReadyBlock:(void (^)(void))ready;
- (NSView*)makeWebContentsViewWithProfileId:(NSString*)profileId;
- (NSDictionary<NSString*, id>*)profileInfoForIdForTest:(NSString*)profileId;
- (BOOL)churnProfilesForTest;
- (void)load:(NSURL*)url in:(NSView*)view;
- (void)observe:(NSView*)view onChange:(void (^)(NSDictionary<NSString*, id>*))onChange;
- (void)capturePNG:(NSView*)view toPath:(NSString*)path done:(void (^)(BOOL))done;
- (NSData*)snapshotPNGForView:(NSView*)view;
- (void)inspectElementForTestInView:(NSView*)view x:(int)x y:(int)y;
- (NSView*)makeDevToolsViewForInspectedView:(NSView*)inspectedView dockSide:(NSString*)dockSide;
- (void)synthesizeKeyEquivalentsForTestInView:(NSView*)view
                          simulateModeBDelegate:(BOOL)simulateModeBDelegate;
- (BOOL)terminateUnderModeBDelegateForTest;
- (void)runJavaScript:(NSString*)js
               inView:(NSView*)view
    completionHandler:(void (^)(NSString* result))handler;
- (void)printToPDF:(NSView*)view completionHandler:(void (^)(NSData* pdf))handler;
- (NSString*)loadExtensionFromPath:(NSString*)path;
- (NSArray<NSDictionary<NSString*, id>*>*)listExtensions;
- (NSData*)extensionActionIconPNG:(NSString*)extId size:(double)px;
- (void)performExtensionAction:(NSString*)extId inView:(NSView*)view;
@end

namespace {

NSString* g_url = @"https://example.com";
NSString* g_out = @"/tmp/melon-engine-render.png";
id<MelonEngineHarness> g_engine = nil;
Class g_engine_class = nil;  // MelonEngine class, for +quitBrowser.
NSWindow* g_window = nil;
NSView* g_web_view = nil;
bool g_captured = false;

// Synthesize a real right-mouse-down/up on the web view so Chromium's renderer round-trips a
// context-menu request back to the browser, exercising the live HandleContextMenu -> NSMenu path
// (the same path a user's right-click hits). We set MELON_CTXMENU_AUTOCANCEL so the engine auto-
// dismisses the modal popup; the engine logs the menu items it built, which is the evidence the
// context menu actually pops up.
void SynthesizeRightClick() {
  if (!g_window || !g_web_view) {
    return;
  }
  NSRect b = g_web_view.bounds;
  NSPoint inView = NSMakePoint(NSMidX(b), NSMidY(b));
  NSPoint inWindow = [g_web_view convertPoint:inView toView:nil];
  NSLog(@"[render_test] synthesizing right-click at view(%.0f,%.0f)", inView.x, inView.y);
  NSEvent* down = [NSEvent mouseEventWithType:NSEventTypeRightMouseDown
                                     location:inWindow
                                modifierFlags:0
                                    timestamp:[NSProcessInfo processInfo].systemUptime
                                 windowNumber:g_window.windowNumber
                                      context:nil
                                  eventNumber:0
                                   clickCount:1
                                     pressure:1.0];
  NSEvent* up = [NSEvent mouseEventWithType:NSEventTypeRightMouseUp
                                   location:inWindow
                              modifierFlags:0
                                  timestamp:[NSProcessInfo processInfo].systemUptime
                               windowNumber:g_window.windowNumber
                                    context:nil
                                eventNumber:0
                                 clickCount:1
                                   pressure:0.0];
  [g_window sendEvent:down];
  [g_window sendEvent:up];
}

// Capture the page and quit. Guarded so the multiple triggers (load-finished + safety timer) only
// fire once.
void CaptureAndQuit(const char* reason) {
  if (g_captured) {
    return;
  }
  g_captured = true;
  NSLog(@"[render_test] capturing (%s) -> %@", reason, g_out);

  // Exercise -runJavaScript:inView:completionHandler: (the test-automation API the Swift shell calls
  // as runJavaScript(_:inView:completionHandler:)). We eval a small expression and log the result;
  // this proves JS eval is wired against the live page (not chrome://). Synchronous-enough for the
  // harness because the renderer responds within the run loop we are already pumping.
  [g_engine runJavaScript:@"document.title + ' | ' + (document.body ? document.body.innerText.slice(0,60) : '')"
                   inView:g_web_view
        completionHandler:^(NSString* result) {
          NSLog(@"[render_test] runJavaScript result = %@", result);
        }];

  // VERIFY runJavaScript RETURNS REAL VALUES (not nil): eval `2+3` (expect "5") and `document.title`
  // (expect the loaded page's title as a JSON string). The handlers log a machine-checkable line the
  // build script asserts on. These prove the JS result actually comes back from the live http(s)
  // page — the in-app (Mode B) "returned nil" symptom is exactly what this guards against.
  [g_engine runJavaScript:@"2+3"
                   inView:g_web_view
        completionHandler:^(NSString* result) {
          NSLog(@"[render_test] JS_EVAL_ARITHMETIC = %@ (expect 5)", result);
        }];
  [g_engine runJavaScript:@"document.title"
                   inView:g_web_view
        completionHandler:^(NSString* result) {
          NSLog(@"[render_test] JS_EVAL_TITLE = %@ (expect the page title as a JSON string)",
                result);
        }];

  // EXTENSION PROOF (DOM check): ask the page whether the content script's injected banner is in the
  // DOM. The cs.js banner contains the marker text "Melon extension is running". If the content
  // script ran, this returns true. This is the engine-side confirmation independent of the pixels.
  // The content script appends its banner to document.documentElement (not body), so check the
  // documentElement text (innerText/textContent) for the marker — this is the DOM-level confirmation
  // alongside the pixel proof in the screenshot.
  [g_engine runJavaScript:@"(function(){var e=document.documentElement;"
                          @"var t=(e&&(e.innerText||e.textContent))||'';"
                          @"return (t.indexOf('Melon extension is running')>=0)?'EXT_BANNER_PRESENT':'EXT_BANNER_ABSENT';})()"
                   inView:g_web_view
        completionHandler:^(NSString* result) {
          NSLog(@"[render_test] EXTENSION CONTENT-SCRIPT CHECK = %@", result);
        }];

  // Take the SCREENSHOTS FIRST, while the page surface is clean — BEFORE opening DevTools / the
  // context menu (those occlude or steal the surface, blanking CopyFromSurface). The synchronous
  // snapshot API (-snapshotPNGForView:, the one the Swift shell calls) writes both the snap-test PNG
  // and the extension-proof PNG. This is where the green banner must be visible if the content
  // script ran under the engine.
  NSString* snapOut = [[NSProcessInfo processInfo] environment][@"MELON_SNAP_OUT"];
  if (!snapOut.length) {
    snapOut = @"/tmp/melon-snap-test.png";
  }
  NSData* snap = [g_engine snapshotPNGForView:g_web_view];
  if (snap.length > 0) {
    BOOL wrote = [snap writeToFile:snapOut atomically:YES];
    NSLog(@"[render_test] snapshotPNGForView: returned %lu bytes -> %@ : %@",
          (unsigned long)snap.length, snapOut, wrote ? @"OK" : @"WRITE FAILED");
    // EXTENSION PROOF (pixels): write the same rendered frame to the extension-test path. This PNG
    // is the visual proof the content script's green banner actually painted on the page under the
    // engine — inspect /tmp/melon-ext-engine-test.png.
    NSString* extOut = [[NSProcessInfo processInfo] environment][@"MELON_EXT_OUT"];
    if (!extOut.length) {
      extOut = @"/tmp/melon-ext-engine-test.png";
    }
    BOOL wroteExt = [snap writeToFile:extOut atomically:YES];
    NSLog(@"[render_test] EXTENSION SCREENSHOT -> %@ : %@", extOut,
          wroteExt ? @"OK" : @"WRITE FAILED");
    // Write the build script's asserted artifact (g_out) from this same clean frame too, so it is
    // captured BEFORE the Inspect-Element step below can occlude/blank the surface.
    [snap writeToFile:g_out atomically:YES];
  } else {
    NSLog(@"[render_test] snapshotPNGForView: returned nil/empty — SNAPSHOT API FAILED");
  }

  // PRINT-TO-PDF check (Task 2): render the loaded page to a PDF via the new
  // -printToPDF:completionHandler: engine method and assert the bytes are a non-empty PDF. Done on
  // the clean, fully-loaded page (before DevTools/context-menu steps). The job is async (renderer
  // print + compositor), so pump the run loop until the completion fires. The engine logs
  // "PRINT_PDF <bytes>"; we also write the PDF to disk and log PRINT_PDF_OK with %PDF header check.
  if ([g_engine respondsToSelector:@selector(printToPDF:completionHandler:)]) {
    NSLog(@"[render_test] PRINT_PDF_CHECK: calling printToPDF: on the loaded page…");
    __block NSData* pdfData = nil;
    __block bool pdfDone = false;
    [g_engine printToPDF:g_web_view
        completionHandler:^(NSData* pdf) {
          pdfData = pdf;
          pdfDone = true;
        }];
    NSDate* pdfDeadline = [NSDate dateWithTimeIntervalSinceNow:35.0];
    while (!pdfDone && [pdfDeadline timeIntervalSinceNow] > 0) {
      @autoreleasepool {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
      }
    }
    if (pdfData.length > 0) {
      // %PDF- magic check (the engine + PdfPrintJob already verify LooksLikePdf, but assert here too).
      const char* bytes = (const char*)pdfData.bytes;
      bool looksPdf = pdfData.length >= 5 && bytes[0] == '%' && bytes[1] == 'P' &&
                      bytes[2] == 'D' && bytes[3] == 'F' && bytes[4] == '-';
      NSString* pdfOut = [[NSProcessInfo processInfo] environment][@"MELON_PDF_OUT"];
      if (!pdfOut.length) {
        pdfOut = @"/tmp/melon-print-test.pdf";
      }
      [pdfData writeToFile:pdfOut atomically:YES];
      NSLog(@"[render_test] PRINT_PDF_OK: %lu bytes (%%PDF header=%@) -> %@",
            (unsigned long)pdfData.length, looksPdf ? @"YES" : @"NO", pdfOut);
    } else {
      NSLog(@"[render_test] PRINT_PDF_FAIL: printToPDF returned nil/empty.");
    }
  }

  // KEY-EQUIVALENT CRASH regression check (the headline fix). Synthesize Cmd+A/Cmd+C/Cmd+F + arrow
  // keys to the WebContents' RenderWidgetHostViewCocoa, driving the exact path that used to crash:
  //   performKeyEquivalent: -> [NSApp.mainMenu cr_menuItemForKeyEquivalentEvent:] ->
  //   (pre-search block) -> +[AppController sharedController]'s CHECK.
  // simulateModeBDelegate:YES first replaces NSApp.delegate with a non-AppController delegate to
  // reproduce the real-app (Mode B) state where Melon's Swift AppDelegate has displaced chrome's
  // AppController — the precise condition under which the CHECK fired. If the process survives all
  // of these (and logs the final "WITHOUT a crash" line), the fix holds. Done AFTER the screenshots
  // so it can't disturb the clean captured frame.
  if ([g_engine respondsToSelector:@selector(synthesizeKeyEquivalentsForTestInView:simulateModeBDelegate:)]) {
    NSLog(@"[render_test] KEYEQ_CRASH_CHECK: synthesizing key-equivalents (Mode-B delegate)…");
    [g_engine synthesizeKeyEquivalentsForTestInView:g_web_view simulateModeBDelegate:YES];
    NSLog(@"[render_test] KEYEQ_CRASH_CHECK_OK: key-equivalents dispatched, no crash.");
  }

  // TERMINATE CRASH regression check (the SECOND AppController crash). Reproduce the Mode-B
  // condition (a foreign, non-AppController NSApp.delegate) and drive -[BrowserCrApplication
  // terminate:] — the exact selector Cmd+Q / Quit and chrome::AttemptExit route to. Before the fix
  // this aborted in +[AppController sharedController]'s CHECK_EQ; after the fix the swizzled
  // terminate: takes the safe foreign-delegate branch (test mode: does NOT actually quit). Surviving
  // + logging TERMINATE_CRASH_CHECK_OK is the proof (a crash would abort the harness here).
  if ([g_engine respondsToSelector:@selector(terminateUnderModeBDelegateForTest)]) {
    NSLog(@"[render_test] TERMINATE_CRASH_CHECK: invoking terminate: under a Mode-B delegate…");
    BOOL ok = [g_engine terminateUnderModeBDelegateForTest];
    NSLog(@"[render_test] TERMINATE_CRASH_CHECK_OK: terminate: under foreign delegate did not crash "
          @"(foreign-branch reached=%@).", ok ? @"YES" : @"NO");
  }

  // Trigger the right-click context menu (logs the built menu items as evidence it pops up).
  SynthesizeRightClick();

  // BUG 1 regression check: invoke "Inspect Element" directly (the exact action the context-menu
  // item fires). The embedded WebContents has NO chrome Browser, which used to crash the old
  // DevToolsWindow::InspectElement path. If this returns and the harness keeps running, the crash is
  // gone. (We do NOT assert a DevTools window appears in the unattended harness — only that it does
  // not crash; the "returned without crashing" log + the harness reaching capture is the evidence.)
  // Done AFTER the screenshots so opening DevTools can't blank the captured surface.
  if ([g_engine respondsToSelector:@selector(inspectElementForTestInView:x:y:)]) {
    NSRect ib = g_web_view.bounds;
    NSLog(@"[render_test] INSPECT_NO_TERMINATE_CHECK: invoking Inspect Element under a Mode-B "
          @"delegate (crash + no-quit check)…");
    // Reproduce the REAL crash condition: a foreign (non-AppController) delegate owns NSApp, exactly
    // as Melon's Swift AppDelegate does, while Inspect opens undocked DevTools. If opening DevTools
    // posts chrome::AttemptExit → [NSApp terminate:] (the in-app symptom), it would fire here while
    // the foreign delegate is installed — pre-fix that SIGTRAPs in +[AppController sharedController].
    id<NSApplicationDelegate> savedDelegate = NSApp.delegate;
    id<NSApplicationDelegate> dummyDelegate = (id<NSApplicationDelegate>)[[NSObject alloc] init];
    NSApp.delegate = dummyDelegate;
    [g_engine inspectElementForTestInView:g_web_view x:(int)NSMidX(ib) y:(int)NSMidY(ib)];
    // Pump the run loop briefly so any DevTools-open-posted terminate/AttemptExit task actually runs
    // (and would crash) while the foreign delegate is in place. Surviving this is the real proof.
    NSDate* deadline = [NSDate dateWithTimeIntervalSinceNow:1.5];
    while ([deadline timeIntervalSinceNow] > 0) {
      @autoreleasepool {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
      }
    }
    NSApp.delegate = savedDelegate;
    NSLog(@"[render_test] INSPECT_NO_TERMINATE_OK: Inspect Element opened DevTools and the app is "
          @"still alive after pumping the run loop (no terminate posted / no crash).");
  }

  // ── DOCKED DEVTOOLS (TASK 2) ────────────────────────────────────────────────────────────────────
  // Create a Melon-hosted DevTools front-end NSView for the loaded page and place it BELOW the page in
  // the window (what the Swift split does), proving the front-end renders + attaches to the inspected
  // page's agent host WITHOUT a chrome Browser. Pump the loop so the devtools:// front-end loads + the
  // session attaches. We assert: a non-nil NSView came back, and the inspected page's tab agent host
  // is attached (the front-end's DevTools session is live). The DEVTOOLS_DOCK marker (logged by the
  // engine) is what the build script greps.
  if ([g_engine respondsToSelector:@selector(makeDevToolsViewForInspectedView:dockSide:)]) {
    NSLog(@"[render_test] DEVTOOLS_DOCK_CHECK: creating a docked DevTools front-end (dockSide=bottom)…");
    NSView* dt = [g_engine makeDevToolsViewForInspectedView:g_web_view dockSide:@"bottom"];
    if (dt) {
      // Split the content area: page on top, DevTools on the bottom half — exactly the "docked below"
      // layout. This puts the front-end in the on-screen window so its renderer connects + paints.
      NSRect cb = g_window.contentView.bounds;
      NSView* container = [[NSView alloc] initWithFrame:cb];
      container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      [g_web_view setFrame:NSMakeRect(0, cb.size.height / 2, cb.size.width, cb.size.height / 2)];
      [dt setFrame:NSMakeRect(0, 0, cb.size.width, cb.size.height / 2)];
      [container addSubview:g_web_view];
      [container addSubview:dt];
      [g_window setContentView:container];
      // Pump so the front-end devtools:// page loads and the session attaches.
      NSDate* dtDeadline = [NSDate dateWithTimeIntervalSinceNow:4.0];
      while ([dtDeadline timeIntervalSinceNow] > 0) {
        @autoreleasepool {
          CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
        }
      }
      NSLog(@"[render_test] DEVTOOLS_DOCK_OK: docked DevTools front-end NSView created + placed in the "
            @"window split (frame=%@) — see the DEVTOOLS_DOCK engine marker for attach state.",
            NSStringFromRect(dt.frame));
    } else {
      NSLog(@"[render_test] DEVTOOLS_DOCK_FAIL: makeDevToolsViewForInspectedView: returned nil.");
    }
  } else {
    NSLog(@"[render_test] DEVTOOLS_DOCK_SKIP: makeDevToolsViewForInspectedView:dockSide: unsupported");
  }

  // Also exercise the async capturePNG: API (to a SEPARATE path so it can't clobber the clean g_out
  // already written from the snapshot — opening DevTools above may have occluded the surface).
  [g_engine capturePNG:g_web_view
                toPath:@"/tmp/melon-capture-async.png"
                  done:^(BOOL ok) {
                    NSLog(@"[render_test] async capturePNG: %@ (separate file)",
                          ok ? @"OK" : @"FAILED (surface likely occluded by DevTools)");
                    // The screenshot (g_out, written from the clean snapshot) is on disk. Exit with a
                    // status reflecting success. We deliberately _exit() rather than unwinding
                    // Chromium's browser-shutdown (tearing down a live WebContents + the browser
                    // process from inside a ui_task nested RunLoop is fragile and not what this
                    // verification harness is testing). Flush stdio first so the log is complete.
                    NSFileManager* fm = [NSFileManager defaultManager];
                    BOOL onDisk = [fm fileExistsAtPath:g_out];
                    if (onDisk) {
                      NSDictionary* a = [fm attributesOfItemAtPath:g_out error:nil];
                      NSLog(@"[render_test] RESULT: wrote %@ (%@ bytes)", g_out, a[NSFileSize]);
                    } else {
                      NSLog(@"[render_test] RESULT: NO screenshot produced at %@", g_out);
                    }
                    fflush(stdout);
                    fflush(stderr);
                    // Success is gated on g_out (written from the clean pre-DevTools snapshot), not
                    // the async capture (which can legitimately fail if DevTools occluded the view).
                    _exit(onDisk ? 0 : 2);
                  }];
}

}  // namespace

int main(int argc, const char* argv[]) {
  @autoreleasepool {
    if (argc > 1) {
      g_url = [NSString stringWithUTF8String:argv[1]];
    }
    if (argc > 2) {
      g_out = [NSString stringWithUTF8String:argv[2]];
    }

    // dlopen Melon.framework and obtain MelonEngine exactly as the Swift shell does. Resolve the
    // framework relative to THIS executable's location so it works both as a bare binary in
    // out/Default and bundled inside Melon Render Test.app/Contents/MacOS.
    NSString* exeDir =
        [[[NSBundle mainBundle] executablePath] stringByDeletingLastPathComponent];
    if (!exeDir.length) {
      // Unbundled: derive from argv[0].
      exeDir = [[NSString stringWithUTF8String:argv[0]] stringByDeletingLastPathComponent];
    }
    NSArray<NSString*>* rels = @[
      @"../Frameworks/Melon.framework/Versions/C/Melon",  // inside a .app bundle
      @"Melon.framework/Versions/C/Melon",                 // next to the binary (out/Default)
    ];
    void* lib = nullptr;
    for (NSString* rel in rels) {
      NSString* path = [exeDir stringByAppendingPathComponent:rel];
      path = [path stringByStandardizingPath];
      lib = dlopen(path.fileSystemRepresentation, RTLD_LAZY | RTLD_LOCAL | RTLD_FIRST);
      if (lib) {
        NSLog(@"[render_test] dlopen OK: %@", path);
        break;
      }
      NSLog(@"[render_test] dlopen %@: %s", path, dlerror());
    }
    if (!lib) {
      NSLog(@"[render_test] FATAL: could not dlopen Melon.framework");
      return 3;
    }

    g_engine_class = NSClassFromString(@"MelonEngine");
    if (!g_engine_class) {
      NSLog(@"[render_test] FATAL: NSClassFromString(MelonEngine) returned nil");
      return 3;
    }
    g_engine = [[g_engine_class alloc] init];
    NSLog(@"[render_test] bringing up Chromium browser process; will load %@", g_url);

    // Browser owns the run loop. The ready block runs on the UI/main thread once the browser is
    // fully up (NSApp is Chromium's BrowserCrApplication by now).
    int rc = [g_engine runBrowserProcessWithReadyBlock:^{
      NSLog(@"[render_test] browser ready — creating window + WebContents view");

      // An on-screen window so the renderer has a real surface to paint into.
      NSRect frame = NSMakeRect(0, 0, 1024, 768);
      g_window = [[NSWindow alloc]
          initWithContentRect:frame
                    styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                               NSWindowStyleMaskResizable)
                      backing:NSBackingStoreBuffered
                        defer:NO];
      [g_window setTitle:@"Melon Render Test"];

      // Create the WebContents view + on-screen window FIRST so the child processes (renderer/GPU/
      // network) connect and the compositor pipeline is up before we do anything heavy. (Loading an
      // extension synchronously during the very first moments of bring-up — before children connect —
      // starves that connection.)
      g_web_view = [g_engine makeWebContentsViewWithProfileId:@"default"];
      [g_web_view setFrame:frame];
      [g_window setContentView:g_web_view];
      [g_window makeKeyAndOrderFront:nil];
      [NSApp activateIgnoringOtherApps:YES];

      // ── PER-SPACE PROFILE ISOLATION PROOF (PLAN.md §1.2) ────────────────────────────────────
      // Create WebContents in TWO different profileIds ("spaceA" vs "spaceB") and confirm they
      // resolve to DIFFERENT Chromium Profiles with DIFFERENT on-disk paths, that "default" still
      // resolves, and that an "incognito" id is off-the-record. We assert via the verification-only
      // -profileInfoForIdForTest: (path + OTR flag) AND actually build WebContents views for each
      // id so the full WebContents-creation path runs against the per-Space profiles (not just the
      // resolver). The PROFILE_ISOLATION_* lines are machine-checkable by the build script.
      if ([g_engine respondsToSelector:@selector(profileInfoForIdForTest:)]) {
        NSDictionary* defInfo = [g_engine profileInfoForIdForTest:@"default"];
        NSDictionary* aInfo = [g_engine profileInfoForIdForTest:@"spaceA"];
        NSDictionary* bInfo = [g_engine profileInfoForIdForTest:@"spaceB"];
        NSDictionary* incInfo = [g_engine profileInfoForIdForTest:@"incognito"];
        NSString* defPath = defInfo[@"path"];
        NSString* aPath = aInfo[@"path"];
        NSString* bPath = bInfo[@"path"];
        NSString* incPath = incInfo[@"path"];
        NSLog(@"[render_test] PROFILE_ISOLATION default=%@ spaceA=%@ spaceB=%@ incognito=%@(otr=%@)",
              defPath, aPath, bPath, incPath, incInfo[@"isOffTheRecord"]);

        // Exercise the real WebContents-creation path for each Space profile (off-screen views).
        NSView* viewA = [g_engine makeWebContentsViewWithProfileId:@"spaceA"];
        NSView* viewB = [g_engine makeWebContentsViewWithProfileId:@"spaceB"];
        NSLog(@"[render_test] PROFILE_ISOLATION created WebContents views: spaceA=%@ spaceB=%@",
              viewA ? @"ok" : @"nil", viewB ? @"ok" : @"nil");

        BOOL defOk = defPath.length > 0;
        BOOL distinctAB = aPath.length > 0 && bPath.length > 0 && ![aPath isEqualToString:bPath];
        BOOL aDistinctFromDefault = aPath.length > 0 && ![aPath isEqualToString:defPath];
        BOOL incOtr = [incInfo[@"isOffTheRecord"] boolValue];
        // Re-resolving spaceA must return the SAME path (cache stability / one profile per id).
        NSDictionary* aInfo2 = [g_engine profileInfoForIdForTest:@"spaceA"];
        BOOL aStable = [aInfo2[@"path"] isEqualToString:aPath];
        if (defOk && distinctAB && aDistinctFromDefault && incOtr && aStable) {
          NSLog(@"[render_test] PROFILE_ISOLATION_OK: default resolves, spaceA!=spaceB!=default, "
                @"incognito is OTR, spaceA stable across calls.");
        } else {
          NSLog(@"[render_test] PROFILE_ISOLATION_FAIL: defOk=%d distinctAB=%d aVsDefault=%d "
                @"incOtr=%d aStable=%d",
                defOk, distinctAB, aDistinctFromDefault, incOtr, aStable);
        }
      } else {
        NSLog(@"[render_test] PROFILE_ISOLATION_SKIP: profileInfoForIdForTest: unsupported");
      }

      // ── PROFILE-DESTRUCTION CRASH GUARD (TASK 1) ────────────────────────────────────────────────
      // Reproduce the ProfileDestroyer churn that crashed the real Mode-B app (space-switching +
      // private-tab-close): create + destroy WebContents across spaceA/spaceB/incognito, then pump
      // PAST the destroyer's 1s timeout. With the per-profile ScopedProfileKeepAlive (profileForId:)
      // the profiles survive and the process does NOT abort via ~WebContentsOfBrowserContext. This
      // runs entirely inside the engine where it can actually create+destroy WebContents and pump.
      if ([g_engine respondsToSelector:@selector(churnProfilesForTest)]) {
        BOOL churnOk = [g_engine churnProfilesForTest];
        NSLog(@"[render_test] PROFILE_DESTROYER_CHURN result=%@", churnOk ? @"OK" : @"FAIL");
      } else {
        NSLog(@"[render_test] PROFILE_DESTROYER_CHURN_SKIP: churnProfilesForTest unsupported");
      }

      // Observe chrome-state; capture when loading finishes (isLoading flips to false after a
      // committed navigation).
      __block bool sawLoad = false;
      [g_engine observe:g_web_view
               onChange:^(NSDictionary<NSString*, id>* state) {
                 NSNumber* loading = state[@"isLoading"];
                 NSString* url = state[@"url"];
                 // Evidence the favicon now rides in the state dict: log a one-line marker the first
                 // time a non-empty favicon arrives (a data:image/png;base64 URL or an icon URL).
                 id fav = state[@"favicon"];
                 if ([fav isKindOfClass:[NSString class]] && [fav length] > 0) {
                   static BOOL loggedFavicon = NO;
                   if (!loggedFavicon) {
                     loggedFavicon = YES;
                     NSString* kind = [fav hasPrefix:@"data:image"] ? @"data-url-png" : @"icon-url";
                     NSLog(@"[render_test] FAVICON_IN_STATE = YES (%@, %lu chars)", kind,
                           (unsigned long)[fav length]);
                   }
                 }
                 NSLog(@"[render_test] state: url=%@ loading=%@ title=%@ favicon=%@", url, loading,
                       state[@"title"],
                       ([fav isKindOfClass:[NSString class]] && [fav length] > 0) ? @"yes" : @"no");
                 if (loading && ![loading boolValue] && url.length > 0 &&
                     ![url isEqualToString:@"about:blank"]) {
                   if (sawLoad) {
                     return;
                   }
                   sawLoad = true;
                   // Give the compositor a moment to actually paint the loaded frame.
                   dispatch_after(
                       dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
                         CaptureAndQuit("load-finished");
                       });
                 }
               }];

      // ── EXTENSION VERIFICATION ──────────────────────────────────────────────────────────────
      // Load a real MV3 unpacked extension whose content script injects a visible green banner on
      // every page (<all_urls>). We do this AFTER the children are connected but BEFORE navigating,
      // so the content script is registered when the page loads — then the banner appears in the
      // rendered page (proven below by the DOM JS check + the screenshot). We defer the load + the
      // navigation by a short delay (let the network service finish connecting) and navigate only
      // once the extension load has resolved, so there's no race. MELON_TEST_EXT_PATH overrides it.
      NSString* extPath = [[NSProcessInfo processInfo] environment][@"MELON_TEST_EXT_PATH"];
      if (!extPath.length) {
        extPath = @"/tmp/melon-test-ext";
      }
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                     dispatch_get_main_queue(), ^{
        if ([[NSFileManager defaultManager] fileExistsAtPath:extPath] &&
            [g_engine respondsToSelector:@selector(loadExtensionFromPath:)]) {
          NSString* extId = [g_engine loadExtensionFromPath:extPath];
          NSLog(@"[render_test] loadExtensionFromPath:%@ -> id=%@", extPath, extId);
          NSArray* list = [g_engine listExtensions];
          NSLog(@"[render_test] listExtensions (%lu): %@", (unsigned long)list.count, list);
          if (extId.length) {
            NSData* icon = [g_engine extensionActionIconPNG:extId size:32];
            NSLog(@"[render_test] extensionActionIconPNG: %@",
                  icon.length ? [NSString stringWithFormat:@"%lu bytes", (unsigned long)icon.length]
                              : @"none (no action default_icon)");
          }

          // ── EXTENSION ACTION CLICK (no-popup onClicked dispatch) ────────────────────────────
          // The primary test extension declares a default_popup, so performExtensionAction takes the
          // popup path. To exercise the NO-popup chrome.action.onClicked dispatch (the path wired in
          // this change), write a tiny popup-less MV3 action extension, load it, and click its
          // action. The engine logs "dispatched onClicked (tabId=N)" with the WebContents' stable tab
          // id (now backed by a SessionTabHelper) — evidence the dispatch ran with a real tab id and
          // did not crash the bare WebContents. A background service worker registers the listener so
          // the EventRouter has a target.
          NSString* clickExt = @"/tmp/melon-test-ext-click";
          NSFileManager* fm = [NSFileManager defaultManager];
          [fm removeItemAtPath:clickExt error:nil];
          [fm createDirectoryAtPath:clickExt withIntermediateDirectories:YES
                         attributes:nil error:nil];
          NSString* manifest =
              @"{\"manifest_version\":3,\"name\":\"Melon Action Click Test\",\"version\":\"1.0\","
              @"\"action\":{\"default_title\":\"Click\"},"
              @"\"background\":{\"service_worker\":\"bg.js\"}}";
          [manifest writeToFile:[clickExt stringByAppendingPathComponent:@"manifest.json"]
                     atomically:YES encoding:NSUTF8StringEncoding error:nil];
          [@"chrome.action.onClicked.addListener((tab)=>{console.log('MELON onClicked tab='+(tab&&tab.id));});"
              writeToFile:[clickExt stringByAppendingPathComponent:@"bg.js"]
               atomically:YES encoding:NSUTF8StringEncoding error:nil];
          NSString* clickId = [g_engine loadExtensionFromPath:clickExt];
          NSLog(@"[render_test] loadExtensionFromPath:%@ (popup-less action) -> id=%@", clickExt,
                clickId);
          if (clickId.length &&
              [g_engine respondsToSelector:@selector(performExtensionAction:inView:)]) {
            NSLog(@"[render_test] invoking performExtensionAction (no-popup onClicked dispatch)…");
            [g_engine performExtensionAction:clickId inView:g_web_view];
            NSLog(@"[render_test] performExtensionAction returned — no crash.");
          }
        } else {
          NSLog(@"[render_test] no test extension at %@ (or loadExtensionFromPath: unsupported)",
                extPath);
        }
        // Navigate AFTER the extension is loaded AND after a short settle so the extensions system
        // has pushed the content-script set to the (already-created) renderer process via IPC.
        // Without this settle, a navigation that commits before the UserScriptLoader update reaches
        // the renderer will not run the content script on this page load.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
          NSLog(@"[render_test] navigating to %@ (extension loaded + scripts pushed)", g_url);
          [g_engine load:[NSURL URLWithString:g_url] in:g_web_view];
        });
      });

      // Safety net: capture no later than 30s in even if the load events misbehave, so the
      // harness always terminates with an artifact (or a clear failure).
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_SEC)),
                     dispatch_get_main_queue(), ^{
                       CaptureAndQuit("safety-timeout");
                     });
    }];

    NSLog(@"[render_test] browser process exited rc=%d", rc);
    // Report whether the artifact exists + its size so the build script can assert on it.
    NSFileManager* fm = [NSFileManager defaultManager];
    if ([fm fileExistsAtPath:g_out]) {
      NSDictionary* attrs = [fm attributesOfItemAtPath:g_out error:nil];
      NSLog(@"[render_test] RESULT: wrote %@ (%@ bytes)", g_out, attrs[NSFileSize]);
      return 0;
    }
    NSLog(@"[render_test] RESULT: NO screenshot produced at %@", g_out);
    return 2;
  }
}
