import AppKit

/// Loads the embedded Chromium engine framework (`Melon.framework`) into the process so the
/// ObjC++ `MelonEngine` principal class registers with the ObjC runtime and `EngineBridge` can
/// resolve it via `NSClassFromString`.
///
/// The shell deliberately does NOT statically link the framework — it `dlopen`s it at launch. That
/// keeps the Swift app buildable/runnable without the (multi-GB-to-build, 333 MB) engine present,
/// and means embedding Chromium is a packaging step (`tooling/build-app.sh` copies the framework
/// into `Contents/Frameworks/`), not a code change. When the framework is absent, `dlopen` simply
/// fails and the app falls back to `WKWebTab` (real browsing, no extensions).
@MainActor
enum EngineLoader {
    /// True once the framework's Mach-O has been loaded into this process.
    private(set) static var loaded = false
    /// The framework is there, whether or not it loads.
    private static var found = false

    /// This Melon has Chromium in it, or is a release, which always does: browsing without it isn't what was asked for.
    static var isBroken: Bool { !loaded && (found || Bundle.main.object(forInfoDictionaryKey: "MelonOfficialBuild") as? Bool == true) }

    /// WebKit takes over when a build has no Chromium (development). One whose Chromium is broken used to fall back to it
    /// too, silently: without tracker blocking, the blocklist and the site rules, and with other sign-ins. Now it says so.
    static func askIfBroken() {
        guard isBroken else { return }
        let a = NSAlert()
        a.alertStyle = .critical
        a.messageText = "Melon's browser engine couldn't start"
        a.informativeText = "Some of Melon's files are missing or damaged. Download Melon again and replace this copy: your tabs, Spaces and sign-ins are kept.\n\nYou can open Melon without it for now, but its site protections and extensions will be off."
        a.addButton(withTitle: "Quit")
        a.addButton(withTitle: "Open Without Protections")
        if a.runModal() == .alertFirstButtonReturn { exit(0) }
    }

    /// Create the process's `NSApplication`, loading the engine first so that — when the engine is
    /// present — `NSApp` is Chromium's `BrowserCrApplication` subclass (required by the browser
    /// bring-up: `RegisterBrowserCrApp()` CHECKs that `NSApp` is a `BrowserCrApplication`, and the
    /// external message pump needs `NSApp` to conform to `CrAppProtocol`). Must be called BEFORE any
    /// other access to `NSApplication.shared` / `NSApp`, or AppKit will have already created a plain
    /// `NSApplication` and the engine bring-up would crash.
    ///
    /// Falls back to the plain `NSApplication.shared` when the engine isn't embedded (WKWebView UI).
    static func makeApplication() -> NSApplication {
        loadIfPresent()
        guard loaded, let browserAppClass = NSClassFromString("BrowserCrApplication") else {
            return NSApplication.shared
        }

        // CRITICAL ORDERING: the engine MUST initialize base::CommandLine BEFORE +[BrowserCrApplication
        // initialize] runs — that +initialize calls ApplyForcedRTL() which reads the global command
        // line and crashes if it's unset. ObjC +initialize fires lazily on the FIRST message to the
        // class (including a Swift `as? NSApplication.Type` metatype cast). So we must call the
        // engine's pre-init BEFORE referencing BrowserCrApplication in any way. We therefore do NOT
        // cast browserAppClass to a type yet; we send +preInitializeForHostApp to MelonEngine first.
        if let engineClass = NSClassFromString("MelonEngine") {
            let sel = NSSelectorFromString("preInitializeForHostApp")
            if engineClass.responds(to: sel) {
                _ = (engineClass as AnyObject).perform(sel)
            } else {
                NSLog("[Melon] WARNING: MelonEngine has no preInitializeForHostApp; bring-up may crash.")
            }
        }

        // Now it's safe to touch BrowserCrApplication. +sharedApplication installs it as global NSApp.
        guard let appClass = browserAppClass as? NSApplication.Type else {
            NSLog("[Melon] WARNING: BrowserCrApplication is not an NSApplication subclass; falling back.")
            return NSApplication.shared
        }
        let app = appClass.shared
        NSLog("[Melon] NSApp = BrowserCrApplication (Chromium-ready).")
        return app
    }

    /// `dlopen` the embedded framework if it exists. Idempotent. Safe to call before the window is
    /// built; must be called before the first `EngineBridge.shared` access.
    static func loadIfPresent() {
        guard !loaded else { return }

        // If the class is already registered (e.g. the framework was linked some other way), we're
        // done — no need to dlopen.
        if NSClassFromString("MelonEngine") != nil {
            loaded = true
            NSLog("[Melon] MelonEngine already registered; engine available.")
            return
        }

        for path in candidatePaths() {
            guard FileManager.default.fileExists(atPath: path) else { continue }
            found = true
            if let handle = dlopen(path, RTLD_NOW | RTLD_GLOBAL) {
                _ = handle  // kept open for the process lifetime (never dlclose the engine).
                loaded = NSClassFromString("MelonEngine") != nil
                NSLog("%@", "[Melon] dlopen engine OK: \(path) — MelonEngine resolved: \(loaded)")
                if loaded { return }
            } else {
                let err = dlerror().map { String(cString: $0) } ?? "unknown error"
                NSLog("%@", "[Melon] dlopen engine failed (\(path)): \(err)")
            }
        }

        if !loaded {
            let forced = ProcessInfo.processInfo.environment["MELON_FORCE_ENGINE"] == "1"
            NSLog("%@", "[Melon] engine framework not loaded — using WKWebView fallback.\(forced ? " (MELON_FORCE_ENGINE=1 set!)" : "")")
        }
    }

    /// Where the framework binary may live, most-likely first:
    ///   1. embedded in the app bundle (production: `Contents/Frameworks/Melon.framework`);
    ///   2. the engine build output (dev: running the SwiftPM binary directly from a checkout).
    private static func candidatePaths() -> [String] {
        var paths: [String] = []

        // 1) Inside the app bundle.
        if let frameworks = Bundle.main.privateFrameworksPath {
            paths.append("\(frameworks)/Melon.framework/Versions/C/Melon")
        }
        // Also relative to the executable, in case privateFrameworksPath is unset (unbundled run).
        let exeDir = (Bundle.main.executablePath as NSString?)?.deletingLastPathComponent
        if let exeDir {
            paths.append("\(exeDir)/../Frameworks/Melon.framework/Versions/C/Melon")
        }

        // 2) Dev fallback: the staged engine build output, resolved from the source tree relative
        //    to this file is not possible at runtime, so use a well-known repo-relative env hint.
        if let devRoot = ProcessInfo.processInfo.environment["MELON_ENGINE_DIR"] {
            paths.append("\(devRoot)/Melon.framework/Versions/C/Melon")
        }

        return paths.map { ($0 as NSString).standardizingPath }
    }
}
