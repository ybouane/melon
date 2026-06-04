import AppKit

/// The content area is web (PLAN.md §4): editor, terminal, browser, agents render in the
/// engine. Two backends sit behind one protocol so the shell is identical either way:
///   • EngineContentView  — production: embeds the ungoogled-chromium fork's Chromium WebContents as an
///     NSView, with full //extensions MV3 (§2.1, §15). The de-risking spine: the Workspace is
///     host-portable, so swapping the dev view for the engine is a swap, not a rewrite (§18.2).
///   • DevWebContentView  — dev host: a WKWebView that loads the same web apps from the Vite
///     dev server / bundled static build, so the native chrome can be developed against real
///     apps before the engine is built. NOT Electron — just a dev preview surface.
protocol WebContentHosting: AnyObject {
    var view: NSView { get }
    func load(_ url: URL)
}

enum WebContentFactory {
    /// Chooses the engine when present, else the dev-host WebView.
    static func make() -> WebContentHosting {
        if EngineContentView.isEngineAvailable() {
            return EngineContentView()
        }
        return DevWebContentView()
    }

    /// Where the web apps are served. Override with COMMANDER_WEB_URL (e.g. the Vite dev server).
    static func contentURL() -> URL {
        if let s = ProcessInfo.processInfo.environment["COMMANDER_WEB_URL"], let u = URL(string: s) {
            return u
        }
        // Try the built static bundle next to the repo; fall back to the dev server.
        if let dist = bundledIndex() { return dist }
        return URL(string: "http://localhost:5173")!
    }

    private static func bundledIndex() -> URL? {
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for _ in 0..<12 {
            let idx = dir.appendingPathComponent("apps/browser-chrome/dist/index.html")
            if FileManager.default.fileExists(atPath: idx.path) { return idx }
            dir = dir.deletingLastPathComponent()
        }
        return nil
    }
}
