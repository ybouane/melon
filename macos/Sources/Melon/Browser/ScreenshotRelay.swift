import AppKit

/// Bridges a native capture (the engine's `snapshotPNG`) to the WEB screenshot editor: it POSTs the PNG
/// to the Core's transient stash (/shot → id), then opens the screenshot editor as a native tool tab
/// (?tool=screenshot&shot=<id>), which fetches the image back from /shot/<id>. The editor itself is the
/// web pane — the heavy, shareable, "state of the art" UI lives in the web app, not in Swift.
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
        URLSession.shared.dataTask(with: req) { data, _, _ in
            guard let data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = obj["id"] as? String else {
                NSLog("[Melon] ScreenshotRelay: stash failed")
                return
            }
            Task { @MainActor in browser.newToolTab("screenshot", params: ["shot": id]) }
        }.resume()
    }
}
