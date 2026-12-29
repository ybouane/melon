import UIKit
import MelonKit

@MainActor
enum Clipboard {
    static func copy(_ text: String) { UIPasteboard.general.string = text }
}

/// The device's own Space (its tabs never leave it) is named after the device: "This iPad" on an iPad.
@MainActor
enum ThisDevice {
    static let isPad = UIDevice.current.userInterfaceIdiom == .pad
    /// Android shares these files; its tablets aren't iPads.
    static let isApple = true
    static var spaceName: String { isPad ? L("This iPad") : L("This Phone") }
    /// "phone" or "iPad", for sentences.
    static var noun: String { isPad ? "iPad" : "phone" }
    static var symbol: String { isPad ? "ipad" : "iphone" }
}
