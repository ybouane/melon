import AppKit
import SwiftUI

/// Coordinates a screen recording end-to-end: resolves the on-screen window + the active tab's content
/// region, starts the ScreenCaptureKit recorder, and on stop saves the .mp4 and reveals it in Finder.
/// Kept separate from `ScreenRecorder` (the capture engine) so the UI has one simple entry point.
@available(macOS 13.0, *)
@MainActor
final class RecordingController {
    static let shared = RecordingController()

    private weak var browser: BrowserModel?
    private weak var parentWindow: NSWindow?
    private let chooserCtl = ChooserPanelController()

    /// Show the recording-scope chooser (This Tab · Window · Full Screen), mirroring the screenshot
    /// chooser, then start recording the chosen scope. Dismisses on Esc or a click outside (shared).
    func begin(tabId: UUID, browser: BrowserModel, over parent: NSWindow) {
        InWindowPanel.dismiss()   // the controls popover it was started from goes away
        let root = RecordChooserView(
            onPick: { [weak self] scope in self?.chooserCtl.dismiss(); self?.start(scope: scope, tabId: tabId, browser: browser) },
            onCancel: { [weak self] in self?.cancelChooser() },
            onResize: { [weak self] in DispatchQueue.main.async { self?.chooserCtl.fit() } })
        chooserCtl.present(root, size: NSSize(width: 380, height: 200), over: parent) { [weak self] in self?.cancelChooser() }
        chooserCtl.fit(animated: false)
    }

    /// The chooser closed without recording: it lets go of the camera preview too.
    private func cancelChooser() {
        chooserCtl.dismiss()
        CameraPreview.shared.stop()
    }

    /// Start recording `scope` for `tabId` in `browser`. The active tab's window (and, for .tab, its
    /// web-content rectangle) are resolved from the live host view.
    func start(scope: ScreenRecorder.Scope, tabId: UUID, browser: BrowserModel) {
        guard let view = browser.host(for: tabId)?.view, let window = view.window else {
            present(error: "The page isn't ready to record yet.")
            return
        }
        self.browser = browser
        self.parentWindow = window
        // Square off the card corners for a tab recording so the captured rectangle is clean (no rounded
        // corners leaking the space-color frame). Restored on stop.
        flattenedCard = (scope == .tab)
        if flattenedCard { browser.hostView?.setCardCornersFlat(true) }
        let contentRect: CGRect? = (scope == .tab) ? contentRectInWindow(view: view, window: window) : nil
        Task {
            do {
                // The camera first (its bubble must exist for a full-screen capture to leave it out).
                withCamera = CameraRecorder.enabled ? await CameraRecorder.shared.start(over: window) : false
                if CameraRecorder.enabled, !withCamera {
                    NSLog("[Melon] recording: camera unavailable (no camera, or access denied); recording the screen only")
                }
                try await ScreenRecorder.shared.start(scope: scope, window: window, contentRect: contentRect,
                                                      excludingWindowNumber: CameraRecorder.shared.bubbleWindowNumber)
            } catch {
                NSLog("%@", "[Melon] recording: couldn't start: \(error)")
                if withCamera { _ = await CameraRecorder.shared.stop(screenStart: nil); withCamera = false }
                browser.hostView?.setCardCornersFlat(false)
                flattenedCard = false
                present(error: "Couldn't start recording. Grant Screen Recording permission in System Settings ▸ Privacy & Security, then try again.")
            }
        }
    }
    private var flattenedCard = false
    private var withCamera = false

    /// Stop the active recording and open it in the Video Studio modal (the recording counterpart of the
    /// screenshot studio — trim, frame, export). Falls back to revealing the file if anything is missing.
    func stopAndSave() async {
        if flattenedCard { browser?.hostView?.setCardCornersFlat(false); flattenedCard = false }
        guard ScreenRecorder.shared.isRecording else { return }   // already stopped (Stop and a system stop together)
        let screen = await ScreenRecorder.shared.stop()
        let camera = withCamera ? await CameraRecorder.shared.stop(screenStart: ScreenRecorder.shared.screenStart) : nil
        withCamera = false
        guard let url = screen else {
            let why = ScreenRecorder.shared.lastError ?? "unknown error"
            NSLog("%@", "[Melon] stopAndSave: recorder returned no file: \(why)")
            Diagnostics.shared.record(.exception, "Screen recording couldn't be saved: \(why)")
            present(error: "The recording couldn't be saved (\(why)).")
            return
        }
        guard let browser = browser ?? (NSApp.mainWindow?.windowController as? MainWindowController)?.browser,
              let parentWindow = parentWindow ?? NSApp.mainWindow ?? NSApp.keyWindow else {
            NSLog("[Melon] stopAndSave: missing browser/window — revealing file")
            NSWorkspace.shared.activateFileViewerSelecting([url]); return
        }
        let spaceId = browser.currentSpaceId
        let radius = ScreenRecorder.shared.cornerRadiusPx
        let fps = ScreenRecorder.shared.recordedFps
        let alphaStacked = ScreenRecorder.shared.alphaStacked
        let tint = ScreenRecorder.shared.tintHex
        NSLog("%@", "[Melon] stopAndSave: /clip \(url.lastPathComponent)")
        let window = parentWindow
        // The Core serves the recording from its file (a long one is hundreds of MB: sending the bytes over the socket
        // never finished, so the editor never opened). Completion runs on the main thread.
        CoreSocket.request(method: "POST", path: "/clip", contentType: "application/json", body: Self.pathBody(url)) { resp in
            guard let resp,
                  let obj = try? JSONSerialization.jsonObject(with: resp.body) as? [String: Any],
                  let id = obj["id"] as? String else {
                NSLog("[Melon] stopAndSave: /clip POST failed — revealing file")
                NSWorkspace.shared.activateFileViewerSelecting([url])
                return
            }
            NSLog("%@", "[Melon] stopAndSave: opening video studio clip=\(id)")
            // The camera goes in as its own clip; without one (or if it can't be stashed) the screen opens alone.
            guard let camera else {
                ScreenshotStudio.shared.presentVideo(clipId: id, radius: radius, fps: fps, alphaStacked: alphaStacked, tint: tint,
                                                     spaceId: spaceId, over: window)
                return
            }
            CoreSocket.request(method: "POST", path: "/clip", contentType: "application/json", body: Self.pathBody(camera.url)) { cresp in
                let camId = cresp.flatMap { try? JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }?["id"] as? String
                NSLog("%@", "[Melon] stopAndSave: camera clip=\(camId ?? "none") offset=\(camera.offset)")
                ScreenshotStudio.shared.presentVideo(clipId: id, camId: camId, camOffset: camera.offset, radius: radius, fps: fps,
                                                     alphaStacked: alphaStacked, tint: tint, spaceId: spaceId, over: window)
            }
        }
    }

    /// `{"path": …}` naming a recording file for the Core to serve.
    private static func pathBody(_ url: URL) -> Data {
        (try? JSONSerialization.data(withJSONObject: ["path": url.path])) ?? Data()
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

