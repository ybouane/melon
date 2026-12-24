import Foundation
import MelonKit
import Observation

/// The app icon's badge: agent sessions that wait for you or finished something you haven't seen. Android badges an icon
/// through a notification, so Kotlin keeps the number and shows it while the app is away.
final class AppIconBadge {
    static let shared = AppIconBadge()
    private var activity: AgentActivity?
    private var shown = -1

    func follow(_ activity: AgentActivity) {
        guard self.activity !== activity else { return update() }
        self.activity = activity
        observe()
    }

    private func observe() {
        guard let activity else { return }
        withObservationTracking { _ = activity.unreadCount } onChange: { [weak self] in
            Task { @MainActor in
                self?.update()
                self?.observe()
            }
        }
        update()
    }

    private func update() {
        guard let n = activity?.unreadCount, n != shown else { return }
        shown = n
        Bridge.host("badge.set", ["count": n])
    }
}
