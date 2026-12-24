import Foundation
import MelonKit

/// The code editor's rules that aren't drawing (Android's editor uses the same): the desktop editor's syntax palette
/// (apps/browser-chrome/src/panes/editorTheme.ts), low-chroma and the same in every Space, and what Tab inserts.
enum CodeStyle {
    /// A token's color as 0xRRGGBB, light and dark; nil for comments, which take the platform's faint text color.
    static func color(_ kind: SyntaxKind) -> (light: UInt32, dark: UInt32)? {
        let keyword: (UInt32, UInt32) = (0x7A4FA8, 0xB9A7E0)
        let string: (UInt32, UInt32) = (0x3D7A4E, 0xA3C99A)
        let number: (UInt32, UInt32) = (0x96600F, 0xD8B48A)
        let type: (UInt32, UInt32) = (0x1E6B85, 0x8FC0D4)
        let tag: (UInt32, UInt32) = (0x2B5F96, 0x8FB6DC)
        let regexp: (UInt32, UInt32) = (0xA64B4B, 0xD49A9A)
        return switch kind {
        case .keyword, .heading: keyword
        case .type: type
        case .string: string
        case .number, .attribute, .emphasis: number
        case .tag, .variable, .link: tag
        case .regexp: regexp
        case .comment: nil
        }
    }

    /// The file's own indent: a tab if it indents with tabs, else four spaces (two when it mostly uses two).
    static func indent(for sample: String) -> String {
        var tabs = 0, two = 0, four = 0
        for line in sample.split(separator: "\n", omittingEmptySubsequences: true).prefix(400) {
            if line.hasPrefix("\t") { tabs += 1 } else if line.hasPrefix("    ") { four += 1 } else if line.hasPrefix("  ") { two += 1 }
        }
        return tabs > two + four ? "\t" : (two > four ? "  " : "    ")
    }
}
