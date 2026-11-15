import Foundation

/// Turns what was typed into the address field into a URL: a full URL, a bare domain, an IP/localhost, or a search.
enum URLInput {
    enum Resolved: Equatable {
        case url(URL)
        case search(String)
    }

    static func resolve(_ raw: String) -> Resolved? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if let url = directURL(text) { return .url(url) }
        return .search(text)
    }

    static func directURL(_ text: String) -> URL? {
        if text.contains(" ") { return nil }
        let lower = text.lowercased()
        for scheme in ["http://", "https://", "about:", "data:", "file://"] where lower.hasPrefix(scheme) {
            return URL(string: text)
        }
        if lower.hasPrefix("localhost") || lower.range(of: #"^\d{1,3}(\.\d{1,3}){3}(:\d+)?(/.*)?$"#, options: .regularExpression) != nil
            || lower.hasPrefix("[") {
            return URL(string: "http://\(text)")
        }
        // A bare host: labels separated by dots ending in an alphabetic TLD, optional port and path.
        let pattern = #"^([a-z0-9-]+\.)+[a-z][a-z0-9-]{1,62}(:\d+)?([/?#].*)?$"#
        if lower.range(of: pattern, options: .regularExpression) != nil {
            return URL(string: "https://\(text)")
        }
        return nil
    }

    /// The address shown for a URL: host + path, no scheme or `www.`.
    static func display(_ url: URL?) -> String {
        guard let url else { return "" }
        guard let host = url.host(percentEncoded: false) else { return url.absoluteString }
        var h = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if let port = url.port { h += ":\(port)" }
        let path = url.path(percentEncoded: false)
        return path.count > 1 ? h + path : h
    }
}
