import AppKit

/// Hosts a Browser-dependent chrome:// WebUI page (chrome://settings, history, …) in its own window. The
/// page's WebContents is created by the engine in a windowless host `Browser` (so `FindBrowserWithTab`
/// resolves and the page doesn't crash); this just shows the returned NSView. On close, the engine
/// releases the WebContents via `closeWebUIView:`.
@MainActor
final class ChromeWebUIWindow: NSObject, NSWindowDelegate {
    static let shared = ChromeWebUIWindow()
    private var windows: [NSWindow] = []
    private var closeHandlers: [ObjectIdentifier: () -> Void] = [:]

    static func show(_ view: NSView, title: String, onClose: @escaping () -> Void) {
        shared.present(view, title: title, onClose: onClose)
    }

    private func present(_ view: NSView, title: String, onClose: @escaping () -> Void) {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 680),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable],
                           backing: .buffered, defer: false)
        win.title = title
        win.isReleasedWhenClosed = false
        win.delegate = self
        view.frame = win.contentView?.bounds ?? view.frame
        view.autoresizingMask = [.width, .height]
        win.contentView?.addSubview(view)
        win.center()
        win.makeKeyAndOrderFront(nil)
        windows.append(win)
        closeHandlers[ObjectIdentifier(win)] = onClose
    }

    func windowWillClose(_ notification: Notification) {
        guard let win = notification.object as? NSWindow else { return }
        windows.removeAll { $0 === win }
        closeHandlers.removeValue(forKey: ObjectIdentifier(win))?()
    }
}
