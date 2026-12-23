import AppKit

/// Lets macOS dialogs that another process shows for Melon come to the front with the keyboard. Apple's iCloud
/// Passwords helper (a background app Melon starts for the extension) asks to activate when it needs Touch ID or the
/// password before filling a login, and macOS only grants that when the app in front has yielded to it; without the
/// yield the dialog opened unfocused and had to be clicked first. A yield moves nothing by itself: it only lets those
/// processes take the focus when they ask for it.
@MainActor
final class NativeDialogActivation {
    static let shared = NativeDialogActivation()
    private static let dialogApps = [
        "com.apple.PasswordManagerBrowserExtensionHelper",
        "com.apple.LocalAuthentication.UIAgent",   // the Touch ID / password sheet itself
    ]
    private var monitor: Any?

    func start() {
        guard #available(macOS 14, *), monitor == nil else { return }
        // Again at each click or Return in Melon: what fills a login, and so may ask for the dialog.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseUp, .keyDown]) { e in
            if e.type == .leftMouseUp || e.keyCode == 36 || e.keyCode == 76 {
                MainActor.assumeIsolated { NativeDialogActivation.shared.yield() }
            }
            return e
        }
    }

    private func yield() {
        // Only with iCloud Passwords installed, on and able to connect.
        guard #available(macOS 14, *), NSApp.isActive, ICloudPasswordsGuard.shared.offersPasswords else { return }
        for id in Self.dialogApps { NSApp.yieldActivation(toApplicationWithBundleIdentifier: id) }
    }
}
