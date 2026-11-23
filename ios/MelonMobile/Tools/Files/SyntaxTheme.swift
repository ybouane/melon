import UIKit
import MelonKit

/// The desktop editor's syntax palette (apps/browser-chrome/src/panes/editorTheme.ts): low-chroma, the same in every
/// Space, with light and dark variants. Comments use the faint text color, like Monaco's theme.
enum SyntaxTheme {
    private static func dyn(_ light: UInt32, _ dark: UInt32) -> UIColor {
        UIColor { $0.userInterfaceStyle == .dark ? rgb(dark) : rgb(light) }
    }

    private static func rgb(_ v: UInt32) -> UIColor {
        UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }

    static let text = UIColor.label
    static let keyword = dyn(0x7A4FA8, 0xB9A7E0)
    static let string = dyn(0x3D7A4E, 0xA3C99A)
    static let number = dyn(0x96600F, 0xD8B48A)
    static let type = dyn(0x1E6B85, 0x8FC0D4)
    static let tag = dyn(0x2B5F96, 0x8FB6DC)
    static let regexp = dyn(0xA64B4B, 0xD49A9A)
    static let comment = UIColor.tertiaryLabel.resolvedColorPreservingDynamic

    static func color(_ kind: SyntaxKind) -> UIColor {
        switch kind {
        case .keyword: keyword
        case .type: type
        case .string: string
        case .number: number
        case .comment: comment
        case .attribute: number
        case .tag: tag
        case .regexp: regexp
        case .variable: tag
        case .heading: keyword
        case .emphasis: number
        case .link: tag
        }
    }
}

private extension UIColor {
    /// `tertiaryLabel` is a little faint for comments on a phone; this keeps it dynamic but a touch stronger.
    var resolvedColorPreservingDynamic: UIColor {
        UIColor { traits in
            let base = UIColor.secondaryLabel.resolvedColor(with: traits)
            var w: CGFloat = 0, a: CGFloat = 0
            base.getWhite(&w, alpha: &a)
            return UIColor(white: w, alpha: a * 0.85)
        }
    }
}
