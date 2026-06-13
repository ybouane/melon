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
    private var chooser: NSPanel?

    /// Show the recording-scope chooser (This Tab · Window · Full Screen), mirroring the screenshot
    /// chooser, then start recording the chosen scope.
    func begin(tabId: UUID, browser: BrowserModel, over parent: NSWindow) {
        dismissChooser()
        let root = RecordChooserView(
            onPick: { [weak self] scope in self?.dismissChooser(); self?.start(scope: scope, tabId: tabId, browser: browser) },
            onCancel: { [weak self] in self?.dismissChooser() })
        let hosting = NSHostingView(rootView: root)
        let size = NSSize(width: 380, height: 168)
        hosting.frame = NSRect(origin: .zero, size: size)
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        let panel = RecChooserPanel(contentRect: hosting.frame,
                                    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = true
        panel.contentView = hosting
        panel.onCancel = { [weak self] in self?.dismissChooser() }
        let pf = parent.frame
        panel.setFrameOrigin(NSPoint(x: pf.midX - size.width / 2, y: pf.midY - size.height / 2 + pf.height * 0.18))
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        chooser = panel
    }
    private func dismissChooser() {
        if let chooser { chooser.parent?.removeChildWindow(chooser); chooser.orderOut(nil); self.chooser = nil }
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
                try await ScreenRecorder.shared.start(scope: scope, window: window, contentRect: contentRect)
            } catch {
                browser.hostView?.setCardCornersFlat(false)
                flattenedCard = false
                present(error: "Couldn't start recording. Grant Screen Recording permission in System Settings ▸ Privacy & Security, then try again.")
            }
        }
    }
    private var flattenedCard = false

    /// Stop the active recording and open it in the Video Studio modal (the recording counterpart of the
    /// screenshot studio — trim, frame, export). Falls back to revealing the file if anything is missing.
    func stopAndSave() async {
        if flattenedCard { browser?.hostView?.setCardCornersFlat(false); flattenedCard = false }
        guard let url = await ScreenRecorder.shared.stop() else {
            NSLog("[Melon] stopAndSave: recorder returned no file"); return
        }
        guard let browser = browser ?? (NSApp.mainWindow?.windowController as? MainWindowController)?.browser,
              let parentWindow = parentWindow ?? NSApp.mainWindow ?? NSApp.keyWindow,
              let data = try? Data(contentsOf: url) else {
            NSLog("[Melon] stopAndSave: missing browser/window/data — revealing file")
            NSWorkspace.shared.activateFileViewerSelecting([url]); return
        }
        let spaceId = browser.currentSpaceId
        let port = BrowserModel.corePort
        guard let postURL = URL(string: "http://127.0.0.1:\(port)/clip") else {
            NSWorkspace.shared.activateFileViewerSelecting([url]); return
        }
        var req = URLRequest(url: postURL)
        req.httpMethod = "POST"; req.setValue("video/mp4", forHTTPHeaderField: "Content-Type"); req.httpBody = data
        NSLog("[Melon] stopAndSave: POST /clip (\(data.count) bytes)")
        let window = parentWindow
        URLSession.shared.dataTask(with: req) { respData, _, err in
            guard let respData,
                  let obj = try? JSONSerialization.jsonObject(with: respData) as? [String: Any],
                  let id = obj["id"] as? String else {
                NSLog("[Melon] stopAndSave: /clip POST failed: \(err?.localizedDescription ?? "bad response") — revealing file")
                Task { @MainActor in NSWorkspace.shared.activateFileViewerSelecting([url]) }
                return
            }
            NSLog("[Melon] stopAndSave: opening video studio clip=\(id)")
            Task { @MainActor in ScreenshotStudio.shared.presentVideo(clipId: id, spaceId: spaceId, over: window) }
        }.resume()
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

private final class RecChooserPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onCancel?() }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { onCancel?() } else { super.keyDown(with: event) }
    }
}
