import AppKit

/// Menu-sized favicons, for native contexts that need a synchronous NSImage (the back/forward history menu). Icons come
/// from FaviconStore, which fetches each site's own icon and keeps it on disk; nil (and a background fetch) until then.
@MainActor
final class FaviconCache {
    static let shared = FaviconCache()
    private var cache: [String: NSImage] = [:]
    private var storeRevision = -1

    /// The site's icon at menu size, or nil while it's being fetched (the menu shows a globe the first time).
    func image(for urlString: String) -> NSImage? {
        guard let host = URL(string: urlString)?.host, !host.isEmpty else { return nil }
        // A newer icon landed in the store (a refresh, a first fetch): don't keep handing out the old one.
        if storeRevision != FaviconStore.shared.revision { cache.removeAll(); storeRevision = FaviconStore.shared.revision }
        if let img = cache[host] { return img }
        guard let n = FaviconStore.shared.native(pageURL: urlString), let img = n.image.copy() as? NSImage else { return nil }
        img.size = NSSize(width: 14, height: 14)
        cache[host] = img
        return img
    }

    /// Pre-fetch a site's icon so it's ready next time the menu opens.
    func warm(for urlString: String) { FaviconStore.shared.warm(pageURL: urlString) }
}

/// Which icon a tab shows. The page's own icon — the one Chromium picked from its `<link rel=icon>` tags (or its
/// /favicon.ico), including one the page swaps in from script (an unread count, a notification badge) — always wins
/// for an open tab: the per-site icon FaviconStore keeps comes from the site's front page, so it can't show another
/// page's icon (Docs vs Sheets on one host) or a live change. The stored icon is for tabs whose page hasn't reported
/// one (asleep, still loading, no icon at all).
enum TabIconChoice {
    enum Source: Equatable { case live, lastShown, stored, none }

    /// - Parameters:
    ///   - liveReported: the page reported an icon.
    ///   - liveReady: that icon's image is decoded and ready.
    ///   - stored: FaviconStore has an icon for the tab's site.
    ///   - lastShown: the tab's row showed an icon before.
    ///   - loading: the page is loading.
    static func pick(liveReported: Bool, liveReady: Bool, stored: Bool, lastShown: Bool, loading: Bool) -> Source {
        if liveReady { return .live }
        // The page's new icon is on its way (a badge being fetched): keep showing what the row had, not a flash.
        if liveReported && lastShown { return .lastShown }
        if stored { return .stored }
        // A new page loading (a woken tab, a redirect) with nothing stored for it yet: the icon it had, not the globe.
        if loading && lastShown { return .lastShown }
        return .none
    }
}

/// The icons pages report (their `<link rel=icon>` URLs), loaded once and kept in memory, for the sidebar. `AsyncImage`
/// started from nothing each time a row was rebuilt or the page reported its icon again, so the row flashed the globe
/// in between. With this a row also keeps the icon it last showed while its page loads (a woken tab, a redirect to
/// another host) instead of falling back to the globe.
@MainActor
final class PageIconImages: ObservableObject {
    static let shared = PageIconImages()
    @Published private var images: [String: NSImage] = [:]
    /// Icons decoded from `data:` URLs (the engine's), by URL.
    private var decoded: [String: NSImage] = [:]
    private var loading: Set<String> = []
    private var lastShown: [UUID: (image: NSImage, tone: FaviconStore.Tone)] = [:]

    /// The icon at `url`, or nil (and a load) while it isn't here yet. A `data:` URL (what the engine reports: the
    /// decoded icon) is decoded on the spot, so a page changing its icon never flashes the old or no icon in between.
    func image(_ url: String) -> NSImage? {
        if let img = images[url] ?? decoded[url] { return img }
        if url.hasPrefix("data:") {
            guard let img = Self.decodeDataURL(url) else { return nil }
            // Not published: this runs while a view renders, and the caller already has the image.
            if decoded.count > 200 { decoded.removeAll(keepingCapacity: true); tones.removeAll() }
            decoded[url] = img
            return img
        }
        load(url)
        return nil
    }

    /// The icon `tab`'s row shows (see TabIconChoice), noting it as the tab's last shown icon when `remember`.
    func tabIcon(_ tab: TabInfo, remember: Bool = true) -> (image: NSImage, tone: FaviconStore.Tone)? {
        guard tab.kind != .tool else { return nil }
        let live = tab.faviconURL.flatMap { image($0) }
        let stored = live == nil ? FaviconStore.shared.native(pageURL: tab.url) : nil
        let last = lastShown[tab.id]
        let shown: (image: NSImage, tone: FaviconStore.Tone)?
        switch TabIconChoice.pick(liveReported: tab.faviconURL != nil, liveReady: live != nil, stored: stored != nil,
                                  lastShown: last != nil, loading: tab.isLoading) {
        case .live: shown = live.map { ($0, tone($0)) }
        case .stored: shown = stored.map { ($0.image, $0.tone) }
        case .lastShown: shown = last
        case .none: shown = nil
        }
        if remember, let shown { self.remember(shown.image, tone: shown.tone, tab: tab.id) }
        return shown
    }

    /// Decode a `data:[mime][;base64],payload` URL into an image.
    nonisolated static func decodeDataURL(_ s: String) -> NSImage? {
        guard s.hasPrefix("data:"), let comma = s.firstIndex(of: ",") else { return nil }
        let meta = s[s.index(s.startIndex, offsetBy: 5)..<comma].lowercased()
        let payload = String(s[s.index(after: comma)...])
        let data: Data?
        if meta.hasSuffix(";base64") { data = Data(base64Encoded: payload, options: .ignoreUnknownCharacters) }
        else { data = payload.removingPercentEncoding.flatMap { $0.data(using: .utf8) } }
        guard let data, !data.isEmpty else { return nil }
        return NSImage(data: data)
    }

    /// FaviconStore.tone per image (rows re-render often and a page's icon rarely changes).
    private var tones: [ObjectIdentifier: FaviconStore.Tone] = [:]
    private func tone(_ img: NSImage) -> FaviconStore.Tone {
        let k = ObjectIdentifier(img)
        if let t = tones[k] { return t }
        if tones.count > 500 { tones.removeAll() }
        let t = FaviconStore.tone(img)
        tones[k] = t
        return t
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
                    if self.images.count > 400 { self.images.removeAll(keepingCapacity: true); self.tones.removeAll() }
                    self.images[s] = img
                }
            }
        }
    }
}
