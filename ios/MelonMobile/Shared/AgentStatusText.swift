import MelonKit

/// An agent session's state in words, for VoiceOver and status lines (the Android app links this file).
enum AgentStatusText {
    static func label(_ s: AgentAmbient) -> String? {
        switch s {
        case .running: "Working"
        case .needsYou: "Needs you"
        case .doneUnseen: "Has updates"
        case .idle: nil
        }
    }
}
