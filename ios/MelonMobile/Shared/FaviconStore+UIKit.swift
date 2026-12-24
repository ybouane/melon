import UIKit
import WebKit

/// The iPhone's side of `FaviconStore`: UIImage, and the page's icon links read from the WKWebView.
extension FaviconStore {
    func image(for url: URL?) -> UIImage? {
        guard let (key, file) = savedFile(for: url) else { return nil }
        if let hit = memory.object(forKey: key as NSString) as? UIImage { return hit }
        guard let image = UIImage(contentsOfFile: file.path) else { return nil }
        memory.setObject(image, forKey: key as NSString)
        return image
    }

    func learn(from webView: WKWebView) {
        guard let url = webView.url, wantsLinks(for: url) else { return }
        webView.evaluateJavaScript(PageScripts.call("favicon-links"), in: nil, in: .defaultClient) { [weak self] result in
            guard let rows = (try? result.get()) as? [[String]] else { return }
            self?.learn(page: url, links: rows)
        }
    }

    static func fetch(_ url: URL, using session: URLSession) async throws -> (Data, URLResponse) {
        try await session.data(from: url)
    }

    static func excludeFromBackup(_ directory: inout URL) {
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? directory.setResourceValues(values)
    }

    /// The image in `data` as a small PNG, or nil when there isn't one there.
    static func normalized(_ data: Data) -> Data? {
        guard let image = UIImage(data: data), image.size.width > 0, image.size.height > 0 else { return nil }
        let side = min(128, max(image.size.width, image.size.height) * image.scale)
        let k = side / max(image.size.width, image.size.height)
        let size = CGSize(width: image.size.width * k, height: image.size.height * k)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).pngData { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    }
}
