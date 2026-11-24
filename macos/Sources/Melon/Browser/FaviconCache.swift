import AppKit
import CryptoKit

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
    enum Source: Equatable { case sharp, live, lastShown, stored, none }

    /// - Parameters:
    ///   - liveReported: the page reported an icon.
    ///   - liveReady: that icon's image is decoded and ready.
    ///   - stored: FaviconStore has an icon for the tab's site.
    ///   - lastShown: the tab's row showed an icon before.
    ///   - loading: the page is loading.
    ///   - sharpReady: a sharper copy of one of the page's own declared icons is decoded (see FaviconRanking).
    ///   - sharpPending: a sharper candidate is still being fetched.
    ///   - liveChangedSinceShown: the page's live icon changed since the row last drew (a script swapped it).
    ///   - holdSmallLive: a sharper candidate has just started loading and the live icon is small (Chromium's 16-point
    ///     decode, drawn upscaled in most places): wait a moment for the sharp one rather than flash the blurry one.
    static func pick(liveReported: Bool, liveReady: Bool, stored: Bool, lastShown: Bool, loading: Bool,
                     sharpReady: Bool = false, sharpPending: Bool = false, liveChangedSinceShown: Bool = false,
                     holdSmallLive: Bool = false) -> Source {
        // The page's own icon, fetched at full size: what Chromium decoded is only 16 points (32 px), blurry in a tile.
        if sharpReady { return .sharp }
        // A sharper copy is on its way: keep what the row drew (no blurry flash) — unless the page changed its icon
        // since, then its new live icon now (never an old, sharper icon over a changed one).
        if sharpPending && lastShown && !liveChangedSinceShown { return .lastShown }
        if liveReady && !(sharpPending && holdSmallLive) { return .live }
        // The page's new icon is on its way (a badge being fetched): keep showing what the row had, not a flash.
        if liveReported && lastShown { return .lastShown }
        if stored { return .stored }
        // A new page loading (a woken tab, a redirect) with nothing stored for it yet: the icon it had, not the globe.
        if loading && lastShown { return .lastShown }
        return .none
    }
}

/// One icon a page declares, as the engine reports it (`faviconCandidates`).
struct FaviconCandidate: Equatable {
    enum Kind: Equatable { case icon, touch }
    var url: String
    var kind: Kind
    /// The largest side of each declared `sizes` entry; 0 is "any".
    var sizes: [Int] = []
    /// Chromium's guess (`/favicon.ico`) for a page that declares nothing.
    var isDefault = false

    init(url: String, kind: Kind, sizes: [Int] = [], isDefault: Bool = false) {
        self.url = url; self.kind = kind; self.sizes = sizes; self.isDefault = isDefault
    }
    init?(_ d: [String: Any]) {
        guard let url = d["url"] as? String, !url.isEmpty else { return nil }
        switch d["type"] as? String { case "icon": kind = .icon; case "touch": kind = .touch; default: return nil }
        self.url = url
        sizes = (d["sizes"] as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } ?? []
        isDefault = (d["isDefault"] as? Bool) ?? false
    }

    /// Drawn from vectors: an SVG (by extension or `data:image/svg`), or `sizes="any"`.
    var isVector: Bool {
        let l = url.lowercased()
        if l.hasPrefix("data:image/svg") || sizes.contains(0) { return true }
        guard !l.hasPrefix("data:"), let path = URL(string: url)?.path.lowercased() else { return false }
        return path.hasSuffix(".svg")
    }
    var largest: Int? { sizes.filter { $0 > 0 }.max() }
}

/// Which of a page's declared icons to fetch for a live tab. Chromium (desktop) decodes only a 16-DIP icon — 32 px at
/// best — so a page declaring an SVG or a 180 px icon looks blurry in Favorites tiles, the switcher and on Retina rows.
/// The page's own icons, best first:
///   1. an SVG (or `sizes="any"`) icon;
///   2. a bitmap icon declared at least `wanted` px (the smallest such);
///   3. a bitmap icon declared larger than 32 px (the largest);
///   4. an icon with no declared size (an .ico often holds 48–256 px frames) — the one Chromium decoded first;
///   5. an apple-touch-icon (the largest) — not once the page changed its icons from script: a badge (Gmail's unread
///      count, Slack's dot) is a rel=icon, and the page's static touch icon would hide it.
/// Icons declared at 32 px or less add nothing over Chromium's own decode, so they're left out. Each candidate is only
/// used if what it decodes to is sharper than Chromium's icon (PageIconImages checks).
enum FaviconRanking {
    /// The largest an icon is drawn: a 22-point Favorites tile, a 28-point switcher icon at 2x — past this no gain.
    static let wanted = 64
    static let maxCandidates = 4

