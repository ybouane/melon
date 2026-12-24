import UIKit
import MelonKit

/// `CodeStyle`'s syntax palette as UIKit colors. Comments use the faint text color, like Monaco's theme.
enum SyntaxTheme {
    private static func dyn(_ light: UInt32, _ dark: UInt32) -> UIColor {
        UIColor { $0.userInterfaceStyle == .dark ? rgb(dark) : rgb(light) }
    }

    private static func rgb(_ v: UInt32) -> UIColor {
        UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }

    static let text = UIColor.label
    static let comment = UIColor.tertiaryLabel.resolvedColorPreservingDynamic

    static func color(_ kind: SyntaxKind) -> UIColor {
        guard let c = CodeStyle.color(kind) else { return comment }
        return dyn(c.light, c.dark)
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
