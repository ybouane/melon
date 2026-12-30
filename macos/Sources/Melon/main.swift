import AppKit

// Entry point for the native shell. AppKit-cored: we own the NSApplication run
// loop and embed SwiftUI islands via NSHostingController. Top-level code runs on the main
// thread at launch, so we assume main-actor isolation to construct the (main-actor) delegate.
MainActor.assumeIsolated {
    // A write to a pipe or socket whose other end has gone (an extension's native messaging host that quit, the
    // Core) must fail with EPIPE, not end Melon with SIGPIPE and no crash report. Chromium sets this up in
    // RunContentProcess, which Mode B skips. A no-op handler rather than SIG_IGN, so processes Melon starts get
    // the default back on exec.
    signal(SIGPIPE) { _ in }

    TestIsolation.apply()     // before anything reads the environment
    BundleIDMigration.run()   // before anything reads a setting
    setenv("MELON_LANGUAGE", L10n.launchLanguage, 1)   // the engine's own menus and dialogs (melon_l10n.h)
    L10n.mirrorIfRightToLeft()   // before AppKit starts

    // Portless transport: choose a unix-socket path for the Core BEFORE anything starts, so all three
    // consumers agree — the engine's melon:// URLLoaderFactory (getenv in the browser process), the
    // Core child (inherits it via CoreProcess), and the native CoreSocket client. Setting it here also
    // tells the Core to skip the TCP port entirely (no loopback port). Respect an external override.
    // An inherited path another live Melon serves is never shared: this copy was started from that Melon's terminal or
    // agent, or relaunched by its updater while its Core was still up, and taking that socket cut the other Melon off.
    if let inherited = getenv("MELON_SOCK").map({ String(cString: $0) }), unixSocketAnswers(inherited) {
        unsetenv("MELON_SOCK")
    }
    if getenv("MELON_SOCK") == nil {
        let sock = (NSTemporaryDirectory() as NSString).appendingPathComponent("melon-\(getpid()).sock")
        setenv("MELON_SOCK", sock, 1)
    }

    // Local blocklist (the Safe Browsing replacement): the Core keeps this hosts-style file fresh, the engine's
    // navigation throttle reads it. Both consume the path from the environment.
    if getenv("MELON_BLOCKLIST_FILE") == nil {
        setenv("MELON_BLOCKLIST_FILE", AppPaths.support.appendingPathComponent("blocklist/hosts.txt").path, 1)
    }
    // Ad and tracker domains for content blocking (Settings ▸ Privacy), kept fresh by the Core the same way.
    if getenv("MELON_ADBLOCK_FILE") == nil {
        setenv("MELON_ADBLOCK_FILE", AppPaths.support.appendingPathComponent("blocklist/ads.txt").path, 1)
    }

    // Cast, Widevine and the local malware list are set up once per launch, from Settings ▸ Privacy.
    GoogleServices.prepareLaunch()

    // Load the Chromium engine framework FIRST — before NSApp is created. Chromium's browser
    // process requires NSApp to be its `BrowserCrApplication` subclass (it CHECKs this in
    // RegisterBrowserCrApp during bring-up; a plain NSApplication created first would crash it).
    // EngineLoader.makeApplication() dlopens the framework and, if present, returns a shared
    // BrowserCrApplication; otherwise it returns the plain NSApplication.shared (WKWebView path).
    let app = EngineLoader.makeApplication()
    app.setActivationPolicy(.regular)

    // Bring the Chromium browser process up BEFORE we install our own NSApp delegate AND before
    // app.run(). Ordering matters for two Chromium invariants:
    //   • [BrowserCrApplication finishLaunching] (run by [NSApp run] before our
    //     applicationDidFinishLaunching) reads base::FeatureList, which only exists once the browser
    //     process is up — so bring-up must precede app.run().
    //   • ChromeBrowserMainPartsMac::PreCreateThreads (during bring-up) CHECKs that NSApp.delegate
    //     is nil, then installs Chrome's own AppController as the delegate — so we must NOT set our
    //     delegate until AFTER bring-up.
    // EngineBridge.boot() runs the Mode B non-blocking bring-up (it returns; the browser is then
    // driven by this app.run() loop). No-op when the engine framework isn't embedded.
    EngineBridge.boot()

    // Now install Melon's AppDelegate (overriding Chrome's AppController) and run the shared loop.
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}


/// Does a server accept connections on the unix socket at `path`? (A file left by a crashed run doesn't.)
func unixSocketAnswers(_ path: String) -> Bool {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return false }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
        for (i, b) in bytes.enumerated() { buf[i] = b }
        buf[bytes.count] = 0
    }
    let ok = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    return ok == 0
}