    static func ranked(_ cs: [FaviconCandidate], engineSource: String? = nil, dynamic: Bool = false,
                       wanted: Int = wanted) -> [String] {
        var tiers: [[FaviconCandidate]] = Array(repeating: [], count: 5)
        for c in cs {
            let scheme = c.url.split(separator: ":", maxSplits: 1).first.map { $0.lowercased() } ?? ""
            guard ["http", "https", "data"].contains(scheme) else { continue }
            if c.kind == .touch {
                if !dynamic { tiers[4].append(c) }
            } else if c.isVector { tiers[0].append(c) }
            else if let l = c.largest { if l >= wanted { tiers[1].append(c) } else if l > 32 { tiers[2].append(c) } }
            else { tiers[3].append(c) }
        }
        tiers[1].sort { $0.largest! < $1.largest! }
        tiers[2].sort { $0.largest! > $1.largest! }
        // Stable: the icon Chromium decoded first, then document order.
        tiers[3] = tiers[3].filter { $0.url == engineSource } + tiers[3].filter { $0.url != engineSource }
        tiers[4].sort { ($0.largest ?? 180) > ($1.largest ?? 180) }
        var seen = Set<String>(), out: [String] = []
        for c in tiers.joined() where seen.insert(c.url).inserted {
            out.append(c.url)
            if out.count == maxCandidates { break }
        }
        return out
    }
}

/// Follows one tab's candidate lists to tell when the page changed its icons from script (after it loaded). The
/// newest list always wins; this only decides whether touch icons may still stand in (see FaviconRanking).
struct FaviconCandidateTracker {
    private var baseline: Set<String>?
    private(set) var dynamic = false

