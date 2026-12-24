import Foundation

/// The JavaScript Melon injects into pages: the iOS app's `.js` files (Browser/Scripts), shipped as assets. Each is a
/// function expression; the app calls it with its own arguments.
enum PageScripts {
    private static var cache: [String: String] = [:]

    static func source(_ name: String) -> String {
        if let hit = cache[name] { return hit }
        guard let data = Bridge.sync("asset.text", Data("page-scripts/\(name).js".utf8)), !data.isEmpty else {
            assertionFailure("Missing page script \(name).js")
            return "(function () {})"
        }
        let text = String(decoding: data, as: UTF8.self)
        cache[name] = text
        return text
    }

    /// The script file's function, called with `arguments` (JavaScript source).
    static func call(_ name: String, _ arguments: String = "") -> String {
        "(\(source(name))\n)(\(arguments));"
    }
}
