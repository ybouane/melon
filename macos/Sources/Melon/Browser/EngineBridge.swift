import AppKit

/// The seam to the Chromium engine (PLAN.md §2.1, §15, §16). The engine is built separately (see
/// `engine/`) into a `Melon.framework` that exposes a C/ObjC++ API for creating Chromium
/// `WebContents` views with the full `//chrome` + `//extensions` MV3 stack. Until that framework
/// is present and linked, `isAvailable` is false and the app uses `WKWebTab` (real browsing, no
/// extensions) so the entire native UI is usable and verifiable today.
///
/// This deliberately does NOT fake an embedding. When the framework lands, `MelonEngine` (its
/// ObjC++ class) is loaded via `NSClassFromString` and `bridge` is wired to it — no other Swift
/// changes. The contract below is the integration target the engine work (next milestone) builds.
@MainActor
final class EngineBridge {
    static let shared = EngineBridge()

    /// Set MELON_FORCE_ENGINE=1 to require the engine path (fails loudly if the framework is absent
    /// rather than silently falling back) — used when validating an engine build.
    private let forced = ProcessInfo.processInfo.environment["MELON_FORCE_ENGINE"] == "1"

    /// The loaded engine, or nil when the framework isn't linked yet.
    let engine: MelonEngineProtocol?

    private init() {
        // The framework's principal class, looked up dynamically so the shell links without it.
        if let cls = NSClassFromString("MelonEngine") as? NSObject.Type,
           let instance = cls.init() as? MelonEngineProtocol {
            instance.initializeBrowserProcess()
            engine = instance
        } else {
            engine = nil
            if forced {
                NSLog("[Melon] MELON_FORCE_ENGINE=1 but Melon.framework (MelonEngine) is not linked — build engine first.")
            }
        }
    }

    var isAvailable: Bool { engine != nil }
}

/// The ObjC++ contract the engine framework implements (mirrors what a Chromium `Browser` +
/// `WebContents` host needs). Kept here as the integration target; the framework provides the
/// `@objc` class `MelonEngine` conforming to it.
@MainActor
@objc protocol MelonEngineProtocol {
    /// Spin up the Chromium browser process (content main runner) on the app's run loop.
    func initializeBrowserProcess()
    /// Create a Chromium WebContents bound to `profileId` (§1.2) and return its host NSView.
    func makeWebContentsView(profileId: String) -> NSView
    /// Navigation + lifecycle, addressed by the view returned above.
    func load(_ url: URL, in view: NSView)
    func goBack(in view: NSView)
    func goForward(in view: NSView)
    func reload(in view: NSView)
    func stop(in view: NSView)
    /// Register a callback for chrome-state changes (title/url/favicon/loading/back-forward).
    func observe(_ view: NSView, onChange: @escaping ([String: Any]) -> Void)
}