    /// - Parameter reason: why the engine sent the list: "load", "media" (a media query changed) or "link" (script).
    /// - Returns: the ranked URLs to try.
    mutating func update(_ cs: [FaviconCandidate], reason: String?, engineSource: String? = nil) -> [String] {
        if cs.isEmpty { baseline = nil; dynamic = false; return [] }
        let icons = Set(cs.filter { $0.kind == .icon }.map(\.url))
        if reason != "link" || baseline == nil {
            baseline = icons; dynamic = false
        } else if icons != baseline {
            dynamic = true
        }
        return FaviconRanking.ranked(cs, engineSource: engineSource, dynamic: dynamic)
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
    private var lastShown: [UUID: (image: NSImage, tone: FaviconStore.Tone, live: String?)] = [:]
    /// Sharper copies of pages' declared icons (FaviconRanking), by URL: decoded once, kept on disk (http ones).
    private enum Sharp { case ready(NSImage, pixels: Int, vector: Bool), failed }
    private var sharp: [String: Sharp] = [:]
    private var sharpLoading: Set<String> = []
    /// Bumped when a sharp icon finishes loading, so rows re-render.
    @Published private(set) var sharpRevision = 0
    private let sharpDir = AppPaths.support.appendingPathComponent("Favicons/Pages", isDirectory: true)
    private lazy var sharpSession: URLSession = {
        // As FaviconStore: no cookies, nothing kept, a short timeout.
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 8
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.urlCache = nil
        c.httpAdditionalHeaders = ["Accept": "image/avif,image/webp,image/svg+xml,image/*;q=0.8,*/*;q=0.5"]
        return URLSession(configuration: c)
    }()
    /// The side a sharp icon is kept at: enough for every surface at 2x.
    static let sharpSide = 128

    /// The icon at `url`, or nil (and a load) while it isn't here yet. A `data:` URL (what the engine reports: the
    /// decoded icon) is decoded on the spot, so a page changing its icon never flashes the old or no icon in between.
    func image(_ url: String) -> NSImage? {
        if case .ready(let img, _, _)? = sharp[url] { return img }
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
        let best = resolvedSharp(tab, live: live)
        // The site's stored icon while the page has none to show — or, holding a small live icon back, if it's sharper.
        let stored = (live == nil || best.holdLive) && best.url == nil
            ? FaviconStore.shared.native(pageURL: tab.url).flatMap { live == nil || SiteIconChoice.pixels($0.image) > 32 ? $0 : nil }
            : nil
        let last = lastShown[tab.id]
        let shown: (image: NSImage, tone: FaviconStore.Tone)?
        switch TabIconChoice.pick(liveReported: tab.faviconURL != nil, liveReady: live != nil, stored: stored != nil,
                                  lastShown: last != nil, loading: tab.isLoading,
                                  sharpReady: best.url != nil, sharpPending: best.pending,
                                  liveChangedSinceShown: last.map { $0.live != tab.faviconURL } ?? false,
                                  holdSmallLive: best.holdLive) {
        case .sharp: shown = best.url.flatMap { image($0) }.map { ($0, tone($0)) }
        case .live: shown = live.map { ($0, tone($0)) }
        case .stored: shown = stored.map { ($0.image, $0.tone) }
        case .lastShown: shown = last.map { ($0.image, $0.tone) }
        case .none: shown = nil
        }
        if remember, let shown { self.remember(shown.image, tone: shown.tone, tab: tab.id, live: tab.faviconURL) }
        if Self.debug { debugTrace(tab, shown?.image) }
        return shown
    }

    /// MELON_DEBUG_FAVICONS=1 logs each change of the icon a tab's row draws (which image, its pixel size).
    private static let debug = ProcessInfo.processInfo.environment["MELON_DEBUG_FAVICONS"] == "1"
    private var traced: [UUID: ObjectIdentifier?] = [:]
    private func debugTrace(_ tab: TabInfo, _ img: NSImage?) {
        let k = img.map(ObjectIdentifier.init)
        guard traced[tab.id] != .some(k) else { return }
        traced[tab.id] = .some(k)
        NSLog("%@", "[Melon] favicon \(SiteIconChoice.host(tab.url)) -> \(img.map { "\(SiteIconChoice.pixels($0))px" } ?? "placeholder") live=\(tab.faviconURL.flatMap { image($0) }.map { "\(SiteIconChoice.pixels($0))px" } ?? "-") candidates=\(tab.faviconCandidates?.count ?? 0) loading=\(tab.isLoading)")
    }

    /// The URL of the sharp icon `tab` shows now (for surfaces that take an icon URL, like the command bar), if any.
    func sharpURL(for tab: TabInfo) -> String? {
        guard tab.kind != .tool else { return nil }
        return resolvedSharp(tab, live: tab.faviconURL.flatMap { image($0) }).url
    }

    /// The tab's sharp icon (see sharpIcon) or, until its page has said which icons it has, the sharp icon its site
    /// showed last time — so a new tab of a known site draws its sharp icon from the first frame, not Chromium's small
    /// decode (often reported first, from history) and then the sharp one.
    private func resolvedSharp(_ tab: TabInfo, live: NSImage?) -> (url: String?, pending: Bool, holdLive: Bool) {
        let own = sharpIcon(tab, live: live)
        if let url = own.url {
            if !tab.incognito { rememberSiteSharp(url, page: tab.url) }
            return (url, false, false)
        }
        // The page hasn't listed its icons yet (a new tab, still loading or not reported anything), or its sharp one
        // is still on its way.
        let unlisted = tab.faviconCandidates == nil && (tab.isLoading || tab.faviconURL == nil)
        if own.pending || unlisted, let site = siteSharp(for: tab.url) {
            return (site, false, false)
        }
        guard own.pending, let live, let liveURL = tab.faviconURL, SiteIconChoice.pixels(live) <= 32 else {
            return (nil, own.pending, false)
        }
        // Chromium's small icon is here and a sharp one is still loading: hold the small one back for a moment.
        if smallLiveSince[tab.id]?.url != liveURL {
            if smallLiveSince.count > 200 { smallLiveSince.removeAll() }
            smallLiveSince[tab.id] = (liveURL, Date())
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.sharpWait + 0.05) { [weak self] in self?.sharpRevision += 1 }
        }
        let fresh = smallLiveSince[tab.id].map { -$0.since.timeIntervalSinceNow < Self.sharpWait } ?? false
        return (nil, true, fresh)
    }

