import AppKit

/// Bridges a native capture (the engine's `snapshotPNG`) to the WEB screenshot editor: it POSTs the PNG
/// to the Core's transient stash (/shot → id), then opens the editor in a Little-Melon MODAL
/// (ScreenshotStudio, hosting ?tool=screenshot&shot=<id>) — not a tab. The editor fetches /shot/<id>.
/// The heavy, premium, shareable UI lives in the web app, not in Swift.
@MainActor
final class ScreenshotRelay {
    static let shared = ScreenshotRelay()

    func open(pngData: Data, browser: BrowserModel) {
        let port = BrowserModel.corePort
        guard let url = URL(string: "http://127.0.0.1:\(port)/shot") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("image/png", forHTTPHeaderField: "Content-Type")
        req.httpBody = pngData
        let spaceId = browser.currentSpaceId
        URLSession.shared.dataTask(with: req) { data, _, _ in
            guard let data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = obj["id"] as? String else {
                NSLog("[Melon] ScreenshotRelay: stash failed")
                return
            }
            Task { @MainActor in
                guard let window = browser.hostView?.window ?? NSApp.mainWindow ?? NSApp.keyWindow else { return }
                ScreenshotStudio.shared.present(shotId: id, spaceId: spaceId, over: window)
            }
        }.resume()
    }
}
