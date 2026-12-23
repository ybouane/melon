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

    static let script = WKUserScript(source: #"""
    (function () {
      if (window.__melonPerm) return;
      Object.defineProperty(window, '__melonPerm', { value: true });
      var post = function (kind, extra) {
        try { return window.webkit.messageHandlers.melonPerm.postMessage(Object.assign({ kind: kind }, extra || {})); }
        catch (e) { return Promise.resolve(false); }
      };
      var blocked = function (err) {
        if (typeof err !== 'function') return;
        setTimeout(function () { err({ code: 1, message: 'User denied Geolocation', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }); }, 0);
      };
      // Location: ask first, then the real API (iOS adds its own one-time system prompt).
      try {
        var g = navigator.geolocation;
        if (g) {
          var cur = g.getCurrentPosition.bind(g), watch = g.watchPosition.bind(g), clear = g.clearWatch.bind(g);
          var n = 0, ids = {};
          g.getCurrentPosition = function (ok, err, opt) {
            post('geolocation').then(function (a) { if (a) cur(ok, err, opt); else blocked(err); }, function () { blocked(err); });
          };
          g.watchPosition = function (ok, err, opt) {
            var id = ++n;
            post('geolocation').then(function (a) { if (a) { if (id in ids) ids[id] = watch(ok, err, opt); } else blocked(err); }, function () { blocked(err); });
            ids[id] = null;
            return id;
          };
          g.clearWatch = function (id) { if (ids[id] != null) clear(ids[id]); delete ids[id]; };
        }
      } catch (e) {}
      // Clipboard reads: a site the person blocked gets a refusal; otherwise iOS's own Paste prompt decides.
      try {
        // The answer is a private variable the page can only set to "blocked", never back.
        var clipboardBlocked = false;
        Object.defineProperty(window, '__melonBlockClipboard', { value: function () { clipboardBlocked = true; } });
        var proto = window.Clipboard && window.Clipboard.prototype;
        if (proto) {
          ['readText', 'read'].forEach(function (m) {
            var real = proto[m];
            if (!real) return;
            // On the prototype, and fixed there: the page can't reach the real one around it.
            Object.defineProperty(proto, m, { configurable: false, writable: false, value: function () {
              // Synchronous, so the page's tap still counts as the gesture iOS's Paste prompt needs.
              if (clipboardBlocked) return Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError'));
              return real.apply(this, arguments);
            } });
          });
        }
      } catch (e) {}
      // Notifications: iPhone WebKit outside Home Screen apps has none, so Melon provides them (shown by iOS while Melon runs).
      if (typeof window.Notification === 'undefined') {
        var perm = 'default';
        var N = function (title, opts) {
          if (!(this instanceof N)) throw new TypeError("Failed to construct 'Notification': Please use the 'new' operator.");
          opts = opts || {};
          this.title = String(title); this.body = opts.body || ''; this.tag = opts.tag || ''; this.icon = opts.icon || '';
          this.data = opts.data; this.onclick = this.onshow = this.onclose = this.onerror = null;
          if (perm === 'granted') post('notify', { title: this.title, body: this.body, tag: this.tag });
        };
        N.prototype.close = function () {};
        N.prototype.addEventListener = N.prototype.removeEventListener = function () {};
        Object.defineProperty(N, 'permission', { get: function () { return perm; } });
        N.maxActions = 2;
        N.requestPermission = function (cb) {
          return post('notifications').then(function (r) { perm = r; if (typeof cb === 'function') cb(r); return r; });
        };
        window.Notification = N;
        post('notificationState').then(function (r) { perm = r; }, function () {});
      }
    })();
    """#, injectionTime: .atDocumentStart, forMainFrameOnly: false)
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
