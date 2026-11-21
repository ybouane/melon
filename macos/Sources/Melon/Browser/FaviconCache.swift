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

/// The icons pages report (their `<link rel=icon>` URLs), loaded once and kept in memory, for the sidebar. `AsyncImage`
/// started from nothing each time a row was rebuilt or the page reported its icon again, so the row flashed the globe
/// in between. With this a row also keeps the icon it last showed while its page loads (a woken tab, a redirect to
/// another host) instead of falling back to the globe.
@MainActor
final class PageIconImages: ObservableObject {
    static let shared = PageIconImages()
    @Published private var images: [String: NSImage] = [:]
    private var loading: Set<String> = []
    private var lastShown: [UUID: (image: NSImage, tone: FaviconStore.Tone)] = [:]

    /// The icon at `url`, or nil (and a load) while it isn't here yet.
    func image(_ url: String) -> NSImage? {
        if let img = images[url] { return img }
        load(url)
        return nil
    }

    /// Note the icon a tab's row shows.
    func remember(_ image: NSImage, tone: FaviconStore.Tone = .color, tab: UUID) {
        if lastShown[tab]?.image !== image { lastShown[tab] = (image, tone) }
    }
    /// The icon the tab's row showed last.
    func last(tab: UUID) -> (image: NSImage, tone: FaviconStore.Tone)? { lastShown[tab] }

    private func load(_ s: String) {
        guard !loading.contains(s), let url = URL(string: s), ["http", "https", "data"].contains(url.scheme?.lowercased() ?? "") else { return }
        loading.insert(s)
        Task { [weak self] in
            let data = try? await URLSession.shared.data(from: url).0
            let img = data.flatMap(NSImage.init(data:))
            await MainActor.run {
                guard let self else { return }
                self.loading.remove(s)
                if let img {
                    if self.images.count > 400 { self.images.removeAll(keepingCapacity: true) }
                    self.images[s] = img
                }
            }
        }
    }
}
