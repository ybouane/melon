import AppKit

/// Bridges a native capture (the engine's `snapshotPNG`) to the WEB screenshot editor: it POSTs the PNG
/// to the Core's transient stash (/shot → id), then opens the editor in a Little Melon peek window (ScreenshotStudio,
/// melon://screenshot?shot=<id>), which can be opened as a tab. The editor fetches /shot/<id>.
/// The heavy, premium, shareable UI lives in the web app, not in Swift.
@MainActor
final class ScreenshotRelay {
    static let shared = ScreenshotRelay()

    /// `kind`: what was captured (window, viewport, region, fullpage, element), so the editor frames it right; `radius`: a
    /// window capture's own corner radius in its pixels (its corners are already clear), kept by the editor.
    func open(pngData: Data, browser: BrowserModel, kind: String = "viewport", radius: Int = 0) {
        let spaceId = browser.currentSpaceId
        // Stash the PNG in the Core over its unix socket (portless), then open the studio (which fetches
        // /shot/<id> over melon://). The completion runs on the main thread.
        CoreSocket.request(method: "POST", path: "/shot", contentType: "image/png", body: pngData) { resp in
            guard let resp,
                  let obj = try? JSONSerialization.jsonObject(with: resp.body) as? [String: Any],
                  let id = obj["id"] as? String else {
                NSLog("[Melon] ScreenshotRelay: stash failed")
                return
            }
            guard let window = browser.hostView?.window ?? NSApp.mainWindow ?? NSApp.keyWindow else { return }
            ScreenshotStudio.shared.present(shotId: id, kind: kind, radius: radius, spaceId: spaceId, over: window)
        }
    }
}
