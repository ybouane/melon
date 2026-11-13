import AppKit

/// Menu-sized favicons, for native contexts that need a synchronous NSImage (the back/forward history menu). Icons come
/// from FaviconStore, which fetches each site's own icon and keeps it on disk; nil (and a background fetch) until then.
@MainActor
final class FaviconCache {
    static let shared = FaviconCache()
    private var cache: [String: NSImage] = [:]

    /// The site's icon at menu size, or nil while it's being fetched (the menu shows a globe the first time).
    func image(for urlString: String) -> NSImage? {
        guard let host = URL(string: urlString)?.host, !host.isEmpty else { return nil }
        if let img = cache[host] { return img }
        guard let n = FaviconStore.shared.native(pageURL: urlString), let img = n.image.copy() as? NSImage else { return nil }
        img.size = NSSize(width: 14, height: 14)
        cache[host] = img
        return img
    }

    /// Pre-fetch a site's icon so it's ready next time the menu opens.
    func warm(for urlString: String) { FaviconStore.shared.warm(pageURL: urlString) }
}
