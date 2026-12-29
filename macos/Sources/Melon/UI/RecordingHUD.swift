import AppKit
import SwiftUI

/// A small always-on-top floating pill shown while a screen recording is in progress — a pulsing red
/// dot, the elapsed time, and a Stop button. Mirrors macOS's own recording affordance so the user can
/// always stop the capture, and (importantly) is itself excluded from window-scoped captures because it
/// floats above and the SCStream filter targets only the chosen window/display.
@available(macOS 13.0, *)
@MainActor
final class RecordingHUD {
    static let shared = RecordingHUD()
    private var panel: NSPanel?
    /// The HUD's window, which recordings leave out.
    var windowNumber: Int? { panel?.windowNumber }

    func show() {
        guard panel == nil else { return }
        let host = NSHostingView(rootView: RecordingHUDView())
        host.frame = NSRect(x: 0, y: 0, width: 188, height: 44)
        let p = NSPanel(contentRect: host.frame,
                        styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .statusBar
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.contentView = host
        p.isReleasedWhenClosed = false
        // Top-center of the main screen, like the macOS recording indicator.
        if let screen = NSScreen.main {
            let f = screen.visibleFrame
            p.setFrameOrigin(NSPoint(x: f.midX - 94, y: f.maxY - 60))
        }
        p.orderFrontRegardless()
        panel = p
    }

    func hide() {
        panel?.orderOut(nil)
        panel = nil
    }
}

@available(macOS 13.0, *)
private struct RecordingHUDView: View {
    var body: some View {
        HStack(spacing: 10) {
            PulsingDot().frame(width: 11, height: 11)
            // Once a second, from the recording's start: nothing else redraws while recording.
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                Text(ScreenRecorder.shared.formattedElapsed)
                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                    .foregroundStyle(.white)
            }
            Button {
                Task { await RecordingController.shared.stopAndSave() }
            } label: {
                HStack(spacing: 5) {
                    RoundedRectangle(cornerRadius: 2).fill(.white).frame(width: 9, height: 9)
                    Text(t("Stop")).font(.system(size: 12, weight: .medium)).foregroundStyle(.white)
                }
                .padding(.horizontal, 10).padding(.vertical, 5)
                .background(Color.white.opacity(0.18), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.black.opacity(0.85), in: Capsule())
        .overlay(Capsule().stroke(.white.opacity(0.12), lineWidth: 1))
    }
}

/// The red recording dot, pulsing. A Core Animation animation: the window server runs it, so it costs the app nothing per
/// frame (a SwiftUI animation that repeats forever redraws on the main thread at the display's rate the whole time).
private struct PulsingDot: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let v = NSView()
        v.wantsLayer = true
        let dot = CALayer()
        dot.backgroundColor = NSColor.systemRed.cgColor
        dot.frame = CGRect(x: 0, y: 0, width: 11, height: 11)
        dot.cornerRadius = 5.5
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            let pulse = CABasicAnimation(keyPath: "opacity")
            pulse.fromValue = 1
            pulse.toValue = 0.35
            pulse.duration = 0.8
            pulse.autoreverses = true
            pulse.repeatCount = .infinity
            pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            dot.add(pulse, forKey: "pulse")
        }
        v.layer?.addSublayer(dot)
        return v
    }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
