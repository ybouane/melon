import SwiftUI
import MelonKit

/// The agent badge, the same as on the Mac's tabs, Spaces and Dock icon: top-right of the icon, its colour says what
/// happened (amber waiting for you, red stopped with an error, green finished and not seen) and white while it only
/// works; the glyph says what's going on now ("!" when it waits for you, a spinner while any agent runs, "!" on red).
/// The same in light and dark mode, never the Space's colour. A rim in the surface's colour keeps it apart from the icon.
struct AgentStatusDot: View {
    let badge: AgentBadge
    var size: CGFloat = 9
    /// The surface behind the icon, drawn as a rim so the badge reads over anything.
    var backing: Color = Color(.systemBackground)

    init(badge: AgentBadge, size: CGFloat = 9, backing: Color = Color(.systemBackground)) {
        self.badge = badge
        self.size = size
        self.backing = backing
    }

    /// One session's badge.
    init(summary: AgentThreadSummary, size: CGFloat = 9, backing: Color = Color(.systemBackground)) {
        self.init(badge: summary.badge, size: size, backing: backing)
    }

    static let needsYou = Color(red: 1, green: 0.624, blue: 0.039)      // #FF9F0A
    static let failed = Color(red: 1, green: 0.271, blue: 0.227)        // #FF453A
    static let done = Color(red: 0.188, green: 0.820, blue: 0.345)      // #30D158

    private var fill: Color {
        switch badge.attention {
        case .needsYou: Self.needsYou
        case .failed: Self.failed
        case .done: Self.done
        case .none: .white
        }
    }
    private var ink: Color {
        switch badge.attention {
        case .failed: .white
        default: Color.black.opacity(0.85)
        }
    }

    var body: some View {
        if !badge.isEmpty {
            ZStack {
                Circle().fill(fill)
                // A white circle needs an edge to read on a light surface.
                if badge.attention == .none { Circle().strokeBorder(Color.black.opacity(0.18), lineWidth: 0.5) }
                if badge.attention == .needsYou || (badge.attention == .failed && !badge.running) {
                    Text("!").font(.system(size: size * 0.72, weight: .heavy, design: .rounded)).foregroundStyle(ink)
                } else if badge.running {
                    BadgeSpinner(color: ink, lineWidth: max(1.1, size * 0.15)).frame(width: size * 0.58, height: size * 0.58)
                }
            }
            .frame(width: size, height: size)
            .background(Circle().fill(backing).padding(-1.5))
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    /// Words for VoiceOver and status lines.
    static func label(_ s: AgentAmbient) -> String? {
        switch s {
        case .running: "Working"
        case .needsYou: "Needs you"
        case .doneUnseen: "Has updates"
        case .idle: nil
        }
    }
}

/// A small spinning arc (the badge's "working" glyph).
private struct BadgeSpinner: View {
    let color: Color
    let lineWidth: CGFloat
    @State private var spin = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        Circle().trim(from: 0, to: 0.7)
            .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
            .rotationEffect(.degrees(spin ? 360 : 0))
            .animation(reduceMotion ? nil : .linear(duration: 0.9).repeatForever(autoreverses: false), value: spin)
            .onAppear { spin = true }
    }
}
