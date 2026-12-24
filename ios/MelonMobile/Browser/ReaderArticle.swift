import Foundation

/// A page's article, extracted by a small readability pass in the page and rendered natively.
struct ReaderArticle: Equatable {
    enum Block: Equatable, Identifiable {
        case heading(String, level: Int)
        case paragraph(String)
        case quote(String)
        case listItem(String)
        case code(String)
        case image(URL, alt: String)
        var id: String {
            switch self {
            case .heading(let s, let l): "h\(l)\(s.hashValue)"
            case .paragraph(let s): "p\(s.hashValue)"
            case .quote(let s): "q\(s.hashValue)"
            case .listItem(let s): "li\(s.hashValue)"
            case .code(let s): "c\(s.hashValue)"
            case .image(let u, _): "img\(u.absoluteString.hashValue)"
            }
        }
    }
    var title: String
    var byline: String?
    var site: String?
    var blocks: [Block]

    /// Returns an object (not a JSON string): evaluateJavaScript bridges it to a dictionary.
    static var script: String { PageScripts.call("reader") }

    init?(js: Any?) {
        guard let d = js as? [String: Any], let raw = d["blocks"] as? [[String: Any]] else { return nil }
        title = d["title"] as? String ?? ""
        byline = (d["byline"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        site = d["site"] as? String
        blocks = raw.compactMap { b in
            let s = b["s"] as? String ?? ""
            switch b["t"] as? String {
            case "h": return .heading(s, level: b["l"] as? Int ?? 2)
            case "p": return .paragraph(s)
            case "q": return .quote(s)
            case "li": return .listItem(s)
            case "c": return .code(s)
            case "img": return URL(string: s).map { .image($0, alt: b["a"] as? String ?? "") }
            default: return nil
            }
        }
        // Too little text isn't an article.
        let words = blocks.reduce(0) { n, b in if case .paragraph(let s) = b { n + s.split(separator: " ").count } else { n } }
        if words < 60 { return nil }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
