import AppKit
import SwiftUI
import UserNotifications

/// Per-Space web permissions (clipboard · camera · microphone · location · notifications · MIDI · …),
/// Chrome/Arc style. The live request and the per-site state both surface in the address-bar TOOL MENU
/// popover (BrowserControls), not a separate floating card:
///   • `PermissionStore` holds the pending request (queued, one at a time) and routes the decision to
///     the engine, which persists it per Profile (= per Space).
///   • `PermissionPromptController.install()` wires the engine observers into the store.
///   • `PermissionMeta` maps every permission key (both the live-request keys and the settings keys) to
///     a human label + SF Symbol, so all browser permissions are handled, not just a few.

@MainActor
final class PermissionStore: ObservableObject {
    static let shared = PermissionStore()

    struct Pending: Identifiable, Equatable { let id: String; let origin: String; let kinds: [String] }

    /// The request currently awaiting a decision (drives the tool-menu popover to pop open).
    @Published private(set) var pending: Pending?
    private var queue: [Pending] = []

    func enqueue(id: String, origin: String, kinds: [String]) {
        let p = Pending(id: id, origin: origin, kinds: kinds)
        if pending == nil { pending = p } else { queue.append(p) }
    }

    /// The page navigated away / tab closed before a decision: drop it and advance.
    func cancel(id: String) {
        if pending?.id == id { advance() } else { queue.removeAll { $0.id == id } }
    }

    func respond(allow: Bool) {
        guard let p = pending else { return }
        EngineBridge.shared.engine?.respondToPermission?(p.id, allow: allow)
        advance()
        if allow, p.kinds.contains(where: { $0.lowercased().contains("notification") }) { Self.checkSystemNotifications(for: p.origin) }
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
                    a.messageText = "Notifications are off for Melon"
                    a.informativeText = "\(host(origin)) can send notifications now, but macOS won't show any from Melon until you turn them on in System Settings ▸ Notifications."
                    a.addButton(withTitle: "Open System Settings")
                    a.addButton(withTitle: "Not Now")
                    if a.runModal() == .alertFirstButtonReturn,
                       let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(Bundle.main.bundleIdentifier ?? "")") {
                        NSWorkspace.shared.open(url)
                    }
                default: break
                }
            }
        }
    }

    private func advance() { pending = queue.isEmpty ? nil : queue.removeFirst() }

    /// Display host for an origin URL (`https://example.com/` → `example.com`).
    static func host(_ origin: String) -> String {
        URL(string: origin)?.host ?? origin
            .replacingOccurrences(of: "https://", with: "").replacingOccurrences(of: "http://", with: "")
    }
}

/// Installs the engine permission observers once the browser process is up (called from
/// MainWindowController.applyInitialLayout). Routes requests + cancellations into `PermissionStore`.
@MainActor
final class PermissionPromptController {
    static let shared = PermissionPromptController()
    func install() {
        EngineBridge.shared.engine?.setPermissionObserver? { requestId, origin, kinds in
            DispatchQueue.main.async {
                let parts = kinds.split(separator: ",").map(String.init).filter { !$0.isEmpty }
                PermissionStore.shared.enqueue(id: requestId, origin: origin, kinds: parts)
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
        case "camera", "camera_stream", "camera_pan_tilt_zoom": return ("use your camera", "Camera", "video")
        case "microphone", "mic_stream": return ("use your microphone", "Microphone", "mic")
        case "location", "geolocation": return ("know your location", "Location", "location")
        case "notifications": return ("show notifications", "Notifications", "bell")
        case "clipboard": return ("read your clipboard", "Clipboard", "doc.on.clipboard")
        case "midi_sysex": return ("use your MIDI devices", "MIDI devices", "pianokeys")
        case "local_fonts": return ("see the fonts on your device", "Fonts", "textformat")
        case "idle_detection": return ("know when you're idle", "Idle detection", "moon.zzz")
        case "file_system": return ("edit files on your device", "File editing", "folder")
        // File System Access requests (engine "fsa-" ids): reopening or editing files and folders you gave the site.
        case "files-read": return ("view the files and folders you opened with it", "File access", "folder")
        case "files-edit": return ("edit the files and folders you opened with it", "File editing", "folder")
        case "hand_tracking": return ("track your hand movements", "Hand tracking", "hand.raised.fingers.spread")
        case "window_management": return ("manage windows on your displays", "Window management", "macwindow")
        case "sensors": return ("use your device's motion sensors", "Motion sensors", "gyroscope")
        case "pointer_lock": return ("hide your pointer", "Pointer lock", "cursorarrow")
        case "keyboard_lock": return ("capture keyboard shortcuts", "Keyboard lock", "keyboard")
        case "local_network_access", "local_network", "loopback_network": return ("access devices on your local network", "Local network", "network")
        case "captured_surface_control": return ("control the screen you're sharing", "Screen-share control", "rectangle.on.rectangle")
        case "multiple_downloads": return ("download multiple files", "Automatic downloads", "arrow.down.circle")
        case "midi": return ("use your MIDI devices", "MIDI devices", "pianokeys")
        case "vr_session", "ar_session": return ("start an immersive session", "Immersive XR", "visionpro")
        case "protected_media_identifier": return ("play protected content", "Protected content", "play.rectangle")
        case "storage_access", "top_level_storage_access": return ("use storage across sites", "Cross-site storage", "externaldrive")
        case "register_protocol_handler": return ("handle certain links", "Protocol handlers", "link")
        case "nfc_device": return ("use NFC", "NFC", "wave.3.right")
        case "disk_quota": return ("store data on your device", "Persistent storage", "internaldrive")
        case "identity_provider", "web_app_installation", "web_printing", "smart_card":
            return ("use a device feature", "Site feature", "hand.raised")
        default: return ("use a feature", "Permission", "hand.raised")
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
                    (Text(PermissionStore.host(p.origin)).fontWeight(.semibold) + Text(" wants to \(label)"))
                        .font(.system(size: 12.5)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    Button { store.respond(allow: false) } label: {
                        Text("Block").frame(maxWidth: .infinity).padding(.vertical, 7)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).foregroundStyle(Theme.text)
                    Button { store.respond(allow: true) } label: {
                        Text("Allow").frame(maxWidth: .infinity).padding(.vertical, 7)
                            .background(Theme.accent(nil), in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).foregroundStyle(.white)
                }
                .font(.system(size: 12.5, weight: .semibold))
            }
            .padding(12)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Permission request: \(PermissionStore.host(p.origin)) wants to \(label)")
            .onAppear { A11y.announce("\(PermissionStore.host(p.origin)) wants to \(label). Allow or Block.", urgent: true) }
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
        case 0: return "use a feature"
        case 1: return uniq[0]
        case 2: return "\(uniq[0]) and \(uniq[1])"
        default: return uniq.dropLast().joined(separator: ", ") + " and " + uniq.last!
        }
    }
}
