import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Android's side of `FaviconStore`: Kotlin fetches over OkHttp (Swift's own HTTPS has no certificate store here), and
/// decodes the picture (BitmapFactory) to a small PNG.
extension FaviconStore {
    static func fetch(_ url: URL, using session: URLSession) async throws -> (Data, URLResponse) {
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        if let agent = Bridge.sync("web.userAgent") { request.setValue(String(decoding: agent, as: UTF8.self), forHTTPHeaderField: "User-Agent") }
        return try await HostHTTP.send(request)
    }

    /// Nothing to mark: the app opts out of Android's backup altogether.
    static func excludeFromBackup(_ directory: inout URL) {}

    static func normalized(_ data: Data) -> Data? {
        guard let png = Bridge.sync("favicon.normalize", data), !png.isEmpty else { return nil }
        return png
    }
}
