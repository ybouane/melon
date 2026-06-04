import AppKit

/// Production content surface: embeds the ungoogled-chromium fork's Chromium `WebContents` as an NSView,
/// with full Web-Store MV3 extensions (PLAN.md §2.1, §15, §16). The shell tells the engine
/// which profile a given WebContents belongs to (§1.2).
///
/// The Chromium fork is a multi-hour, tens-of-GB build (see engine/), so it is not present in a
/// fresh checkout. This type is the embedding seam: `isEngineAvailable()` detects the built
/// engine framework; until then the factory uses the WKWebView dev host. When the engine lands,
/// the embedding is wired here via the engine's ObjC++ bridge — no change to the rest of the shell.
final class EngineContentView: NSObject, WebContentHosting {
    private let placeholder = NSView()

    /// True when the built Commander engine framework is available to link against.
    static func isEngineAvailable() -> Bool {
        if ProcessInfo.processInfo.environment["COMMANDER_FORCE_ENGINE"] == "1" { return true }
        // Look for the engine's embedding framework produced by engine/build/30-build.sh.
        let fm = FileManager.default
        var dir = URL(fileURLWithPath: fm.currentDirectoryPath)
        for _ in 0..<12 {
            let fw = dir.appendingPathComponent("engine/build/out/Commander.framework")
            if fm.fileExists(atPath: fw.path) { return true }
            dir = dir.deletingLastPathComponent()
        }
        return false
    }

    var view: NSView { placeholder }

    func load(_ url: URL) {
        // Wired to the engine's navigation API once the fork is built. Until then this branch is
        // never taken (factory returns the dev host when isEngineAvailable() is false).
        NSLog("[Commander] EngineContentView.load(\(url)) — engine embedding stub")
    }
}
