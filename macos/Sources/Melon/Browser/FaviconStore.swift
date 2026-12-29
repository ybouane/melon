import AppKit

/// Site icons for the start page, fetched from the site itself and kept on disk, so the new-tab page shows real icons
/// offline and instantly. Prefers the site's touch icon (a full-bleed, high-res square) and falls back to its favicon.
/// Fetches run without cookies and only for sites already in the history. Google's favicon service is asked only when
/// the user turned it on (Settings ▸ Privacy ▸ Google services) and the site itself has no usable icon.
@MainActor
final class FaviconStore: ObservableObject {
    static let shared = FaviconStore()

    enum Kind { case touch, favicon }
    struct Icon { var dataURI: String; var kind: Kind }
    /// A single-colour glyph icon (GitHub's white or black mark) that vanishes on a background of its own tone.
    enum Tone { case color, white, black }
    struct Native { var image: NSImage; var kind: Kind; var tone: Tone }

    /// Bumped when an icon lands on disk, so views showing a placeholder pick it up.
    @Published private(set) var revision = 0
    private var natives: [String: Native?] = [:]

    private let dir = AppPaths.support.appendingPathComponent(t("Favicons"), isDirectory: true)
    private var inFlight: Set<String> = []
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 8
        c.httpShouldSetCookies = false
        c.httpAdditionalHeaders = ["Accept": "text/html,image/*;q=0.9,*/*;q=0.5"]
        return URLSession(configuration: c)
    }()
    private static let refreshAfter: TimeInterval = 30 * 86_400
    private static let retryMissAfter: TimeInterval = 7 * 86_400

    /// The stored icon for `host`, as a data URI ready for the start page.
    func icon(host: String) -> Icon? {
        let key = Self.key(host)
        for (suffix, kind) in [("touch.png", Kind.touch), ("png", Kind.favicon)] {
            if let data = try? Data(contentsOf: dir.appendingPathComponent("\(key).\(suffix)")) {
                return Icon(dataURI: "data:image/png;base64," + data.base64EncodedString(), kind: kind)
            }
        }
        return nil
    }

    /// The stored icon for `pageURL`'s site as an image (memory-cached); nil, and a background fetch, when there's none yet.
    func native(pageURL: String) -> Native? {
        guard let host = URL(string: pageURL)?.host, !host.isEmpty else { return nil }
        let key = Self.key(host)
        if let hit = natives[key] { return hit }
        var found: Native?
        for (suffix, kind) in [("touch.png", Kind.touch), ("png", Kind.favicon)] {
            if let img = NSImage(contentsOf: dir.appendingPathComponent("\(key).\(suffix)")) {
                found = Native(image: img, kind: kind, tone: Self.tone(img)); break
            }
        }
        natives[key] = found
        warm(pageURL: pageURL)
        return found
    }

    /// Fetch `pageURL`'s site icon in the background unless a fresh one (or a recent miss) is already on disk.
    func warm(pageURL: String) {
        guard let u = URL(string: pageURL), u.scheme == "https" || u.scheme == "http", let host = u.host, !host.isEmpty else { return }
        let key = Self.key(host)
        guard !inFlight.contains(key), needsFetch(key) else { return }
        inFlight.insert(key)
        let origin = URL(string: "\(u.scheme!)://\(host)/")!
        Task {
            let found = await fetchIcon(origin: origin)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            for s in ["touch.png", "png", "miss"] { try? FileManager.default.removeItem(at: dir.appendingPathComponent("\(key).\(s)")) }
            if let (png, kind) = found {
                try? png.write(to: dir.appendingPathComponent("\(key).\(kind == .touch ? "touch.png" : "png")"), options: .atomic)
            } else {
                try? Data().write(to: dir.appendingPathComponent("\(key).miss"))
            }
            inFlight.remove(key)
            natives[key] = nil
            if found != nil { revision += 1 }
        }
    }

    /// Forget the sites that had no icon of their own, so they're tried again (Google's favicon service was turned on).
    func retryMisses() {
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        for f in files where f.pathExtension == "miss" { try? FileManager.default.removeItem(at: f) }
        natives = [:]
        revision += 1
    }

    private func needsFetch(_ key: String) -> Bool {
        let fm = FileManager.default
        func age(_ s: String) -> TimeInterval? {
            (try? fm.attributesOfItem(atPath: dir.appendingPathComponent("\(key).\(s)").path)[.modificationDate] as? Date)
                .map { -$0.timeIntervalSinceNow }
        }
        if let a = age("touch.png") ?? age("png") { return a > Self.refreshAfter }
        if let a = age("miss") { return a > Self.retryMissAfter }
        return true
    }

    /// Candidates in order: the page's declared touch icons and icons (largest first), then the conventional paths.
    private func fetchIcon(origin: URL) async -> (Data, Kind)? {
        var candidates: [(URL, Kind)] = []
        if let (data, resp) = try? await session.data(from: origin), let final = resp.url, Self.sameSite(origin, final),
           let html = String(data: data.prefix(256 * 1024), encoding: .utf8) ?? String(data: data.prefix(256 * 1024), encoding: .isoLatin1) {
            candidates += Self.declaredIcons(html: html, base: final)
        }
        candidates.append((origin.appendingPathComponent("apple-touch-icon.png"), .touch))
        candidates.append((origin.appendingPathComponent("favicon.ico"), .favicon))
        if Prefs.shared.googleFavicons, let host = origin.host,
           let g = URL(string: "https://www.google.com/s2/favicons?sz=128&domain=\(host)") {
            candidates.append((g, .touch))
        }
        var seen = Set<URL>()
        for (url, kind) in candidates where seen.insert(url).inserted {
            guard let (data, resp) = try? await session.data(from: url), (resp as? HTTPURLResponse)?.statusCode == 200,
                  data.count < 2_000_000, let img = NSImage(data: data) else { continue }
            let side = Self.isVector(img) ? 512 : Self.pixelSide(img)
            guard side >= 16 else { continue }
            // A touch icon only reads as a full-bleed tile when it's big enough; small ones go on a plate like a favicon.
            let k: Kind = kind == .touch && side >= 96 ? .touch : .favicon
            // Never stored bigger than it is: a 16-pixel favicon.ico blown up to 64 looked sharp to every size check
            // (and blurry on screen).
            if let png = Self.png(img, side: k == .touch ? 120 : min(64, side)) { return (png, k) }
        }
        return nil
    }

    static func declaredIcons(html: String, base: URL) -> [(URL, Kind)] {
        guard let linkRx = try? NSRegularExpression(pattern: "<link\\b[^>]*>", options: .caseInsensitive) else { return [] }
        func attr(_ tag: String, _ name: String) -> String? {
            let p = "\\b\(name)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))"
            guard let rx = try? NSRegularExpression(pattern: p, options: .caseInsensitive),
                  let m = rx.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)) else { return nil }
            for i in 1...3 { if let r = Range(m.range(at: i), in: tag) { return String(tag[r]) } }
            return nil
        }
        var out: [(URL, Kind, Int)] = []
        for m in linkRx.matches(in: html, range: NSRange(html.startIndex..., in: html)) {
            guard let r = Range(m.range, in: html) else { continue }
            let tag = String(html[r])
            guard let rel = attr(tag, "rel")?.lowercased(), let href = attr(tag, "href"),
                  let url = URL(string: href.replacingOccurrences(of: "&amp;", with: "&"), relativeTo: base)?.absoluteURL,
                  url.scheme == "https" || url.scheme == "http" else { continue }
            let size = iconSize(sizes: attr(tag, "sizes"), type: attr(tag, "type"), url: url)
            let rels = rel.split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\n" })
            if rels.contains(where: { $0.hasPrefix("apple-touch-icon") }) { out.append((url, .touch, max(size, 180))) }
            else if rels.contains("icon") { out.append((url, .favicon, size)) }
        }
        return out.sorted { ($0.1 == .touch ? 1 : 0, $0.2) > ($1.1 == .touch ? 1 : 0, $1.2) }.map { ($0.0, $0.1) }
    }

    /// A declared icon's size for ranking: the largest of its `sizes`; an SVG (or `sizes="any"`) scales to any size,
    /// so it ranks above every bitmap; 0 when it says nothing.
    static func iconSize(sizes: String?, type: String?, url: URL) -> Int {
        let vector = type?.lowercased().contains("svg") == true || url.pathExtension.lowercased() == "svg"
            || url.absoluteString.lowercased().hasPrefix("data:image/svg")
        let tokens = (sizes ?? "").lowercased().split(whereSeparator: { $0 == " " || $0 == "," })
        if vector || tokens.contains("any") { return 4096 }
        return tokens.compactMap { Int($0.split(separator: "x").first ?? "") }.max() ?? 0
    }

    /// The root page didn't redirect to another site (mail.example.com → accounts.example.com would otherwise store
    /// the sign-in page's icon for the mail host). "www." on either side is the same site.
    static func sameSite(_ a: URL, _ b: URL) -> Bool {
        guard let ha = a.host, let hb = b.host else { return false }
        return key(ha) == key(hb)
    }

    /// The image is drawn from vectors (an SVG): it has no pixel size of its own and rasterizes sharp at any size.
    static func isVector(_ img: NSImage) -> Bool {
        !img.representations.isEmpty && !img.representations.contains { $0 is NSBitmapImageRep }
            && img.representations.allSatisfy { $0.pixelsWide <= 0 || String(describing: type(of: $0)).contains("SVG") }
    }

    /// Whether the icon is a near-monochrome white or black glyph (judged over its opaque pixels).
    static func tone(_ img: NSImage) -> Tone {
        guard let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil),
              let rep = Optional(NSBitmapImageRep(cgImage: cg)) else { return .color }
        var n = 0.0, total = 0.0, sat = 0.0, bri = 0.0
        let step = max(1, rep.pixelsWide / 24)
        for y in stride(from: 0, to: rep.pixelsHigh, by: step) {
            for x in stride(from: 0, to: rep.pixelsWide, by: step) {
                total += 1
                guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), c.alphaComponent > 0.5 else { continue }
                // Chroma, not HSB saturation: near-black pixels report a high saturation from tiny tints.
                let hi = max(c.redComponent, c.greenComponent, c.blueComponent), lo = min(c.redComponent, c.greenComponent, c.blueComponent)
                n += 1; sat += Double(hi - lo); bri += Double(c.brightnessComponent)
            }
        }
        // Only a glyph on transparency counts; an opaque square (Wikipedia's white tile) carries its own background.
        guard n > 0, n / total < 0.8, sat / n < 0.1 else { return .color }
        return bri / n > 0.8 ? .white : bri / n < 0.35 ? .black : .color
    }

    private static func pixelSide(_ img: NSImage) -> Int {
        let reps = img.representations.map { min($0.pixelsWide, $0.pixelsHigh) }.filter { $0 > 0 }
        return reps.max() ?? Int(min(img.size.width, img.size.height))
    }

    static func png(_ img: NSImage, side: Int) -> Data? {
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8,
                                         samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                         bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSGraphicsContext.current?.imageInterpolation = .high
        img.draw(in: NSRect(x: 0, y: 0, width: side, height: side), from: .zero, operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    static func key(_ host: String) -> String {
        var h = host.lowercased()
        if h.hasPrefix("www.") { h.removeFirst(4) }
        return String(h.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" ? $0 : "_" })
    }
}
