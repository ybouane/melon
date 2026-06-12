import AppKit
import SwiftUI

/// Coordinates a screen recording end-to-end: resolves the on-screen window + the active tab's content
/// region, starts the ScreenCaptureKit recorder, and on stop saves the .mp4 and reveals it in Finder.
/// Kept separate from `ScreenRecorder` (the capture engine) so the UI has one simple entry point.
@available(macOS 13.0, *)
@MainActor
final class RecordingController {
    static let shared = RecordingController()

    /// Start recording `scope` for `tabId` in `browser`. The active tab's window (and, for .tab, its
    /// web-content rectangle) are resolved from the live host view.
    func start(scope: ScreenRecorder.Scope, tabId: UUID, browser: BrowserModel) {
        guard let view = browser.host(for: tabId)?.view, let window = view.window else {
            present(error: "The page isn't ready to record yet.")
            return
        }
        let contentRect: CGRect? = (scope == .tab) ? contentRectInWindow(view: view, window: window) : nil
        Task {
            do {
                try await ScreenRecorder.shared.start(scope: scope, window: window, contentRect: contentRect)
            } catch {
                present(error: "Couldn't start recording. Grant Screen Recording permission in System Settings ▸ Privacy & Security, then try again.")
            }
        }
    }

    /// Stop the active recording and save + reveal the file.
    func stopAndSave() async {
        guard let url = await ScreenRecorder.shared.stop() else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    /// The web-content view's rect in TOP-LEFT window coordinates (what ScreenCaptureKit's sourceRect
    /// expects), clamped to the window. Melon uses a full-size-content window so window frame ≈ content.
    private func contentRectInWindow(view: NSView, window: NSWindow) -> CGRect {
        let inWindow = view.convert(view.bounds, to: nil)          // AppKit bottom-left origin
        let h = window.frame.height
        let topLeft = CGRect(x: max(0, inWindow.origin.x),
                             y: max(0, h - inWindow.origin.y - inWindow.height),
                             width: inWindow.width,
                             height: inWindow.height)
        return topLeft.intersection(CGRect(x: 0, y: 0, width: window.frame.width, height: h))
    }

    private func present(error message: String) {
        let a = NSAlert()
        a.messageText = "Screen Recording"
        a.informativeText = message
        a.alertStyle = .warning
        a.addButton(withTitle: "OK")
        a.runModal()
    }
}
