import MelonKit

/// An agent session's state in words, for VoiceOver and status lines (the Android app links this file).
enum AgentStatusText {
    static func label(_ s: AgentAmbient) -> String? {
        switch s {
        case .running: L("Working")
        case .needsYou: L("Needs you")
        case .doneUnseen: L("Has updates")
        case .idle: nil
        }
    }
}
