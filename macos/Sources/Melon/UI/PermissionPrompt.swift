import AppKit
import SwiftUI

/// Per-Space permission prompts (clipboard / camera / mic / geolocation / …), Chrome/Arc style.
///
/// The engine fires `(requestId, origin, kinds)` whenever a page requests a capability that needs a
/// decision (it has no Browser/Views surface of its own — see MelonPermissionPrompt in the engine).
/// We drop a small frosted card from the top-center of the main window with Allow / Block. The choice
/// is handed back to the engine, which PERSISTS it in the active Space's profile content settings —
/// so a granted/blocked origin won't prompt again (exactly like Chrome and Arc). Requests are queued
/// so only one card shows at a time.
@MainActor
final class PermissionPromptController {
    static let shared = PermissionPromptController()

    private struct Request { let id: String; let origin: String; let kinds: [String] }
    private var queue: [Request] = []
    private var panel: NSPanel?
    /// The request id of the card currently on screen (so a cancellation can dismiss the right one).
    private var currentId: String?

    /// Install the engine observers. Call once, after the browser process is up.
    func install() {
        EngineBridge.shared.engine?.setPermissionObserver? { [weak self] requestId, origin, kinds in
            DispatchQueue.main.async {
                let parts = kinds.split(separator: ",").map(String.init).filter { !$0.isEmpty }
                self?.enqueue(id: requestId, origin: origin, kinds: parts)
            }
        }
        // The page navigated away / tab closed before the user decided: drop the orphaned card.
        EngineBridge.shared.engine?.setPermissionCanceledObserver? { [weak self] requestId in
            DispatchQueue.main.async { self?.cancel(id: requestId) }
        }
    }

    /// Withdraw a request: dismiss its card if showing (and advance), or drop it from the queue.
    private func cancel(id: String) {
        if currentId == id {
            dismiss()
            showNext()
        } else {
            queue.removeAll { $0.id == id }
        }
    }

    private func enqueue(id: String, origin: String, kinds: [String]) {
        queue.append(Request(id: id, origin: origin, kinds: kinds))
        if panel == nil { showNext() }
    }

    private func showNext() {
        guard panel == nil, !queue.isEmpty else { return }
        guard let parent = NSApp.mainWindow ?? NSApp.keyWindow else {
            // Nothing to anchor to: auto-deny the backlog so the pages' promises settle.
            for r in queue { EngineBridge.shared.engine?.respondToPermission?(r.id, allow: false) }
            queue.removeAll()
            return
        }
        let req = queue.removeFirst()
        currentId = req.id

        let card = PermissionCard(
            origin: Self.host(req.origin),
            descriptor: Self.describe(req.kinds),
            onAllow: { [weak self] in self?.respond(req, allow: true) },
            onBlock: { [weak self] in self?.respond(req, allow: false) })
        let host = NSHostingView(rootView: card)
        host.translatesAutoresizingMaskIntoConstraints = false
        let size = host.fittingSize
        let w = max(360, size.width), h = max(96, size.height)

        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.level = .modalPanel
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.contentView = host
        host.frame = NSRect(x: 0, y: 0, width: w, height: h)

        let pf = parent.frame
        // Drop it just under the toolbar, horizontally centered over the window.
        let x = pf.minX + (pf.width - w) / 2
        let y = pf.maxY - h - 56
        panel.setFrameOrigin(NSPoint(x: x, y: y))
        parent.addChildWindow(panel, ordered: .above)
        panel.orderFront(nil)
        self.panel = panel
    }

    private func respond(_ req: Request, allow: Bool) {
        EngineBridge.shared.engine?.respondToPermission?(req.id, allow: allow)
        dismiss()
        showNext()
    }

    private func dismiss() {
        if let panel { panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil }
        currentId = nil
    }

    // MARK: - Presentation helpers

    /// The display host for an origin URL (`https://example.com/` → `example.com`).
    private static func host(_ origin: String) -> String {
        URL(string: origin)?.host ?? origin.replacingOccurrences(of: "https://", with: "")
            .replacingOccurrences(of: "http://", with: "")
    }

    /// A human label + SF Symbol for a set of permission keys (joined when there are several, e.g.
    /// camera + mic for getUserMedia).
    static func describe(_ kinds: [String]) -> (label: String, icon: String) {
        let mapped = kinds.map(meta)
        let label = listFormat(mapped.map(\.0))
        // Pick a representative icon: the first one, or a generic shield if empty/unknown.
        let icon = mapped.first?.1 ?? "hand.raised"
        return (label.isEmpty ? "use a feature" : label, icon)
    }

    private static func meta(_ key: String) -> (String, String) {
        switch key {
        case "clipboard": return ("read your clipboard", "doc.on.clipboard")
        case "camera_stream", "camera_pan_tilt_zoom": return ("use your camera", "video")
        case "mic_stream": return ("use your microphone", "mic")
        case "geolocation": return ("know your location", "location")
        case "notifications": return ("show notifications", "bell")
        case "midi_sysex": return ("use your MIDI devices", "pianokeys")
        case "local_fonts": return ("see your fonts", "textformat")
        case "idle_detection": return ("know when you're idle", "moon.zzz")
        case "file_system": return ("edit files on your device", "folder")
        case "hand_tracking": return ("track your hands", "hand.raised.fingers.spread")
        case "window_management": return ("manage your windows", "macwindow")
        case "sensors": return ("use device sensors", "gyroscope")
        case "pointer_lock": return ("hide your pointer", "cursorarrow")
        case "keyboard_lock": return ("capture your keyboard", "keyboard")
        case "local_network_access", "local_network", "loopback_network":
            return ("access your local network", "network")
        case "captured_surface_control": return ("control screen sharing", "rectangle.on.rectangle")
        case "multiple_downloads": return ("download multiple files", "arrow.down.circle")
        default: return ("use a feature", "hand.raised")
        }
    }

    /// "a" · "a and b" · "a, b and c".
    private static func listFormat(_ items: [String]) -> String {
        switch items.count {
        case 0: return ""
        case 1: return items[0]
        case 2: return "\(items[0]) and \(items[1])"
        default: return items.dropLast().joined(separator: ", ") + " and " + items.last!
        }
    }
}

/// The frosted Arc-style permission card. Icon + "<origin> wants to <descriptor>" + Allow / Block.
private struct PermissionCard: View {
    let origin: String
    let descriptor: (label: String, icon: String)
    let onAllow: () -> Void
    let onBlock: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: descriptor.icon)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(.primary)
                .frame(width: 34, height: 34)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 10) {
                (Text(origin).fontWeight(.semibold) + Text(" wants to \(descriptor.label)"))
                    .font(.system(size: 13))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    Button(action: onBlock) { Text("Block").frame(maxWidth: .infinity) }
                        .buttonStyle(SoftButton(prominent: false))
                    Button(action: onAllow) { Text("Allow").frame(maxWidth: .infinity) }
                        .buttonStyle(SoftButton(prominent: true))
                        .keyboardShortcut(.defaultAction)
                }
            }
        }
        .padding(14)
        .frame(width: 360)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(.white.opacity(0.08), lineWidth: 1))
        .shadow(color: .black.opacity(0.28), radius: 22, y: 10)
    }
}

/// A compact pill button: prominent (accent fill) for Allow, soft for Block.
private struct SoftButton: ButtonStyle {
    let prominent: Bool
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .padding(.vertical, 7)
            .foregroundStyle(prominent ? Color.white : Color.primary)
            .background(prominent ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.quaternary),
                        in: RoundedRectangle(cornerRadius: 8))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
