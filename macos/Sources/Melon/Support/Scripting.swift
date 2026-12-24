import AppKit

// AppleScript, read-only (macos/Melon.sdef): application → windows → tabs / active tab → URL, title, under Chrome's
// names and codes. macOS asks the person before another app may send these events (Automation).
//
// What a script can see is decided here:
//   • Private windows and private tabs don't exist: not listed, not counted.
//   • Little Melon / peek windows aren't windows: a transient preview over a browser window, which stays "front window".
//   • A window's tabs are those of the Space it's showing.
//   • Only web pages (http, https, file) have an address and title. Tool tabs and Melon's own, Chrome's and extension
//     pages are there with both empty: their addresses carry paths and commands, their titles folder names.
//   • Addresses never carry a user name or password.
//
// The delegate answers the `orderedWindows` key itself, so the standard suite's own route to the real NSWindows (their
// titles, private windows, close / minimize / bounds) leads to these read-only stand-ins too.

extension AppDelegate {
    func application(_ sender: NSApplication, delegateHandlesKey key: String) -> Bool {
        key == "orderedWindows" || key == "orderedDocuments"
    }

    @objc var orderedWindows: [MelonScriptWindow] { MelonScriptWindow.all }
    @objc var orderedDocuments: [NSDocument] { [] }
}

@MainActor
@objc(MelonScriptWindow)
final class MelonScriptWindow: NSObject {
    private let controller: MainWindowController
    private init(_ controller: MainWindowController) { self.controller = controller }

    /// Browser windows on screen, minimized or hidden with the app, front first. Never a private one.
    static var all: [MelonScriptWindow] {
        var seen = Set<ObjectIdentifier>()
        let front = [MainWindowController.frontmost].compactMap { $0 }
        let ordered = NSApp.orderedWindows.compactMap { $0.windowController as? MainWindowController }
        return (front + ordered + MainWindowController.all).filter { wc in
            guard !wc.isPrivate, let w = wc.window, w.isVisible || w.isMiniaturized || NSApp.isHidden else { return false }
            return seen.insert(ObjectIdentifier(wc)).inserted
        }.map(MelonScriptWindow.init)
    }

    @objc var uniqueID: String { String(controller.window?.windowNumber ?? 0) }
    @objc var name: String { activeTab?.title ?? "" }
    @objc var tabs: [MelonScriptTab] {
        controller.browser.visibleTabs.filter { !$0.incognito }.map { MelonScriptTab($0, in: self) }
    }
    @objc var activeTab: MelonScriptTab? {
        let id = controller.browser.activeTabId
        return tabs.first { $0.id == id }
    }

    override var objectSpecifier: NSScriptObjectSpecifier? {
        guard let app = NSScriptClassDescription(for: NSApplication.self) else { return nil }
        return NSUniqueIDSpecifier(containerClassDescription: app, containerSpecifier: nil,
                                   key: "orderedWindows", uniqueID: uniqueID)
    }
}

@MainActor
@objc(MelonScriptTab)
final class MelonScriptTab: NSObject {
    let id: UUID
    private let window: MelonScriptWindow
    @objc let title: String
    @objc(URL) let url: String

    init(_ info: TabInfo, in window: MelonScriptWindow) {
        id = info.id
        self.window = window
        (url, title) = Self.exposed(kind: info.kind, url: info.url, title: info.customTitle ?? info.title)
    }

    @objc var uniqueID: String { id.uuidString }

    override var objectSpecifier: NSScriptObjectSpecifier? {
        guard let container = window.objectSpecifier,
              let desc = NSScriptClassDescription(for: MelonScriptWindow.self) else { return nil }
        return NSUniqueIDSpecifier(containerClassDescription: desc, containerSpecifier: container,
                                   key: "tabs", uniqueID: uniqueID)
    }

    /// What a script gets for a tab. Anything that isn't plainly a web page is left empty.
    static func exposed(kind: TabKind, url: String, title: String) -> (url: String, title: String) {
        guard kind == .web, var parts = URLComponents(string: url),
              ["http", "https", "file"].contains(parts.scheme?.lowercased() ?? "") else { return ("", "") }
        guard parts.user != nil || parts.password != nil else { return (url, title) }
        parts.user = nil
        parts.password = nil
        let clean = parts.string ?? ""
        // A page without a title of its own is titled with its address.
        return (clean, title.contains("@") ? clean : title)
    }
}
