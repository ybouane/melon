import Foundation
import MelonKit

/// Every emoji with its name and category (Unicode's names and groups, from `unicode-emoji-json`, MIT; the same file as
/// the Mac's picker), for searching by name.
enum EmojiCatalog {
    struct Group: Identifiable { let name: String; let symbol: String; let emoji: [(e: String, name: String)]; var id: String { name } }

    /// The bundled `emoji-data.json` (Android reads it from its own assets).
    static var data: () -> Data? = { Bundle.main.url(forResource: "emoji-data", withExtension: "json").flatMap { try? Data(contentsOf: $0) } }

    static let groups: [Group] = {
        let symbols = ["Smileys": "face.smiling", "People": "hand.wave", "Nature": "leaf", "Food": "fork.knife", "Travel": "car",
                       "Activities": "soccerball", "Objects": "lightbulb", "Symbols": "heart", "Flags": "flag"]
        guard let data = data(),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return raw.compactMap { g in
            guard let name = g["group"] as? String, let list = g["emoji"] as? [[String]] else { return nil }
            return Group(name: name, symbol: symbols[name] ?? "circle", emoji: list.compactMap { $0.count == 2 ? ($0[0], $0[1]) : nil })
        }
    }()
    static let names: [String: String] = Dictionary(groups.flatMap { $0.emoji.map { ($0.e, $0.name) } }, uniquingKeysWith: { a, _ in a })

    /// Emoji whose name has a word starting with every word typed; the closest names first.
    static func search(_ query: String) -> [String] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        let q = words.joined(separator: " ")
        var hits: [(e: String, rank: Int, at: Int)] = []
        for g in groups {
            for (e, raw) in g.emoji {
                let name = raw.lowercased()
                let parts = name.split(whereSeparator: { " :,-".contains($0) }).map(String.init)
                guard words.allSatisfy({ w in parts.contains { $0.hasPrefix(w) } }) else { continue }
                let rank = name == q ? 0 : (parts.contains(q) && parts.count <= 2) ? 1 : name.hasPrefix(q) ? 2 : parts.contains(words[0]) ? 3 : 4
                hits.append((e, rank, hits.count))
            }
        }
        return hits.sorted { ($0.rank, $0.at) < ($1.rank, $1.at) }.map(\.e)
    }

    private static let recentKey = "melon.notes.recentEmoji"
    static var recent: [String] { Array((UserDefaults.standard.stringArray(forKey: recentKey) ?? []).prefix(16)) }
    static func remember(_ e: String) {
        UserDefaults.standard.set(Array(([e] + recent.filter { $0 != e }).prefix(16)), forKey: recentKey)
    }
}
