import Foundation

/// Tab-to-search for sites Chrome hasn't picked up. Chrome adds a site's search engine itself, but only from its
/// OpenSearch description seen on the site's ROOT page (or from a search form submitted there), so a site you only
/// ever reached deep links of has none. For such a site, when it's the command bar's highlighted result, this reads
/// the description from the site's home page once and keeps the result (or the miss) on disk.
///
/// Careful by design: only https, only hosts already in your history (the caller passes tab/history rows only), no
/// cookies, 3-second timeouts, at most 512 KB of HTML and 64 KB of description, and a search template on the same site.
@MainActor
final class OpenSearchDiscovery {
    static let shared = OpenSearchDiscovery()

    struct Found: Codable, Equatable {
        var name: String
        /// The results page with `%s` for the query.
        var template: String
        var icon: String?
    }
    private struct Entry: Codable { var found: Found?; var at: Double }

    private static let retryMissAfter: Double = 7 * 86_400, refreshAfter: Double = 30 * 86_400
    private let file = AppPaths.support.appendingPathComponent("opensearch.json")
    private var cache: [String: Entry]
    private var inFlight: Set<String> = []
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 3; c.timeoutIntervalForResource = 6
        c.httpCookieAcceptPolicy = .never; c.httpShouldSetCookies = false
        c.httpAdditionalHeaders = ["Accept": "text/html,application/opensearchdescription+xml;q=0.9,*/*;q=0.5"]
        return URLSession(configuration: c)
    }()

    private init() {
        cache = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([String: Entry].self, from: $0) } ?? [:]
    }

    /// Every engine found so far, as tab-to-search engines.
    var engines: [KeywordEngine] {
        cache.compactMap { host, e in e.found.map { Self.engine($0, host: host) } }.sorted { $0.keyword < $1.keyword }
    }

    nonisolated static func engine(_ f: Found, host: String) -> KeywordEngine {
        var e = KeywordEngine(name: f.name, keyword: host, faviconURL: f.icon, detected: true)
        e.fallbackTemplate = f.template
        return e
    }

    /// Look for `host`'s search engine unless it was looked for recently; `done` gets it when one is found.
    func discover(host rawHost: String, done: @escaping (KeywordEngine) -> Void) {
        let host = Self.bare(rawHost)
        guard !host.isEmpty, host.contains("."), !inFlight.contains(host) else { return }
        let now = Date().timeIntervalSince1970
        if let e = cache[host] {
            if let f = e.found { done(Self.engine(f, host: host)) }
            if now - e.at < (e.found == nil ? Self.retryMissAfter : Self.refreshAfter) { return }
        }
        inFlight.insert(host)
        Task { @MainActor in
            let found = await fetch(host: host)
            inFlight.remove(host)
            cache[host] = Entry(found: found, at: Date().timeIntervalSince1970)
            if let data = try? JSONEncoder().encode(cache) { try? data.write(to: file, options: .atomic) }
            if let found { done(Self.engine(found, host: host)) }
        }
    }

    private func fetch(host: String) async -> Found? {
        // The home page as the site serves it (www. or not), then its first description that names a search on the site.
        for origin in ["https://\(host)/", "https://www.\(host)/"] {
            guard let url = URL(string: origin), let (html, final) = await get(url, max: 512 * 1024) else { continue }
            let text = String(data: html, encoding: .utf8) ?? String(data: html, encoding: .isoLatin1) ?? ""
            for link in Self.descriptionLinks(html: text, base: final).prefix(2) {
                guard let (xml, _) = await get(link, max: 64 * 1024), let d = Self.parse(xml),
                      let f = Self.found(d, site: host) else { continue }
                return f
            }
            return nil
        }
        return nil
    }

    private func get(_ url: URL, max: Int) async -> (Data, URL)? {
        guard url.scheme == "https", let (bytes, resp) = try? await session.bytes(from: url),
              let http = resp as? HTTPURLResponse, http.statusCode == 200, let final = http.url, final.scheme == "https" else { return nil }
        var data = Data()
        do {
            for try await b in bytes {
                data.append(b)
                if data.count >= max { break }
            }
        } catch { return nil }
        return (data, final)
    }

    // MARK: Parsing (pure; OpenSearchTests)

    /// The OpenSearch descriptions a page links to (`<link rel="search" type="application/opensearchdescription+xml">`),
    /// https only.
    nonisolated static func descriptionLinks(html: String, base: URL) -> [URL] {
        guard let linkRx = try? NSRegularExpression(pattern: "<link\\b[^>]*>", options: .caseInsensitive) else { return [] }
        var out: [URL] = []
        for m in linkRx.matches(in: html, range: NSRange(html.startIndex..., in: html)) {
            guard let r = Range(m.range, in: html) else { continue }
            let tag = String(html[r])
            guard let rel = attr(tag, "rel")?.lowercased(), rel.split(separator: " ").contains("search"),
                  attr(tag, "type")?.lowercased() == "application/opensearchdescription+xml",
                  let href = attr(tag, "href"),
                  let url = URL(string: href.replacingOccurrences(of: "&amp;", with: "&"), relativeTo: base)?.absoluteURL,
                  url.scheme == "https", !out.contains(url) else { continue }
            out.append(url)
        }
        return out
    }

    struct Description: Equatable {
        var shortName: String
        /// The `text/html` Url template (OpenSearch syntax: `{searchTerms}`, `{startPage?}` …).
        var template: String
        var image: String?
    }

    /// Reads an OpenSearch description document.
    nonisolated static func parse(_ data: Data) -> Description? {
        let p = DescriptionParser()
        let x = XMLParser(data: data)
        x.shouldResolveExternalEntities = false
        x.delegate = p
        _ = x.parse()
        guard let t = p.template, !p.shortName.isEmpty else { return nil }
        return Description(shortName: p.shortName.trimmingCharacters(in: .whitespacesAndNewlines), template: t, image: p.image)
    }

    /// A usable engine from a description: an https results page on the site itself (or a subdomain of it), whose
    /// template only needs the search terms (other parameters are optional or have a fixed value).
    nonisolated static func found(_ d: Description, site: String) -> Found? {
        guard let t = template(d.template),
              let host = URLComponents(string: t.replacingOccurrences(of: "%s", with: "q"))?.host?.lowercased(),
              t.hasPrefix("https://"), sameSite(bare(host), bare(site)) else { return nil }
        let name = d.shortName.isEmpty ? site : String(d.shortName.prefix(40))
        let icon = d.image.flatMap { URL(string: $0) }.flatMap { $0.scheme == "https" ? $0.absoluteString : nil }
        return Found(name: name, template: t, icon: icon)
    }

    /// OpenSearch template → Melon's `%s` template; nil when a required parameter can't be filled.
    nonisolated static func template(_ t: String) -> String? {
        guard t.contains("{searchTerms}") else { return nil }
        let fixed = ["inputEncoding": "UTF-8", "outputEncoding": "UTF-8", "language": "*", "count": "20",
                     "startIndex": "1", "startPage": "1"]
        guard let rx = try? NSRegularExpression(pattern: "\\{([A-Za-z:]+)(\\??)\\}") else { return nil }
        var out = "", last = t.startIndex
        for m in rx.matches(in: t, range: NSRange(t.startIndex..., in: t)) {
            guard let r = Range(m.range, in: t), let nr = Range(m.range(at: 1), in: t), let qr = Range(m.range(at: 2), in: t) else { continue }
            out += t[last..<r.lowerBound]
            let name = String(t[nr])
            if name == "searchTerms" { out += "%s" }
            else if let v = fixed[name] { out += v }
            else if t[qr].isEmpty { return nil }   // a required parameter we can't fill
            last = r.upperBound
        }
        out += t[last...]
        return out
    }

    nonisolated static func bare(_ h: String) -> String {
        let h = h.lowercased()
        return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    }

    /// Whether two hosts (without "www.") are the same site: equal, or one a subdomain of the other.
    nonisolated static func sameSite(_ a: String, _ b: String) -> Bool {
        if a == b { return true }
        let (long, short) = a.count > b.count ? (a, b) : (b, a)
        return short.contains(".") && long.hasSuffix("." + short)
    }

    nonisolated private static func attr(_ tag: String, _ name: String) -> String? {
        let p = "\\b\(name)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))"
        guard let rx = try? NSRegularExpression(pattern: p, options: .caseInsensitive),
              let m = rx.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)) else { return nil }
        for i in 1...3 { if let r = Range(m.range(at: i), in: tag) { return String(tag[r]) } }
        return nil
    }
}

private final class DescriptionParser: NSObject, XMLParserDelegate {
    var shortName = "", template: String?, image: String?
    private var text = "", inShortName = false, inImage = false

    func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?,
                attributes a: [String: String] = [:]) {
        let local = name.split(separator: ":").last.map(String.init) ?? name
        switch local {
        case "ShortName": inShortName = true; text = ""
        case "Image": inImage = true; text = ""
        case "Url":
            let type = a["type"]?.lowercased() ?? ""
            let method = a["method"]?.lowercased() ?? "get"
            if template == nil, type == "text/html", method == "get", let t = a["template"] { template = t }
        default: break
        }
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) { if inShortName || inImage { text += string } }
    func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
        let local = name.split(separator: ":").last.map(String.init) ?? name
        if local == "ShortName" { shortName = text; inShortName = false }
        if local == "Image" {
            let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
            // The first https image (the one Melon can show), else the first one given.
            if !s.isEmpty, image == nil || (!image!.hasPrefix("https://") && s.hasPrefix("https://")) { image = s }
            inImage = false
        }
    }
}
