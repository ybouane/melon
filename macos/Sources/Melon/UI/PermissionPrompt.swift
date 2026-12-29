import AppKit
import SwiftUI
import UserNotifications

/// Per-Space web permissions (clipboard · camera · microphone · location · notifications · MIDI · …),
/// Chrome/Arc style. The live request and the per-site state both surface in the address-bar TOOL MENU
/// popover (BrowserControls), not a separate floating card:
///   • `PermissionStore` holds the requests (one shown at a time, only while its tab is on screen) and routes the
///     decision to the engine, which persists it per Profile (= per Space).
///   • `PermissionPromptController.install()` wires the engine observers into the store.
///   • `PermissionMeta` maps every permission key (both the live-request keys and the settings keys) to
///     a human label + SF Symbol, so all browser permissions are handled, not just a few.

@MainActor
final class PermissionStore: ObservableObject {
    static let shared = PermissionStore()

    /// `tabId` is the tab the request came from (nil only with an engine that doesn't say which tab asked).
    struct Pending: Identifiable, Equatable {
        let id: String; let origin: String; let kinds: [String]; let tabId: UUID?
        /// Chrome can grant it for this visit only.
        let canAllowOnce: Bool
    }

    /// The request shown now (drives the requesting tab's tool-menu popover to pop open). Only ever one whose tab is
    /// on screen: the focused tab of a visible, unminimized window of a visible app. Chrome holds a hidden tab's request
    /// the same way, until the tab is shown again.
    @Published private(set) var pending: Pending?
    /// Bumped on each Allow/Block, so the per-site lists showing a decided state read it again.
    @Published private(set) var decisions = 0

    private struct Request {
        let id: String, origin: String, kinds: [String]
        /// The requesting tab's engine view; `knowsView` false for an engine that doesn't report it.
        weak var view: NSView?
        let knowsView: Bool
        let canAllowOnce: Bool
    }
    /// Every undecided request, in arrival order.
    private var requests: [Request] = []
    private var observers: [NSObjectProtocol] = []
    private var refreshQueued = false

