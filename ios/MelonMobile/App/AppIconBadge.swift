import Foundation
import Observation
import UserNotifications
import MelonKit

/// The app icon's number: agent sessions that wait for you or finished something you haven't seen, in every Space (iOS
/// allows only its own red count there, not the Mac's coloured circle). It follows the sessions while the app runs and
/// stays as it was when the app goes to the background (Melon has no push notifications to change it then). Asks for
/// the badge permission the first time there is something to count.
@MainActor
final class AppIconBadge {
    static let shared = AppIconBadge()
    private var activity: AgentActivity?
    private var shown = -1
    private var asked = false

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
        let center = UNUserNotificationCenter.current()
        Task {
            let settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                guard n > 0, !asked else { return }
                asked = true
                guard (try? await center.requestAuthorization(options: [.badge])) == true else { return }
            } else if settings.badgeSetting != .enabled {
                return
            }
            try? await center.setBadgeCount(n)
            shown = n
        }
    }
}
