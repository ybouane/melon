import AppKit

/// App lifecycle (PLAN.md §2.1): launch the Core, open the main window, tear the Core down on
/// quit. The Core is parented to the shell so a running agent/PTY shares the app lifecycle.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let core = CoreProcess()
    private var windowController: MainWindowController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        Notifier.requestAuthorization()
        core.start()
        let wc = MainWindowController()
        windowController = wc
        installMenu(target: wc)
        wc.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        core.stop()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// Main menu with the browser keyboard map (PLAN.md §3.1 keyboard-first). Browser commands
    /// target the window controller; text-editing commands use the responder chain.
    private func installMenu(target wc: MainWindowController) {
        let mainMenu = NSMenu()

        // App menu
        let appItem = NSMenuItem(); mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Melon", action: nil, keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Melon", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Melon", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        // File menu
        let fileItem = NSMenuItem(); mainMenu.addItem(fileItem)
        let fileMenu = NSMenu(title: "File")
        add(fileMenu, "New Tab", #selector(MainWindowController.newTabCommand(_:)), "t", target: wc)
        add(fileMenu, "New Space", #selector(MainWindowController.newSpaceCommand(_:)), "n", [.command, .shift], target: wc)
        fileMenu.addItem(.separator())
        add(fileMenu, "Close Tab", #selector(MainWindowController.closeTabCommand(_:)), "w", target: wc)
        fileItem.submenu = fileMenu

        // Edit menu (responder chain)
        let editItem = NSMenuItem(); mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        // View / navigation menu
        let viewItem = NSMenuItem(); mainMenu.addItem(viewItem)
        let viewMenu = NSMenu(title: "View")
        add(viewMenu, "Open Location…", #selector(MainWindowController.focusAddressCommand(_:)), "l", target: wc)
        add(viewMenu, "Reload Page", #selector(MainWindowController.reloadCommand(_:)), "r", target: wc)
        viewMenu.addItem(.separator())
        add(viewMenu, "Back", #selector(MainWindowController.goBackCommand(_:)), "[", target: wc)
        add(viewMenu, "Forward", #selector(MainWindowController.goForwardCommand(_:)), "]", target: wc)
        viewMenu.addItem(.separator())
        add(viewMenu, "Toggle Split View", #selector(MainWindowController.toggleSplitCommand(_:)), "\\", target: wc)
        viewItem.submenu = viewMenu

        NSApp.mainMenu = mainMenu
    }

    private func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String,
                     _ mods: NSEvent.ModifierFlags = [.command], target: AnyObject) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = mods
        item.target = target
        menu.addItem(item)
    }
}
