import AppKit

/// Bridges a native capture (the engine's `snapshotPNG`) to the WEB screenshot editor: it POSTs the PNG
/// to the Core's transient stash (/shot → id), then opens the editor in a Little-Melon MODAL
/// (ScreenshotStudio, hosting ?tool=screenshot&shot=<id>) — not a tab. The editor fetches /shot/<id>.
/// The heavy, premium, shareable UI lives in the web app, not in Swift.
@MainActor
final class ScreenshotRelay {
    static let shared = ScreenshotRelay()

    func open(pngData: Data, browser: BrowserModel) {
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
            ScreenshotStudio.shared.present(shotId: id, spaceId: spaceId, over: window)
        }
    }
}