    /// How long a row keeps the page's small icon back while its sharp one loads, before drawing it after all.
    static let sharpWait: TimeInterval = 1.5
    /// When each tab's small live icon first showed up (by its URL), for `sharpWait`.
    private var smallLiveSince: [UUID: (url: String, since: Date)] = [:]

    /// The first of the tab's ranked candidates that decodes sharper than the page's live icon, and whether a
    /// candidate ranked above it is still loading. Starts the next load (one at a time, best first).
    private func sharpIcon(_ tab: TabInfo, live: NSImage?) -> (url: String?, pending: Bool) {
        guard let list = tab.faviconCandidates, !list.isEmpty else { return (nil, false) }
        let livePixels = live.map(SiteIconChoice.pixels) ?? 32
        var loadingURL: String?
        for url in list {
            if sharp[url] == nil, let hit = readDisk(url) { sharp[url] = hit }
            switch sharp[url] {
            case .ready(_, let px, let vector)?:
                if vector || px > livePixels { return (url, loadingURL != nil) }
            case .failed?: continue
            case nil:
                if url.hasPrefix("data:") {
                    if sharp.count > 400 { sharp.removeAll(keepingCapacity: true) }
                    sharp[url] = Self.decodeSharp(url)
                    if case .ready(_, let px, let vector)? = sharp[url], vector || px > livePixels {
                        return (url, loadingURL != nil)
                    }
                    continue
                }
                // A private window's tab fetches nothing on its own (only its data: icons are used).
                guard !tab.incognito else { continue }
                if loadingURL == nil { loadSharp(url); loadingURL = url }
            }
        }
        return (nil, loadingURL != nil)
    }

    // MARK: - Each site's last sharp icon

    /// The sharp icon (an http(s) candidate URL, its image on disk) a tab of each site showed last, by
    /// "host/first-path-segment" and by host (without "www."), so Docs and Sheets on one host keep their own.
    private var siteSharpMap: [String: String]?
    private var siteSharpSaveQueued = false
    private var siteSharpFile: URL { sharpDir.appendingPathComponent("sites.json") }

    nonisolated static func siteKeys(_ page: String) -> [String] {
        guard let u = URL(string: page), ["http", "https"].contains(u.scheme?.lowercased() ?? ""),
              var host = u.host?.lowercased(), !host.isEmpty else { return [] }
        if host.hasPrefix("www.") { host.removeFirst(4) }
        let first = u.path.split(separator: "/").first.map(String.init)
        return (first.map { ["\(host)/\($0)"] } ?? []) + [host]
    }

    private func loadSiteSharp() -> [String: String] {
        if let m = siteSharpMap { return m }
        let m = (try? Data(contentsOf: siteSharpFile)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
        siteSharpMap = m
        return m
    }

    /// The site's last sharp icon for `page`, if its image is still here.
    private func siteSharp(for page: String) -> String? {
        let map = loadSiteSharp()
        for key in Self.siteKeys(page) {
            guard let url = map[key] else { continue }
            if sharp[url] == nil, let hit = readDisk(url) { sharp[url] = hit }
            if case .ready? = sharp[url] { return url }
        }
        return nil
    }

    private func rememberSiteSharp(_ url: String, page: String) {
        guard !url.hasPrefix("data:") else { return }   // only icons kept on disk
        var map = loadSiteSharp()
        var changed = false
        for key in Self.siteKeys(page) where map[key] != url { map[key] = url; changed = true }
        guard changed else { return }
        if map.count > 2000 { map = [:]; for key in Self.siteKeys(page) { map[key] = url } }
        siteSharpMap = map
        guard !siteSharpSaveQueued else { return }
        siteSharpSaveQueued = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self else { return }
            self.siteSharpSaveQueued = false
            guard let data = try? JSONEncoder().encode(self.siteSharpMap ?? [:]) else { return }
            try? FileManager.default.createDirectory(at: self.sharpDir, withIntermediateDirectories: true)
            try? data.write(to: self.siteSharpFile, options: .atomic)
        }
    }

    private static func decodeSharp(_ url: String) -> Sharp {
        guard let img = decodeDataURL(url) else { return .failed }
        return normalized(img)
    }

