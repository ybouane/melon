import Foundation
import WebKit

/// The JavaScript Melon injects into pages lives in `.js` files (Browser/Scripts) that the Android app ships too. Each is
/// a function expression; the app calls it with its own arguments.
enum PageScripts {
    private static var cache: [String: String] = [:]

    static func source(_ name: String) -> String {
        if let hit = cache[name] { return hit }
        guard let url = Bundle.main.url(forResource: name, withExtension: "js"),
              let text = try? String(contentsOf: url, encoding: .utf8) else {
            assertionFailure("Missing page script \(name).js")
            return "(function () {})"
        }
        cache[name] = text
        return text
    }

    /// The script file's function, called with `arguments` (JavaScript source).
    static func call(_ name: String, _ arguments: String = "") -> String {
        "(\(source(name))\n)(\(arguments));"
    }
}