    private init() {
        let nc = NotificationCenter.default
        let windowEvents: [Notification.Name] = [NSWindow.didChangeOcclusionStateNotification, NSWindow.didMiniaturizeNotification,
                                                 NSWindow.didDeminiaturizeNotification, NSWindow.didBecomeKeyNotification,
                                                 NSWindow.willCloseNotification]
        let appEvents: [Notification.Name] = [NSApplication.didHideNotification, NSApplication.didUnhideNotification,
                                              NSApplication.didBecomeActiveNotification]
        for name in windowEvents + appEvents {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { PermissionStore.shared.scheduleRefresh() }
            })
        }
    }

    func enqueue(id: String, origin: String, kinds: [String], view: NSView?, knowsView: Bool) {
        requests.append(Request(id: id, origin: origin, kinds: kinds, view: view, knowsView: knowsView,
                                canAllowOnce: EngineBridge.shared.engine?.permissionCanAllowOnce?(id) ?? false))
        refresh()
    }

    /// The page navigated away / tab closed before a decision: drop it and advance.
    func cancel(id: String) {
        requests.removeAll { $0.id == id }
        refresh()
    }

    /// `once` (with `allow`): for this visit only; Chrome forgets it when the site's tabs are closed or left in the
    /// background, and asks again.
    func respond(allow: Bool, once: Bool = false) {
        guard let p = pending else { return }
        if allow && once { EngineBridge.shared.engine?.respondToPermissionOnce?(p.id) }
        else { EngineBridge.shared.engine?.respondToPermission?(p.id, allow: allow) }
        requests.removeAll { $0.id == p.id }
        decisions += 1
        refresh()
        if allow, p.kinds.contains(where: { $0.lowercased().contains("notification") }) { Self.checkSystemNotifications(for: p.origin) }
    }

    /// Re-check which request can show, once the current layout pass is done (tab switches, panes, windows, app).
    func scheduleRefresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.refreshQueued = false
            self.refresh()
        }
    }

    /// Show the current request while its tab is still on screen; otherwise the first, in arrival order, whose tab is.
    /// The others wait (their pages' promises stay pending in Chromium) until their tabs come back on screen.
    private func refresh() {
        requests.removeAll { $0.knowsView && $0.view == nil }   // the tab is gone (its cancel is on the way)
        let shown = requests.compactMap { r in Self.onScreenTab(r).map { (r, $0) } }
        let pick = shown.first { $0.0.id == pending?.id } ?? shown.first
        let next = pick.map { Pending(id: $0.0.id, origin: $0.0.origin, kinds: $0.0.kinds, tabId: $0.1, canAllowOnce: $0.0.canAllowOnce) }
        guard next != pending else { return }
        // The request's tab went off screen with its menu open (a keyboard tab switch, a Space switch): close that
        // menu, it'll pop open again when the tab is back.
        if let old = pending, let tab = old.tabId, next?.tabId != tab, requests.contains(where: { $0.id == old.id }),
           InWindowPanel.isShowing(tab) {
            InWindowPanel.dismiss()
        }
        pending = next
    }

    /// Test hooks: how many requests wait, and the one shown.
    var debugSummary: String {
        "requests=\(requests.map(\.id)) shown=\(pending.map { "\($0.id)@\($0.tabId?.uuidString.prefix(8) ?? "-")" } ?? "none")"
    }

    /// The tab a request belongs to while it's on screen: the focused tab of its window (Chrome prompts only for the
    /// active tab, a split's other panes included), shown in that window, which is visible and not minimized, in an
    /// app that isn't hidden. `.some(nil)` for an engine that doesn't report the tab: the focused tab then (as before).
    private static func onScreenTab(_ r: Request) -> UUID?? {
        guard !NSApp.isHidden else { return nil }
        guard r.knowsView else { return .some(nil) }
        guard let view = r.view else { return nil }
        for wc in MainWindowController.all {
            guard let id = wc.browser.tabId(hostingEngineView: view) else { continue }
            guard let w = wc.window, w.isVisible, !w.isMiniaturized, w.occlusionState.contains(.visible),
                  view.window === w, !view.isHiddenOrHasHiddenAncestor, wc.browser.activeTabId == id,
                  !wc.isPeeking else { return nil }
            return .some(id)
        }
        return nil   // not a tab of any window (a Little Melon peek): it waits until it's opened as a tab
    }

    /// A site allowed to notify still can't while macOS has Melon's notifications turned off: say so, with a way there.
    static func checkSystemNotifications(for origin: String) {
        UNUserNotificationCenter.current().getNotificationSettings { s in
            let status = s.authorizationStatus
            DispatchQueue.main.async {
                switch status {
                case .notDetermined:
                    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
                case .denied:
                    let a = NSAlert()
                    a.messageText = t("Notifications are off for Melon")
                    a.informativeText = t("{host} can send notifications now, but macOS won't show any from Melon until you turn them on in System Settings ▸ Notifications.", ["host": host(origin)])
                    a.addButton(withTitle: t("Open System Settings"))
                    a.addButton(withTitle: t("Not Now"))
                    if a.runModal() == .alertFirstButtonReturn,
                       let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(Bundle.main.bundleIdentifier ?? "")") {
                        NSWorkspace.shared.open(url)
                    }
                default: break
                }
            }
        }
    }

    /// Who is asking (`https://example.com/` → `example.com`); an address that isn't https says so, and so does an
    /// unusual port.
    static func host(_ origin: String) -> String {
        guard let c = URLComponents(string: origin), let name = SiteName.host(c) else { return origin }
        let port = c.port.flatMap { $0 == (c.scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
        return (c.scheme == "https" ? "" : "\(c.scheme ?? "")://") + name + port
    }
}

/// Installs the engine permission observers once the browser process is up (called from
/// MainWindowController.applyInitialLayout). Routes requests + cancellations into `PermissionStore`.
@MainActor
final class PermissionPromptController {
    static let shared = PermissionPromptController()
    func install() {
        guard let engine = EngineBridge.shared.engine else { return }
        func parts(_ kinds: String) -> [String] { kinds.split(separator: ",").map(String.init).filter { !$0.isEmpty } }
        // The requesting tab's view comes along, so a background tab's request waits for that tab instead of popping
        // up over whatever is on screen. An older engine only has the 3-argument observer.
        if engine.setPermissionViewObserver != nil {
            engine.setPermissionViewObserver? { requestId, origin, kinds, view in
                DispatchQueue.main.async {
                    // No view (shouldn't happen): shown for the focused tab, as before, rather than never.
                    PermissionStore.shared.enqueue(id: requestId, origin: origin, kinds: parts(kinds), view: view,
                                                   knowsView: view != nil)
                }
            }
        } else {
            engine.setPermissionObserver? { requestId, origin, kinds in
                DispatchQueue.main.async {
                    PermissionStore.shared.enqueue(id: requestId, origin: origin, kinds: parts(kinds), view: nil, knowsView: false)
                }
            }
        }
        EngineBridge.shared.engine?.setPermissionCanceledObserver? { requestId in
            DispatchQueue.main.async { PermissionStore.shared.cancel(id: requestId) }
        }
    }
}

/// Label + icon for every permission, keyed by BOTH the live-request keys (PermissionKeyForRequestType,
/// e.g. "camera_stream") and the tool-menu settings keys (e.g. "camera"). `verb` is for the prompt
/// ("use your camera"), `noun` for the settings rows ("Camera").
enum PermissionMeta {
    static func info(_ key: String) -> (verb: String, noun: String, icon: String) {
        switch key {
        case "camera", "camera_stream", "camera_pan_tilt_zoom": return (t("use your camera"), t("Camera"), "video")
        case "microphone", "mic_stream": return (t("use your microphone"), t("Microphone"), "mic")
        case "location", "geolocation": return (t("know your location"), t("Location"), "location")
        case "notifications": return (t("show notifications"), t("Notifications"), "bell")
        case "clipboard": return (t("read your clipboard"), t("Clipboard"), "doc.on.clipboard")
        case "midi_sysex": return (t("use your MIDI devices"), t("MIDI devices"), "pianokeys")
        case "local_fonts": return (t("see the fonts on your device"), t("Fonts"), "textformat")
        case "idle_detection": return (t("know when you're idle"), t("Idle detection"), "moon.zzz")
        case "file_system": return (t("edit files on your device"), t("File editing"), "folder")
        // File System Access requests (engine "fsa-" ids): reopening or editing files and folders you gave the site.
        case "files-read": return (t("view the files and folders you opened with it"), t("File access"), "folder")
        case "files-edit": return (t("edit the files and folders you opened with it"), t("File editing"), "folder")
        case "hand_tracking": return (t("track your hand movements"), t("Hand tracking"), "hand.raised.fingers.spread")
        case "window_management": return (t("manage windows on your displays"), t("Window management"), "macwindow")
        case "sensors": return (t("use your device's motion sensors"), t("Motion sensors"), "gyroscope")
        case "pointer_lock": return (t("hide your pointer"), t("Pointer lock"), "cursorarrow")
        case "keyboard_lock": return (t("capture keyboard shortcuts"), t("Keyboard lock"), "keyboard")
        case "local_network_access", "local_network", "loopback_network": return (t("access devices on your local network"), t("Local network"), "network")
        case "captured_surface_control": return (t("control the screen you're sharing"), t("Screen-share control"), "rectangle.on.rectangle")
        case "multiple_downloads": return (t("download multiple files"), t("Automatic downloads"), "arrow.down.circle")
        case "midi": return (t("use your MIDI devices"), t("MIDI devices"), "pianokeys")
        case "vr_session", "ar_session": return (t("start an immersive session"), t("Immersive XR"), "visionpro")
        case "protected_media_identifier": return (t("play protected content"), t("Protected content"), "play.rectangle")
        case "storage_access", "top_level_storage_access": return (t("use storage across sites"), t("Cross-site storage"), "externaldrive")
        case "register_protocol_handler": return (t("handle certain links"), t("Protocol handlers"), "link")
        case "nfc_device": return (t("use NFC"), "NFC", "wave.3.right")
        case "disk_quota": return (t("store data on your device"), t("Persistent storage"), "internaldrive")
        case "identity_provider", "web_app_installation", "web_printing", "smart_card":
            return (t("use a device feature"), t("Site feature"), "hand.raised")
        default: return (t("use a feature"), t("Permission"), "hand.raised")
        }
    }
}

/// The live permission request, shown at the TOP of the tool-menu popover (origin + capability +
/// Allow/Block). Matches the popover's row styling.
struct PermissionRequestBanner: View {
    @ObservedObject var store = PermissionStore.shared

    var body: some View {
        if let p = store.pending {
            let label = phrase(p.kinds)
            let icon = PermissionMeta.info(p.kinds.first ?? "").icon
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: icon).font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Theme.text).frame(width: 30, height: 30)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                    (Text(PermissionStore.host(p.origin)).fontWeight(.semibold) + Text(t(" wants to {label}", ["label": label])))
                        .font(.system(size: 12.5)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    Button { store.respond(allow: false) } label: {
                        Text(t("Block")).frame(maxWidth: .infinity).padding(.vertical, 7)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).foregroundStyle(Theme.text)
                    if p.canAllowOnce {
                        Button { store.respond(allow: true, once: true) } label: {
                            Text(t("Allow once")).frame(maxWidth: .infinity).padding(.vertical, 7)
                                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                        }.buttonStyle(.plain).foregroundStyle(Theme.text)
                    }
                    Button { store.respond(allow: true) } label: {
                        Text(t("Allow")).frame(maxWidth: .infinity).padding(.vertical, 7)
                            .background(Theme.accent(nil), in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).foregroundStyle(.white)
                }
                .font(.system(size: 12.5, weight: .semibold))
            }
            .padding(12)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(t("Permission request: {host} wants to {label}", ["host": PermissionStore.host(p.origin), "label": label]))
            .onAppear { A11y.announce(t("{host} wants to {label}. {canAllowOnce}", ["host": PermissionStore.host(p.origin), "label": label, "canAllowOnce": p.canAllowOnce ? t("Allow, Allow once or Block.") : t("Allow or Block.")]), urgent: true) }
            .background(Theme.accent(nil).opacity(0.12))
            .overlay(alignment: .bottom) { Divider().overlay(Theme.separator) }
        }
    }

    /// "use your camera" · "use your camera and microphone" · "use your camera, microphone and …".
    private func phrase(_ kinds: [String]) -> String {
        let verbs = kinds.map { PermissionMeta.info($0).verb }
        // De-dup while keeping order; collapse the leading "use your/use/show/…" if identical.
        var seen = Set<String>(); let uniq = verbs.filter { seen.insert($0).inserted }
        switch uniq.count {
        case 0: return t("use a feature")
        case 1: return uniq[0]
        case 2: return "\(uniq[0]) and \(uniq[1])"
        default: return uniq.dropLast().joined(separator: ", ") + " and " + uniq.last!
        }
    }
}