    /// The image redrawn at `sharpSide` (or its own size when smaller) with high-quality interpolation, so every
    /// surface draws one bitmap — an .ico's largest frame, an SVG rasterized sharp.
    private static func normalized(_ img: NSImage) -> Sharp {
        let vector = FaviconStore.isVector(img)
        let px = vector ? sharpSide : SiteIconChoice.pixels(img)
        guard px > 0 else { return .failed }
        let side = min(px, sharpSide)
        guard let png = FaviconStore.png(img, side: side), let rep = NSBitmapImageRep(data: png), !isBlank(rep),
              let out = NSImage(data: png) else { return .failed }
        out.size = NSSize(width: 16, height: 16)
        return .ready(out, pixels: side, vector: vector)
    }

    /// Drew (almost) nothing: macOS's SVG renderer skips some CSS (chatgpt.com's SVG sets its fill on `:root` from a
    /// <style>, and renders fully transparent), so such an icon is no sharper copy at all.
    nonisolated static func isBlank(_ rep: NSBitmapImageRep) -> Bool {
        let step = max(1, rep.pixelsWide / 32)
        var seen = 0, total = 0
        for y in stride(from: 0, to: rep.pixelsHigh, by: step) {
            for x in stride(from: 0, to: rep.pixelsWide, by: step) {
                total += 1
                if (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.1 { seen += 1 }
            }
        }
        return total == 0 || Double(seen) / Double(total) < 0.02
    }

    private func diskFile(_ url: String) -> URL {
        sharpDir.appendingPathComponent(SHA256.hash(data: Data(url.utf8)).map { String(format: "%02x", $0) }.joined() + ".png")
    }
    private var diskMisses: Set<String> = []
    private func readDisk(_ url: String) -> Sharp? {
        guard !url.hasPrefix("data:"), !diskMisses.contains(url) else { return nil }
        guard let data = try? Data(contentsOf: diskFile(url)), let img = NSImage(data: data) else {
            diskMisses.insert(url); return nil
        }
        let px = SiteIconChoice.pixels(img)
        img.size = NSSize(width: 16, height: 16)
        // Kept at sharpSide only when it came from vectors (or a bitmap that big): either way, sharp.
        return .ready(img, pixels: px, vector: px >= Self.sharpSide)
    }

    private func loadSharp(_ s: String) {
        guard !sharpLoading.contains(s), let url = URL(string: s), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
            if !sharpLoading.contains(s) { sharp[s] = .failed }
            return
        }
        sharpLoading.insert(s)
        Task { [weak self] in
            guard let self else { return }
            var result = Sharp.failed
            if let (data, resp) = try? await self.sharpSession.data(from: url),
               (resp as? HTTPURLResponse)?.statusCode == 200, data.count < 2_000_000, let img = NSImage(data: data) {
                result = Self.normalized(img)
            }
            self.sharpLoading.remove(s)
            if self.sharp.count > 400 { self.sharp.removeAll(keepingCapacity: true); self.tones.removeAll() }
            self.sharp[s] = result
            if case .ready(let img, _, _) = result, let rep = img.representations.first as? NSBitmapImageRep,
               let png = rep.representation(using: .png, properties: [:]) {
                try? FileManager.default.createDirectory(at: self.sharpDir, withIntermediateDirectories: true)
                try? png.write(to: self.diskFile(s), options: .atomic)
                self.diskMisses.remove(s)
            }
            self.sharpRevision += 1
        }
    }

    private init() {
        let dir = sharpDir
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 30) { Self.pruneSharpCache(dir) }
    }

    /// Drop sharp icons not fetched again in 60 days (each is a few KB; tabs that still show one re-fetch it).
    nonisolated static func pruneSharpCache(_ sharpDir: URL) {
        let fm = FileManager.default
        let files = (try? fm.contentsOfDirectory(at: sharpDir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for f in files {
            if let d = (try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
               -d.timeIntervalSinceNow > 60 * 86_400 { try? fm.removeItem(at: f) }
        }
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
    func remember(_ image: NSImage, tone: FaviconStore.Tone = .color, tab: UUID, live: String? = nil) {
        if lastShown[tab]?.image !== image || lastShown[tab]?.live != live { lastShown[tab] = (image, tone, live) }
    }
    /// The icon the tab's row showed last.
    func last(tab: UUID) -> (image: NSImage, tone: FaviconStore.Tone)? { lastShown[tab].map { ($0.image, $0.tone) } }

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
