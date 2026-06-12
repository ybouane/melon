import AppKit

/// A tiny main-actor favicon cache keyed by host, backed by Google's favicon service (the same source
/// the tab rows use). Used where a SYNCHRONOUS NSImage is needed — notably native/menu contexts that
/// can't host an AsyncImage (the back/forward history menu). Returns a cached image immediately, or nil
/// while it lazily fetches one (so the menu shows a globe the first time and the real icon thereafter).
@MainActor
final class FaviconCache {
    static let shared = FaviconCache()
    private var cache: [String: NSImage] = [:]
    private var loading: Set<String> = []

    /// The cached favicon for `url`'s host, or nil (kicking off a background fetch to populate it).
    func image(for urlString: String) -> NSImage? {
        guard let host = URL(string: urlString)?.host, !host.isEmpty else { return nil }
        if let img = cache[host] { return img }
        warm(host: host)
        return nil
    }

    /// Pre-fetch a host's favicon so it's ready next time the menu opens.
    func warm(for urlString: String) {
        if let host = URL(string: urlString)?.host, !host.isEmpty { warm(host: host) }
    }

    private func warm(host: String) {
        guard cache[host] == nil, !loading.contains(host),
              let url = URL(string: "https://www.google.com/s2/favicons?sz=64&domain=\(host)") else { return }
        loading.insert(host)
        URLSession.shared.dataTask(with: url) { data, _, _ in
            guard let data, let img = NSImage(data: data) else { return }
            // Display at menu-icon size (the source PNG is 64px → renders huge in an NSMenu item otherwise).
            img.size = NSSize(width: 14, height: 14)
            Task { @MainActor in self.cache[host] = img; self.loading.remove(host) }
        }.resume()
    }
}
