import SwiftUI
import MelonKit

/// The agent badge, as on the desktop's tab and Space icons: a spinning ring while an agent works, an orange dot when
/// it waits on you (a permission, a question, an error), a green dot when a finished turn hasn't been looked at yet.
struct AgentStatusDot: View {
    let status: AgentAmbient
    var size: CGFloat = 8
    /// The surface behind the icon, drawn as a rim so the badge reads over anything.
    var backing: Color = Color(.systemBackground)
    @State private var spin = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let running = Color(red: 0xE7 / 255, green: 0xB8 / 255, blue: 0x5B / 255)
    static let needsYou = Color(red: 0xE8 / 255, green: 0x92 / 255, blue: 0x4A / 255)
    static let doneUnseen = Color(red: 0x6F / 255, green: 0xCF / 255, blue: 0x7F / 255)

    var body: some View {
        ZStack {
            if status != .idle { Circle().fill(backing).frame(width: size + 3, height: size + 3) }
            switch status {
            case .running:
                Circle().trim(from: 0, to: 0.72)
                    .stroke(Self.running, style: StrokeStyle(lineWidth: max(1.4, size * 0.24), lineCap: .round))
                    .frame(width: size - 1, height: size - 1)
                    .rotationEffect(.degrees(spin ? 360 : 0))
                    .animation(reduceMotion ? nil : .linear(duration: 0.9).repeatForever(autoreverses: false), value: spin)
                    .onAppear { spin = true }
            case .needsYou: Circle().fill(Self.needsYou).frame(width: size, height: size)
            case .doneUnseen: Circle().fill(Self.doneUnseen).frame(width: size, height: size)
            case .idle: EmptyView()
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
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
