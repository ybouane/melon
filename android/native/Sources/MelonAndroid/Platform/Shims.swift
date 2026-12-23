import Foundation
import MelonKit

// Android versions of the small platform pieces the iOS app's models call.

enum Haptics {
    static func tap() { Bridge.host("haptic", ["kind": "tap"]) }
    static func select() { Bridge.host("haptic", ["kind": "select"]) }
    static func success() { Bridge.host("haptic", ["kind": "success"]) }
}

enum Keyboard {
    static func dismiss() { Bridge.host("keyboard.dismiss") }
}

enum Clipboard {
    static func copy(_ text: String) { Bridge.host("clipboard.copy", ["text": text]) }
}

/// The device's own Space is named after it, as on iOS.
enum ThisDevice {
    static var isPad = false
    static var spaceName: String { isPad ? "This Tablet" : "This Phone" }
    static var noun: String { isPad ? "tablet" : "phone" }
    static var symbol: String { isPad ? "ipad" : "iphone" }
}

/// SwiftUI's animation calls: Compose animates from the state change itself.
struct Animation {
    static var snappy: Animation { Animation() }
    static func spring(response: Double, dampingFraction: Double) -> Animation { Animation() }
}

@discardableResult
func withAnimation<T>(_ animation: Animation? = nil, _ body: () throws -> T) rethrows -> T { try body() }

enum ColorScheme { case light, dark }

enum MeshTone {
    static func average(_ t: SpaceTheme) -> SpaceColors.RGB {
        let key = "\(t.accentHex ?? "-")/\(t.accent2Hex ?? "-")/\(t.isLight)"
        if let hit = cache[key] { return hit }
        let average = SpaceColors.meshAverage(t.accentHex, hex2: t.accent2Hex, light: t.isLight)
        cache[key] = average
        return average
    }
    private static var cache: [String: SpaceColors.RGB] = [:]
}

/// Unread agent work. TODO(agents): a notification badge.
final class AppIconBadge {
    static let shared = AppIconBadge()
    func follow(_ activity: AgentActivity) {}
}

/// The demo's pictures, drawn by Kotlin the way iOS draws them.
nonisolated enum DemoImages {
    static func card(_ path: String) -> Data { Bridge.sync("demo.image", Data(path.utf8)) ?? Data() }
    static var sample: Data { Bridge.sync("demo.image.sample") ?? Data() }
}

/// Site icons. TODO(browser): fetch and keep them as iOS's FaviconStore does.
final class FaviconStore {
    static let shared = FaviconStore()
    func clear() { Bridge.host("favicons.clear") }
}
