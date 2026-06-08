import SwiftUI
import AppKit

/// Shared visual language for the native chrome (PLAN.md §4 design system). Tuned to read as a
/// refined, Arc-class browser: deep neutral surfaces, a per-Space accent, soft separators.
enum Theme {
    // Surfaces
    static let sidebarTop = Color(hex: 0x1A1C24)
    static let sidebarBottom = Color(hex: 0x14151C)
    static let elevated = Color.white.opacity(0.06)
    static let elevatedHover = Color.white.opacity(0.10)
    static let elevatedActive = Color.white.opacity(0.14)
    static let separator = Color.white.opacity(0.07)

    // Text
    static let text = Color(hex: 0xE7E9F0)
    static let textMuted = Color(hex: 0x9CA1B4)
    static let textFaint = Color(hex: 0x6B7080)

    // Status (ambient badges, §13.3)
    static let running = Color(hex: 0xE7B85B)
    static let needsYou = Color(hex: 0xE8924A)
    static let doneUnseen = Color(hex: 0x6FCF7F)

    static let radius: CGFloat = 9
    static let radiusSmall: CGFloat = 6

    /// Resolve a Space's accent (hex string like "#7AC74F") into a Color, with a default melon green.
    static func accent(_ hex: String?) -> Color {
        guard let hex, let v = UInt32(hex.replacingOccurrences(of: "#", with: ""), radix: 16) else {
            return Color(hex: 0x7AC74F)
        }
        return Color(hex: v)
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB,
                  red: Double((hex >> 16) & 0xFF) / 255,
                  green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255,
                  opacity: alpha)
    }
}

/// NSVisualEffectView wrapper for native vibrancy behind the chrome (PLAN.md §16 materials).
struct VisualEffect: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .sidebar
    var blending: NSVisualEffectView.BlendingMode = .behindWindow

    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = blending
        v.state = .active
        return v
    }
    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = material
        nsView.blendingMode = blending
    }
}
