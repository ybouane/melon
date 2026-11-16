import Foundation
import UserNotifications

/// Native macOS notifications for ambient agent status (PLAN.md §13.3): "needs you" / "finished",
/// so you can leave a Space and get pinged. UNUserNotificationCenter needs a bundle identifier,
/// so this no-ops gracefully for the unbundled `swift run` dev binary (logs instead) and works in
/// the distributed .app.
@MainActor
enum Notifier {
    static var available: Bool { Bundle.main.bundleIdentifier != nil }

    static func requestAuthorization() {
        guard available else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    static func post(title: String, body: String) {
        guard available else {
            NSLog("%@", "[Melon] notify: \(title) — \(body)")
            return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
