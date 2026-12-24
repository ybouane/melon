import CoreLocation
import UserNotifications
import WebKit

/// WebKit has no delegate for location, notifications or clipboard reads, so a script at the start of every frame stands in:
/// it asks Melon (the same Don't Allow / Allow Once / Always Allow prompt as the camera, remembered per site), and only
/// then lets the page reach the real API (or, for notifications, which WebKit on iPhone doesn't have, Melon's own).
@MainActor
final class SitePermissionBridge: NSObject {
    static let handlerName = "melonPerm"
    weak var page: WebPage?

    static let script = WKUserScript(source: PageScripts.call("site-permissions", """
    (m) => { try { return window.webkit.messageHandlers.melonPerm.postMessage(m); } catch (e) { return Promise.resolve(false); } }, {}
    """), injectionTime: .atDocumentStart, forMainFrameOnly: false)
}

extension SitePermissionBridge: WKScriptMessageHandlerWithReply {
    nonisolated func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage,
                                           replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let body = message.body as? [String: Any] ?? [:]
        let origin = message.frameInfo.securityOrigin
        MainActor.assumeIsolated {
            guard let page else { replyHandler(false, nil); return }
            Task { @MainActor in replyHandler(await self.handle(body, origin: origin, page: page), nil) }
        }
    }

    private func handle(_ body: [String: Any], origin: WKSecurityOrigin, page: WebPage) async -> Any {
        switch body["kind"] as? String {
        case "geolocation":
            return await page.decideSite([.location], origin: origin) == .grant
        case "notificationState":
            if SiteSettings.shared.permission(.notifications, for: page.siteURL(origin)) == false { return "denied" }
            let s = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            let allowed = SiteSettings.shared.permission(.notifications, for: page.siteURL(origin)) == true
            return allowed && (s == .authorized || s == .provisional || s == .ephemeral) ? "granted" : "default"
        case "notifications":
            return await page.decideSite([.notifications], origin: origin) == .grant ? "granted" : "denied"
        case "notify":
            guard SiteSettings.shared.permission(.notifications, for: page.siteURL(origin)) == true else { return false }
            let content = UNMutableNotificationContent()
            content.title = (body["title"] as? String) ?? ""
            content.body = (body["body"] as? String) ?? ""
            content.subtitle = origin.host
            content.sound = .default
            let id = (body["tag"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
            try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
            return true
        default:
            return false
        }
    }
}

/// Lets a notification a site made appear as a banner while Melon is open (iOS hides them from the foreground app otherwise).
final class SiteNotificationPresenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = SiteNotificationPresenter()
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }
}
